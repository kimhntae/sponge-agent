/**
 * 이어지는 셸의 멈춤·시간 초과·닫기는 끝 확인을 기다린 뒤 답한다 — 순서만 본다 (명세 PM-34, T-2287, 합격선 S1~S12). 셸이
 * 스스로 끝난 때도 같은 길이다 (T-2364, S13~S19). 셸의 출력을 읽지 못하게 된 때도 같다 (T-2417, S20~S28).
 * 끝 확인은 손으로 푼다(`gatedSpawner`). 띄운 것이 실제로 끝나는지는 `shell-stop-kernel.test.ts` 가 본다.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PersistentShell } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import { StopUnconfirmedError } from "../../../../src/adapters/tools/bash/shared.js";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { fakeKernel, fakeShellSandbox } from "../../../helpers/fake-kernel.js";
import { gatedSpawner } from "../../../helpers/gated-spawner.js";
import { withoutUncaught } from "../../../helpers/pipeless-child.js";
import { eventually } from "../../../helpers/process-liveness.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const never = new AbortController().signal;
const COMMAND_MS = 12_345;

describe("이어지는 셸 — 끝 확인을 기다린다 (PM-34)", () => {
  let root: string;
  let gate: ReturnType<typeof gatedSpawner>;
  let logger: InMemoryStructuredLogger;
  let shell: PersistentShell;
  let timers: Array<{ ms: number; fire: () => void }>;
  const timer: AwakeTimer = {
    awakeTimeout: (ms, fire) => {
      timers.push({ ms, fire });
      return () => undefined;
    },
  };
  const shellDirs = (): string[] => readdirSync(root).filter((name) => name.startsWith("sponge-shell-"));
  const leftRunning = () => logger.snapshot().filter((e) => e.event === "bash.shell.left_running");
  const tick = (ms = 50): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  beforeEach(() => {
    root = makeTempDir("sponge-shell-stop-root-");
    vi.stubEnv("TMPDIR", root);
    gate = gatedSpawner();
    logger = new InMemoryStructuredLogger();
    timers = [];
    shell = new PersistentShell({ kernel: fakeKernel(), spawnSandboxed: gate.spawner, workingDir: root, logger, awakeTimer: timer });
  });
  afterEach(async () => {
    const closed = shell.dispose();
    await tick(0);
    gate.releaseAll();
    await closed;
    vi.unstubAllEnvs();
    cleanupDir(root);
  });

  /** `started` 파일이 생길 때까지 기다린 뒤 돌려준다 — 그때 명령은 돌고 있다. */
  async function running(command = "sleep 20") {
    const abort = new AbortController();
    const outcome: { value?: unknown; error?: unknown; settled: number } = { settled: 0 };
    const done = shell.execute(`touch '${root}/started'; ${command}`, COMMAND_MS, abort.signal).then(
      (value) => void Object.assign(outcome, { value, settled: outcome.settled + 1 }),
      (error: unknown) => void Object.assign(outcome, { error, settled: outcome.settled + 1 }),
    );
    expect(await eventually(() => existsSync(path.join(root, "started")), 10_000)).toBe(true);
    const fire = (): void => timers.find((t) => t.ms === COMMAND_MS)!.fire();
    return { outcome, done, abort: () => abort.abort(), fire };
  }
  const reasons = {
    중단: { by: (r: Awaited<ReturnType<typeof running>>) => r.abort(), matches: { name: "AbortError" } },
    "시간 초과": {
      by: (r: Awaited<ReturnType<typeof running>>) => r.fire(),
      matches: { message: `bash command timed out after ${COMMAND_MS}ms` },
    },
  } as const;
  const names = ["중단", "시간 초과"] as const;

  it.each(names)("PM-34 S1 %s — 끝을 확인하기 전에는 결과가 없고, 확인하면 그 이유로 거부된다", async (name) => {
    const r = await running();
    reasons[name].by(r);
    expect(shell.alive).toBe(false);
    await tick();
    expect(r.outcome.settled).toBe(0);
    gate.ends[0]!.release(true);
    await r.done;
    expect(r.outcome.error).toMatchObject(reasons[name].matches);
    expect(r.outcome.error).not.toBeInstanceOf(StopUnconfirmedError);
  });

  it("S2 기다리는 동안 명령이 끝나도 결과는 중단이다", async () => {
    const r = await running(`until [ -e '${root}/go' ]; do sleep 0.05; done; touch '${root}/finished'`);
    r.abort();
    writeFileSync(path.join(root, "go"), "");
    expect(await eventually(() => existsSync(path.join(root, "finished")), 10_000)).toBe(true);
    await tick(200);
    expect(r.outcome.settled).toBe(0);
    gate.ends[0]!.release(true);
    await r.done;
    expect(r.outcome.error).toMatchObject({ name: "AbortError" });
  });

  it("S3 기다리는 동안 셸이 끝나거나 stdin 이 깨져도 이유는 중단이다", async () => {
    const r = await running();
    r.abort();
    const child = await gate.child();
    child.stdin!.emit("error", new Error("EPIPE"));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    await tick();
    expect(r.outcome.settled).toBe(0);
    gate.ends[0]!.release(true);
    await r.done;
    expect(r.outcome.error).toMatchObject({ name: "AbortError" });
  });

  it("S4 기다리는 동안 닫아도 이유는 중단이고 끝내기는 한 번이다", async () => {
    const r = await running();
    r.abort();
    const closed = shell.dispose();
    await tick();
    expect(gate.ends).toHaveLength(1);
    gate.ends[0]!.release(true);
    await Promise.all([r.done, closed]);
    expect(r.outcome.error).toMatchObject({ name: "AbortError" });
    expect(gate.ends).toHaveLength(1);
  });

  it.each([
    { first: "중단", second: "시간 초과" },
    { first: "시간 초과", second: "중단" },
  ] as const)("S5 $first 이(가) 먼저면 뒤의 $second 은(는) 이유를 바꾸지 않는다", async ({ first, second }) => {
    const r = await running();
    reasons[first].by(r);
    reasons[second].by(r);
    gate.ends[0]!.release(true);
    await r.done;
    expect(r.outcome).toMatchObject({ settled: 1, error: reasons[first].matches });
    expect(gate.ends).toHaveLength(1);
  });

  it("PM-34 S6 멈춘 명령 뒤에 줄 서 있던 명령은 실행되지 않고 거부된다", async () => {
    const r = await running();
    const next = shell.execute(`touch '${root}/next'`, COMMAND_MS, never);
    next.catch(() => undefined);
    r.abort();
    gate.ends[0]!.release(true);
    await expect(next).rejects.toThrow("PersistentShell is not alive");
    await r.done;
    expect(existsSync(path.join(root, "next"))).toBe(false);
  });

  it("S12 도는 중에 닫힌 명령은 끝을 확인한 뒤 닫혔다는 이유로 거부된다", async () => {
    const r = await running();
    const closed = shell.dispose();
    await tick();
    expect(r.outcome.settled).toBe(0);
    gate.ends[0]!.release(true);
    await Promise.all([r.done, closed]);
    expect(r.outcome.error).toMatchObject({ message: "PersistentShell disposed" });
  });

  it("S7 닫는 중에 끝을 보지 못해도 품은 이유는 닫힘이다", async () => {
    const r = await running();
    const closed = shell.dispose();
    await tick(0);
    gate.ends[0]!.release(false);
    await Promise.all([r.done, closed]);
    expect(r.outcome.error).toBeInstanceOf(StopUnconfirmedError);
    expect((r.outcome.error as StopUnconfirmedError).stopped.message).toBe("PersistentShell disposed");
  });

  it.each(names)("PM-34 S7 %s — 끝을 보지 못하면 원래 이유를 품은 StopUnconfirmedError 다", async (name) => {
    const r = await running();
    reasons[name].by(r);
    gate.ends[0]!.release(false);
    await r.done;
    expect(r.outcome.error).toBeInstanceOf(StopUnconfirmedError);
    expect((r.outcome.error as StopUnconfirmedError).stopped).toMatchObject(reasons[name].matches);
  });

  it("S8 닫기를 두 번 불러도 둘 다 확인을 기다리고, 임시 폴더는 그 뒤에 지워진다", async () => {
    await shell.execute("true", COMMAND_MS, never);
    let done = 0;
    const both = Promise.all([shell.dispose().then(() => (done += 1)), shell.dispose().then(() => (done += 1))]);
    await tick();
    expect(done).toBe(0);
    expect(shellDirs()).toHaveLength(1);
    gate.ends[0]!.release(true);
    await both;
    expect(gate.ends).toHaveLength(1);
    expect(shellDirs()).toEqual([]);
  });

  it.each([
    [false, 1],
    [true, 0],
  ])("PM-34 S9 닫을 때 확인이 %s 면 left_running 경고는 %i 건이다", async (confirmed, warnings) => {
    await shell.execute("true", COMMAND_MS, never);
    const { pid } = await gate.child();
    const closed = Promise.all([shell.dispose(), shell.dispose()]);
    await tick(0);
    gate.ends[0]!.release(confirmed);
    await closed;
    expect(leftRunning()).toHaveLength(warnings);
    for (const event of leftRunning()) expect(event).toMatchObject({ level: "warn", pid });
    expect(shellDirs()).toEqual([]);
  });

  /** 스스로 끝난 셸 — 끝 확인이 시작될 때까지 기다린다. 아무도 `dispose` 를 부르지 않는다. */
  async function exitedByItself() {
    const r = await running("exit 3");
    expect(await eventually(() => gate.ends.length > 0, 10_000)).toBe(true);
    return r;
  }

  it("PM-34 S13 셸이 스스로 끝나면 그 자리에서 끝 확인을 시작하고, 확인한 뒤 답한다", async () => {
    const r = await exitedByItself();
    expect(shell.alive).toBe(false);
    await tick();
    expect(r.outcome.settled).toBe(0);
    expect(shellDirs()).toHaveLength(1);
    gate.ends[0]!.release(true);
    await r.done;
    expect(r.outcome.error).toMatchObject({ message: expect.stringMatching(/^shell exited \(/) as string });
    expect(r.outcome.error).not.toBeInstanceOf(StopUnconfirmedError);
    expect(await eventually(() => shellDirs().length === 0, 5_000)).toBe(true);
    expect(gate.ends).toHaveLength(1);
    expect(leftRunning()).toEqual([]);
  });

  it("S14 스스로 끝난 뒤의 중단·시간 초과는 이유를 바꾸지 않는다", async () => {
    const r = await exitedByItself();
    r.abort();
    r.fire();
    gate.ends[0]!.release(true);
    await r.done;
    expect(r.outcome).toMatchObject({ settled: 1, error: { message: expect.stringMatching(/^shell exited \(/) as string } });
    expect(gate.ends).toHaveLength(1);
  });

  it("S15 스스로 끝난 뒤 닫아도 같은 끝을 기다리고 이유는 그대로다", async () => {
    const r = await exitedByItself();
    let closed = 0;
    const both = Promise.all([shell.dispose().then(() => (closed += 1)), shell.dispose().then(() => (closed += 1))]);
    await tick();
    expect(closed).toBe(0);
    gate.ends[0]!.release(true);
    await Promise.all([r.done, both]);
    expect(r.outcome.error).toMatchObject({ message: expect.stringMatching(/^shell exited \(/) as string });
    expect(gate.ends).toHaveLength(1);
  });

  it("PM-34 S16 스스로 끝난 셸의 끝을 보지 못하면 그 이유를 품은 StopUnconfirmedError 다", async () => {
    const r = await exitedByItself();
    const { pid } = await gate.child();
    gate.ends[0]!.release(false);
    await r.done;
    expect(r.outcome.error).toBeInstanceOf(StopUnconfirmedError);
    expect((r.outcome.error as StopUnconfirmedError).stopped.message).toMatch(/^shell exited \(/);
    expect(leftRunning()).toHaveLength(1);
    expect(leftRunning()[0]).toMatchObject({ level: "warn", pid });
  });

  it("S17 스스로 끝난 셸의 끝 확인도 한도는 1초다", async () => {
    await exitedByItself();
    expect(gate.ends.map((e) => e.limitMs)).toEqual([1_000]);
  });

  it("S18 쉬는 중에 끝난 셸도 닫힌다 — 임시 폴더는 확인한 뒤에 지워진다", async () => {
    await shell.execute("true", COMMAND_MS, never);
    (await gate.child()).kill("SIGKILL");
    expect(await eventually(() => gate.ends.length > 0, 10_000)).toBe(true);
    await tick();
    expect(shellDirs()).toHaveLength(1);
    gate.ends[0]!.release(true);
    expect(await eventually(() => shellDirs().length === 0, 5_000)).toBe(true);
    expect(gate.ends).toHaveLength(1);
  });

  it("S19 스스로 끝난 명령 뒤에 줄 서 있던 명령은 실행되지 않는다", async () => {
    const r = await running(`until [ -e '${root}/go' ]; do sleep 0.05; done; exit 3`);
    const next = shell.execute(`touch '${root}/next'`, COMMAND_MS, never);
    next.catch(() => undefined);
    writeFileSync(path.join(root, "go"), "");
    expect(await eventually(() => gate.ends.length > 0, 10_000)).toBe(true);
    gate.ends[0]!.release(true);
    await r.done;
    await expect(next).rejects.toThrow("PersistentShell is not alive");
    expect(existsSync(path.join(root, "next"))).toBe(false);
  });

  const streams = ["stdout", "stderr"] as const;
  type Stream = (typeof streams)[number];
  const readFailed = (stream: Stream): string => `shell ${stream} read failed: read EBADF`;
  const outputErrors = () => logger.snapshot().filter((e) => e.event === "bash.shell.output_error");
  /** Gateway 쪽 읽기를 깨뜨리고 넣은 오류를 돌려준다. 실제 읽기 실패와 결과가 같다. */
  async function breakStream(stream: Stream): Promise<Error> {
    const error = new Error("read EBADF");
    (await gate.child())[stream]!.destroy(error);
    return error;
  }
  const ending = async (): Promise<void> => {
    expect(await eventually(() => gate.ends.length > 0, 10_000)).toBe(true);
  };

  it.each(streams)("PM-34 S20 %s 읽기 오류 — 끝을 확인한 뒤 그 이유로 거부된다", async (stream) => {
    await withoutUncaught(async () => {
      const r = await running();
      const error = await breakStream(stream);
      await ending();
      expect(shell.alive).toBe(false);
      await tick();
      expect(r.outcome.settled).toBe(0);
      expect(shellDirs()).toHaveLength(1);
      gate.ends[0]!.release(true);
      await r.done;
      expect(r.outcome).toMatchObject({ settled: 1, error: { message: readFailed(stream) } });
      expect((r.outcome.error as Error).cause).toBe(error);
      expect(r.outcome.error).not.toBeInstanceOf(StopUnconfirmedError);
      expect(await eventually(() => shellDirs().length === 0, 5_000)).toBe(true);
      expect(gate.ends.map((e) => e.limitMs)).toEqual([1_000]);
      expect(leftRunning()).toEqual([]);
      expect(outputErrors()).toHaveLength(1);
      expect(outputErrors()[0]).toMatchObject({ level: "warn", stream, message: "read EBADF" });
    });
  });

  it.each(streams)("PM-34 S21 %s 읽기 오류 — 끝을 보지 못하면 그 이유를 품은 StopUnconfirmedError 다", async (stream) => {
    await withoutUncaught(async () => {
      const r = await running();
      const { pid } = await gate.child();
      await breakStream(stream);
      await ending();
      gate.ends[0]!.release(false);
      await r.done;
      expect(r.outcome.error).toBeInstanceOf(StopUnconfirmedError);
      expect((r.outcome.error as StopUnconfirmedError).stopped.message).toBe(readFailed(stream));
      expect(leftRunning()).toHaveLength(1);
      expect(leftRunning()[0]).toMatchObject({ level: "warn", pid });
    });
  });

  it.each([...names, "닫기"] as const)("S22 %s 이(가) 먼저면 뒤의 읽기 오류는 이유를 바꾸지 않는다", async (name) => {
    await withoutUncaught(async () => {
      const r = await running();
      if (name === "닫기") void shell.dispose();
      else reasons[name].by(r);
      await breakStream("stdout");
      await breakStream("stderr");
      await tick();
      gate.ends[0]!.release(true);
      await r.done;
      const matches = name === "닫기" ? { message: "PersistentShell disposed" } : reasons[name].matches;
      expect(r.outcome).toMatchObject({ settled: 1, error: matches });
      expect(gate.ends).toHaveLength(1);
    });
  });

  it("S23 읽기 오류가 먼저면 뒤의 중단·시간 초과·닫기·셸의 끝은 이유를 바꾸지 않는다", async () => {
    await withoutUncaught(async () => {
      const r = await running();
      await breakStream("stdout");
      await ending();
      r.abort();
      r.fire();
      const closed = shell.dispose();
      const child = await gate.child();
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
      gate.ends[0]!.release(true);
      await Promise.all([r.done, closed]);
      expect(r.outcome).toMatchObject({ settled: 1, error: { message: readFailed("stdout") } });
      expect(gate.ends).toHaveLength(1);
    });
  });

  it.each([
    ["stdout", "stderr"],
    ["stderr", "stdout"],
  ] as const)("S24 두 스트림이 함께 깨져도 끝내기는 한 번이고 이유는 먼저 깨진 쪽이다 (%s 먼저)", async (first, second) => {
    await withoutUncaught(async () => {
      const r = await running();
      const child = await gate.child();
      child[first]!.destroy(new Error("read EBADF"));
      child[second]!.destroy(new Error("read EBADF"));
      await ending();
      await tick();
      gate.ends[0]!.release(true);
      await r.done;
      expect(r.outcome).toMatchObject({ settled: 1, error: { message: readFailed(first) } });
      expect(gate.ends).toHaveLength(1);
    });
  });

  it("S25 스스로 끝난 셸의 스트림이 뒤에 깨져도 이유는 셸의 끝이다", async () => {
    await withoutUncaught(async () => {
      const r = await exitedByItself();
      // 이미 닫힌 스트림은 `destroy` 가 오류를 내지 않는다.
      (await gate.child()).stdout!.emit("error", new Error("read EBADF"));
      gate.ends[0]!.release(true);
      await r.done;
      expect(r.outcome).toMatchObject({ settled: 1, error: { message: expect.stringMatching(/^shell exited \(/) as string } });
      expect(gate.ends).toHaveLength(1);
    });
  });

  it.each(streams)("PM-34 S26 쉬는 중에 %s 이(가) 깨지면 셸이 닫힌다", async (stream) => {
    await withoutUncaught(async () => {
      await shell.execute("true", COMMAND_MS, never);
      await breakStream(stream);
      await ending();
      expect(shell.alive).toBe(false);
      await tick();
      expect(shellDirs()).toHaveLength(1);
      gate.ends[0]!.release(true);
      expect(await eventually(() => shellDirs().length === 0, 5_000)).toBe(true);
      await expect(shell.execute("true", COMMAND_MS, never)).rejects.toThrow("PersistentShell is not alive");
      expect(gate.ends).toHaveLength(1);
      expect(outputErrors()).toHaveLength(1);
      expect(outputErrors()[0]).toMatchObject({ level: "warn", stream, message: "read EBADF" });
    });
  });

  it("S27 읽기 오류 뒤에 줄 서 있던 명령은 실행되지 않는다", async () => {
    await withoutUncaught(async () => {
      const r = await running();
      const next = shell.execute(`touch '${root}/next'`, COMMAND_MS, never);
      next.catch(() => undefined);
      await breakStream("stdout");
      await ending();
      gate.ends[0]!.release(true);
      await r.done;
      await expect(next).rejects.toThrow("PersistentShell is not alive");
      expect(existsSync(path.join(root, "next"))).toBe(false);
    });
  });

  it("S28 깨지지 않은 셸이 끝나면 output_error 가 없다", async () => {
    const r = await exitedByItself();
    gate.ends[0]!.release(true);
    await r.done;
    await shell.dispose();
    expect(outputErrors()).toEqual([]);
  });

  it("S10 뜨지 못한 셸과 한 번도 쓰지 않은 셸은 바로 닫힌다", async () => {
    for (const workingDir of [path.join(root, `missing-${randomUUID()}`), root]) {
      const own = new InMemoryStructuredLogger();
      const unused = new PersistentShell({ ...fakeShellSandbox(), workingDir, logger: own });
      const from = performance.now();
      await unused.dispose();
      expect(performance.now() - from).toBeLessThan(1_000);
      expect(own.snapshot().filter((e) => e.event === "bash.shell.left_running")).toEqual([]);
    }
  });

  it("PM-34 S11 셸은 자기 그룹으로 뜨고, 끝 확인의 한도는 1초다", async () => {
    await shell.execute("true", COMMAND_MS, never);
    expect(gate.options.map((o) => o.ownProcessGroup)).toEqual([true]);
    const closed = shell.dispose();
    await tick(0);
    expect(gate.ends.map((e) => e.limitMs)).toEqual([1_000]);
    gate.ends[0]!.release(true);
    await closed;
  });
});
