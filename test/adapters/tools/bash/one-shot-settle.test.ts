/**
 * 한 번 실행의 결과가 언제·몇 번 정해지는가 — 가짜 자식과 가짜 시계 (T-2052 B1·S1~S8, T-2386 S9~S16).
 * 출력이나 자식의 오류로 끝나는 길은 T-2416 S17~S23.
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
const STOP = "[a process started in this shell could not be confirmed ended and may still be running]";

class FakeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  /** 부른 때마다 받은 한도(ms). */
  readonly endLimits: number[] = [];
  /** 끝난 것을 봤는가 — 테스트가 답과 답하는 때를 정한다. */
  confirm = (): Promise<boolean> => Promise.resolve(true);
  endAllAndConfirm = (limitMs: number): Promise<boolean> => {
    this.endLimits.push(limitMs);
    return this.confirm();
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
      return { ok: true, process: { started, isStale: () => false, helperPids: () => [], endAllAndConfirm: (ms: number) => fake.endAllAndConfirm(ms) } };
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

  it("B1 한 번 실행도 상시 셸도 자기 그룹으로 띄운다 (PM-34)", async () => {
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
    expect(seen[0]!.ownProcessGroup).toBe(true);
  });

  it("PM-34 S1 제한 전에 끝나도 남은 것을 한 번 끝내고 결과가 그대로다", async () => {
    const r = await begin();
    fake.stdout.write("out");
    await flush();
    fake.exit(2);
    fake.close(2);
    await flush();
    expect(r.settled).toEqual([{ stdout: "out", stderr: "", exitCode: 2, cwd: tmpdir() }]);
    expect(fake.endLimits).toEqual([1_000]);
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
    expect(fake.endLimits).toHaveLength(1);
  });

  it("S7 endAll 이 거부돼도 상한 안에 정해진다", async () => {
    fake.confirm = () => Promise.reject(new Error("boom"));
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

  /** 끝내기의 답을 붙들어 두고, 부르면 준다. */
  function holdConfirm(): (confirmed: boolean) => void {
    let release = (_confirmed: boolean): void => undefined;
    const answer = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    fake.confirm = () => answer;
    return (confirmed) => release(confirmed);
  }

  it("S9 출력이 닫히기 전에는 끝내지 않는다 — 배경의 늦은 출력이 잘리지 않는다", async () => {
    const r = await begin();
    fake.exit(0);
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(fake.endLimits).toEqual([]);
    expect(r.settled).toEqual([]);
    fake.stdout.write("late");
    await flush();
    fake.close(0);
    await flush();
    expect(fake.endLimits).toHaveLength(1);
    expect(r.settled).toEqual([{ stdout: "late", stderr: "", exitCode: 0, cwd: tmpdir() }]);
  });

  it("PM-34 S10 끝난 것을 확인할 때까지 결과를 주지 않는다", async () => {
    const release = holdConfirm();
    const r = await begin();
    fake.close(0);
    await flush();
    expect(r.settled).toEqual([]);
    release(true);
    await flush();
    expect(r.settled).toEqual([{ stdout: "", stderr: "", exitCode: 0, cwd: tmpdir() }]);
    fake.emit("error", new Error("late"));
    await flush();
    expect(r.settled).toHaveLength(1);
  });

  it("S10 확인을 기다리는 동안 온 error 는 결과를 바꾸지 않는다", async () => {
    const release = holdConfirm();
    const r = await begin();
    fake.close(0);
    await flush();
    fake.emit("error", new Error("late"));
    await flush();
    release(true);
    await flush();
    expect(r.settled).toEqual([{ stdout: "", stderr: "", exitCode: 0, cwd: tmpdir() }]);
  });

  it("S11 출력이 닫힌 뒤 걸린 제한은 시간 초과가 아니다", async () => {
    const release = holdConfirm();
    const r = await begin();
    fake.close(0);
    await flush();
    r.fire();
    release(true);
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(r.settled).toEqual([{ stdout: "", stderr: "", exitCode: 0, cwd: tmpdir() }]);
    expect(fake.endLimits).toHaveLength(1);
  });

  it("PM-34 S12 정상으로 끝났는데 확인하지 못하면 결과에 적는다", async () => {
    fake.confirm = () => Promise.resolve(false);
    const r = await begin();
    fake.stderr.write("err");
    await flush();
    fake.close(0);
    await flush();
    expect(r.settled).toEqual([{ stdout: "", stderr: `err\n${STOP}`, exitCode: 0, cwd: tmpdir() }]);
  });

  it("PM-34 S13 제한 뒤 확인하지 못하면 적되, 출력을 쥔 것이 있다는 문장과 겹치지 않는다", async () => {
    fake.confirm = () => Promise.resolve(false);
    const closed = await begin();
    closed.fire();
    await flush();
    fake.close(null, "SIGKILL");
    await flush();
    expect(closed.settled).toMatchObject([{ stderr: `${TIMEOUT_MARK}\n${STOP}` }]);

    fake = new FakeProcess();
    fake.confirm = () => Promise.resolve(false);
    const open = await begin();
    open.fire();
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(open.settled).toMatchObject([{ stderr: TIMEOUT_MARK + LEFT_BEHIND }]);
  });

  it("PM-34 S14 끝내기가 거부되면 확인하지 못한 것이다", async () => {
    fake.confirm = () => Promise.reject(new Error("boom"));
    const r = await begin();
    fake.close(0);
    await flush();
    expect(r.settled).toEqual([{ stdout: "", stderr: `\n${STOP}`, exitCode: 0, cwd: tmpdir() }]);
    expect(unhandled).toEqual([]);
  });

  it("S15 확인을 기다리는 동안 중단하면 AbortError 다", async () => {
    const release = holdConfirm();
    const r = await begin();
    fake.close(0);
    await flush();
    r.abort();
    release(true);
    await flush();
    expect(r.settled).toHaveLength(1);
    expect(r.settled[0]).toMatchObject({ name: "AbortError" });
    expect(fake.endLimits).toHaveLength(1);
  });

  it.each(["도는 중", "확인을 기다리는 중"])("PM-34 S16 중단한 뒤 확인하지 못하면 StopUnconfirmedError 다 — %s", async (when) => {
    const release = holdConfirm();
    const r = await begin();
    if (when === "도는 중") r.abort();
    fake.close(when === "도는 중" ? null : 0);
    await flush();
    r.abort();
    release(false);
    await flush();
    expect(r.settled).toHaveLength(1);
    expect(r.settled[0]).toMatchObject({ name: "StopUnconfirmedError", stopped: { name: "AbortError" } });
    expect(fake.endLimits).toHaveLength(1);
  });

  it.each(["stdout", "stderr", "자식"] as const)(
    "PM-34 PM-08 S17 오류가 나면 끝난 것을 확인한 뒤 그 오류로 거부한다 — %s",
    async (where) => {
      const release = holdConfirm();
      const r = await begin();
      const error = new Error("read failed");
      if (where === "자식") fake.emit("error", error);
      else fake[where].destroy(error);
      await flush();
      expect(r.settled).toEqual([]);
      expect(fake.endLimits).toEqual([1_000]);
      expect(r.cancelled()).toBe(0);
      release(true);
      await flush();
      expect(r.settled).toHaveLength(1);
      expect(r.settled[0]).toBe(error);
      expect(r.cancelled()).toBe(1);
      expect(fake.endLimits).toEqual([1_000]);
      expect([fake.stdout.destroyed, fake.stderr.destroyed]).toEqual([true, true]);
      expect(unhandled).toEqual([]);
    },
  );

  it.each(["거짓", "거부"])("PM-34 S18 오류 뒤 확인하지 못하면 StopUnconfirmedError 다 — %s", async (answer) => {
    fake.confirm = () => (answer === "거짓" ? Promise.resolve(false) : Promise.reject(new Error("boom")));
    const r = await begin();
    const error = new Error("read failed");
    fake.stdout.destroy(error);
    await flush();
    expect(r.settled).toHaveLength(1);
    expect(r.settled[0]).toMatchObject({ name: "StopUnconfirmedError" });
    expect((r.settled[0] as { stopped: unknown }).stopped).toBe(error);
    expect(fake.endLimits).toEqual([1_000]);
    expect(unhandled).toEqual([]);
  });

  it("S19 확인을 기다리는 동안 닫혀도 정상 결과가 되지 않는다", async () => {
    const release = holdConfirm();
    const r = await begin();
    fake.stdout.write("part");
    await flush();
    const error = new Error("read failed");
    fake.stdout.destroy(error);
    await flush();
    fake.exit(0);
    fake.close(0);
    await flush();
    expect(r.settled).toEqual([]);
    release(true);
    await flush();
    expect(r.settled).toHaveLength(1);
    expect(r.settled[0]).toBe(error);
    expect(fake.endLimits).toEqual([1_000]);
  });

  it.each(["오류 먼저", "제한 먼저"])("S20 오류와 제한이 겹치면 오류로 거부한다 — %s", async (order) => {
    const release = holdConfirm();
    const r = await begin();
    const error = new Error("read failed");
    const steps = [() => void fake.stdout.destroy(error), () => r.fire()];
    for (const step of order === "오류 먼저" ? steps : steps.reverse()) {
      step();
      await flush();
    }
    release(true);
    await flush();
    expect(r.settled).toHaveLength(1);
    expect(r.settled[0]).toBe(error);
    expect(fake.endLimits).toEqual([1_000]);
  });

  it.each([
    { order: "오류 먼저", confirmed: true },
    { order: "중단 먼저", confirmed: true },
    { order: "오류 먼저", confirmed: false },
  ])("PM-34 S21 오류와 중단이 겹치면 AbortError 다 — $order, 확인 $confirmed", async ({ order, confirmed }) => {
    const release = holdConfirm();
    const r = await begin();
    const steps = [() => void fake.stdout.destroy(new Error("read failed")), () => r.abort()];
    for (const step of order === "오류 먼저" ? steps : steps.reverse()) {
      step();
      await flush();
    }
    release(confirmed);
    await flush();
    expect(r.settled).toHaveLength(1);
    expect(r.settled[0]).toMatchObject(
      confirmed ? { name: "AbortError" } : { name: "StopUnconfirmedError", stopped: { name: "AbortError" } },
    );
    expect(fake.endLimits).toEqual([1_000]);
  });

  it("S22 두 번째 오류는 첫 오류를 바꾸지 않는다", async () => {
    const release = holdConfirm();
    const r = await begin();
    const first = new Error("first");
    fake.stdout.destroy(first);
    await flush();
    fake.emit("error", new Error("second"));
    await flush();
    release(true);
    await flush();
    fake.emit("error", new Error("third"));
    await flush();
    expect(r.settled).toHaveLength(1);
    expect(r.settled[0]).toBe(first);
    expect(fake.endLimits).toEqual([1_000]);
    expect(unhandled).toEqual([]);
  });

  it("S23 출력이 닫힌 뒤 온 스트림 오류는 결과를 바꾸지 않는다", async () => {
    const release = holdConfirm();
    const r = await begin();
    fake.close(0);
    await flush();
    fake.stdout.emit("error", new Error("late"));
    release(true);
    await flush();
    fake.stdout.emit("error", new Error("later"));
    await flush();
    expect(r.settled).toEqual([{ stdout: "", stderr: "", exitCode: 0, cwd: tmpdir() }]);
    expect(fake.endLimits).toEqual([1_000]);
  });
});
