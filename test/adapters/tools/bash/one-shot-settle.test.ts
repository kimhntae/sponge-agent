/**
 * 한 번 실행의 결과가 언제·몇 번 정해지는가 — 가짜 자식과 가짜 시계 (T-2052, 합격선 B1·S1~S8).
 *
 * one-shot 은 `spawnSandboxed` 를 직접 import 하므로 모듈을 모킹한다 — 실제 프로세스를 쓰는 케이스는
 * `one-shot-end-all.test.ts` 에 따로 둔다.
 */
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpawnSandboxedOptions } from "../../../../src/platform/sandbox/spawn-sandboxed.js";
import { fakeKernel, passThroughSpawner } from "../../../helpers/fake-kernel.js";

const TIMEOUT_MARK = "\n[timeout — the command exceeded the time limit]";
const LEFT_BEHIND = "\n[a process started by this command left its process group and may still be running]";

class FakeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  endAllCalls = 0;
  endAll = async (): Promise<void> => {
    this.endAllCalls += 1;
  };
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("exit", code, signal);
  }
  close(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.stdout.destroy();
    this.stderr.destroy();
    this.emit("close", code, signal);
  }
}

let fake: FakeProcess;
const recorded: SpawnSandboxedOptions[] = [];
vi.mock("../../../../src/platform/sandbox/spawn-sandboxed.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../src/platform/sandbox/spawn-sandboxed.js")>();
  return {
    ...actual,
    spawnSandboxed: (_kernel: unknown, _argv: unknown, options: SpawnSandboxedOptions) => {
      recorded.push(options);
      const started = Promise.resolve({ ok: true, child: fake, output: { stdout: fake.stdout, stderr: fake.stderr } });
      return { ok: true, process: { started, isStale: () => false, helperPids: () => [], endAll: () => fake.endAll() } };
    },
  };
});

const { runOneShot } = await import("../../../../src/adapters/tools/bash/one-shot.js");
const { PersistentShellManager } = await import("../../../../src/adapters/tools/bash/persistent-shell-manager.js");

describe("T-2052 runOneShot — 결과 확정", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fake = new FakeProcess();
    recorded.length = 0;
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", onUnhandled);
    vi.useRealTimers();
  });

  /** 스트림 이벤트와 마이크로태스크가 다 돌게 한다 — `setImmediate` 는 가짜로 바꾸지 않았다. */
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  async function begin() {
    let fire = (): void => undefined;
    let cancelled = 0;
    const abort = new AbortController();
    const settled: unknown[] = [];
    runOneShot(fakeKernel(), "cmd", {
      cwd: tmpdir(),
      timeoutMs: 1,
      signal: abort.signal,
      awakeTimer: {
        awakeTimeout: (_ms, fn) => {
          fire = fn;
          return () => {
            cancelled += 1;
          };
        },
      },
    }).then(
      (value) => settled.push(value),
      (error: unknown) => settled.push(error),
    );
    await flush();
    return { settled, fire: () => fire(), abort: () => abort.abort(), cancelled: () => cancelled };
  }

  it("B1 한 번 실행은 자기 그룹으로, 상시 셸은 그 옵션 없이 띄운다", async () => {
    const r = await begin();
    expect(recorded[0]!.ownProcessGroup).toBe(true);
    fake.close(0);
    await flush();
    expect(r.settled).toHaveLength(1);

    const pass = passThroughSpawner();
    const seen: SpawnSandboxedOptions[] = [];
    const manager = new PersistentShellManager({
      workingDir: tmpdir(),
      spawnSandboxed: (kernel, argv, options) => {
        seen.push(options);
        return pass(kernel, argv, options);
      },
    });
    vi.useRealTimers();
    manager.getOrCreate("s1", { kernel: fakeKernel() });
    await manager.disposeAll();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.ownProcessGroup).toBeUndefined();
  });

  it("S1 제한 전에 끝나면 아무것도 끝내지 않고 결과가 그대로다", async () => {
    const r = await begin();
    fake.stdout.write("out");
    await flush();
    fake.exit(2);
    fake.close(2);
    await flush();
    expect(r.settled).toEqual([{ stdout: "out", stderr: "", exitCode: 2, cwd: tmpdir() }]);
    expect(fake.endAllCalls).toBe(0);
    expect(r.cancelled()).toBe(1);
  });

  it("S2 S4 출력이 닫히지 않으면 1초 뒤 결과를 주고, 늦은 이벤트는 결과를 바꾸지 않는다", async () => {
    const r = await begin();
    fake.stdout.write("before");
    await flush();
    fake.exit(0);
    r.fire();
    await flush();
    await vi.advanceTimersByTimeAsync(999);
    await flush();
    expect(r.settled).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    const expected = [{ stdout: "before", stderr: TIMEOUT_MARK + LEFT_BEHIND, exitCode: 0, cwd: tmpdir() }];
    expect(r.settled).toEqual(expected);
    fake.emit("error", new Error("late"));
    fake.close(1);
    await flush();
    expect(r.settled).toEqual(expected);
    expect(r.cancelled()).toBe(1);
    expect(unhandled).toEqual([]);
  });

  it("S3 1초 안에 닫히면 그때 바로, 나머지 출력까지 담아 문장 없이", async () => {
    const r = await begin();
    r.fire();
    await flush();
    await vi.advanceTimersByTimeAsync(500);
    fake.stdout.write("rest");
    await flush();
    fake.exit(null, "SIGKILL");
    fake.close(null, "SIGKILL");
    await flush();
    expect(r.settled).toEqual([{ stdout: "rest", stderr: TIMEOUT_MARK, exitCode: 1, cwd: tmpdir() }]);
  });

  it.each(["fire 먼저", "close 먼저"])("S5 제한과 닫힘이 같은 틱이어도 한 번만 정해진다 — %s", async (order) => {
    const r = await begin();
    const steps = [() => r.fire(), () => fake.close(0)];
    for (const step of order === "fire 먼저" ? steps : steps.reverse()) step();
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(r.settled).toHaveLength(1);
    expect(r.cancelled()).toBe(1);
  });

  it.each(["fire 먼저", "abort 먼저"])("S6 제한과 중단이 겹치면 한 번만 끝내고 AbortError 다 — %s", async (order) => {
    const r = await begin();
    const steps = [() => r.fire(), () => r.abort()];
    for (const step of order === "fire 먼저" ? steps : steps.reverse()) step();
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(r.settled).toHaveLength(1);
    expect(r.settled[0]).toMatchObject({ name: "AbortError" });
    expect(fake.endAllCalls).toBe(1);
  });

  it("S7 endAll 이 거부돼도 상한 안에 정해진다", async () => {
    fake.endAll = () => Promise.reject(new Error("boom"));
    const r = await begin();
    r.fire();
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(r.settled).toHaveLength(1);
    expect(unhandled).toEqual([]);
  });

  it("S8 제한 없이 SIGKILL 로 끝나면 표식이 있고(지금과 같다) SIGTERM 이면 없다", async () => {
    const killed = await begin();
    fake.close(null, "SIGKILL");
    await flush();
    expect(killed.settled).toMatchObject([{ stderr: TIMEOUT_MARK, exitCode: 1 }]);
    fake = new FakeProcess();
    const terminated = await begin();
    fake.close(null, "SIGTERM");
    await flush();
    expect(terminated.settled).toMatchObject([{ stderr: "", exitCode: 1 }]);
  });
});
