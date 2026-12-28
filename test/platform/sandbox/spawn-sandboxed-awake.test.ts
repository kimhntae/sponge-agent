/**
 * T-1639 — 샌드박스 준비 제한은 주입된 AwakeTimer 로 잰다 (journal 20261127_t1639-awake-sandbox-chrome, design §5 S1~S4).
 *
 * bwrap 을 실제로 띄우지 않는다 — `spawnFn` 으로 가짜 bwrap 자식을 넣어 macOS 에서도 준비 단계를 몬다. 가짜 타이머는 테스트가
 * `fire()` 를 불러야만 시간 초과가 난다 — 벽시계가 흘러도 `fire()` 가 없으면 시간 초과가 없다는 것으로 판정한다.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxStartError, spawnSandboxed } from "../../../src/platform/sandbox/spawn-sandboxed.js";
import type { KernelSandbox } from "../../../src/contracts/security/sandbox.js";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { makeLogger } from "../../helpers/logger.js";

type Armed = { ms: number; fire: () => void; cancelled: number };

function fakeTimer(): { timer: AwakeTimer; armed: Armed[] } {
  const armed: Armed[] = [];
  const timer: AwakeTimer = {
    awakeTimeout(ms, fire) {
      const entry: Armed = { ms, fire, cancelled: 0 };
      armed.push(entry);
      return () => {
        entry.cancelled += 1;
      };
    },
  };
  return { timer, armed };
}

/** A stand-in for bwrap: every stdio slot is a stream; `kill` ends it like a real child. */
function fakeBwrap() {
  let child: (EventEmitter & { stdio: Array<PassThrough | null>; exitCode: number | null; signalCode: string | null }) | null =
    null;
  let stdioCount = 0;
  const spawnFn = ((_cmd: string, _args: readonly string[], options: { stdio: unknown[] }) => {
    stdioCount = options.stdio.length;
    const emitter = new EventEmitter() as EventEmitter & {
      stdio: Array<PassThrough | null>;
      stdout: PassThrough;
      stderr: PassThrough;
      exitCode: number | null;
      signalCode: string | null;
      pid: number;
      kill: (signal?: string) => boolean;
    };
    emitter.stdio = options.stdio.map(() => new PassThrough());
    emitter.stdout = emitter.stdio[1]!;
    emitter.stderr = emitter.stdio[2]!;
    emitter.exitCode = null;
    emitter.signalCode = null;
    emitter.pid = 999_999;
    emitter.kill = (signal = "SIGTERM") => {
      if (emitter.exitCode !== null || emitter.signalCode !== null) return false;
      emitter.signalCode = signal;
      setImmediate(() => {
        emitter.emit("exit", null, signal);
        for (const stream of emitter.stdio) stream?.end();
        emitter.emit("close", null, signal);
      });
      return true;
    };
    child = emitter;
    return emitter as unknown as ChildProcess;
  }) as unknown as typeof import("node:child_process").spawn;
  return {
    spawnFn,
    child: () => child!,
    /** Writes the "started" byte on the last stdio slot, as the launcher inside the sandbox does. */
    reportStarted: () => child!.stdio[stdioCount - 1]!.write("R"),
    /** bwrap dies before the sandbox is up. */
    die: () => {
      child!.exitCode = 1;
      child!.emit("exit", 1, null);
      for (const stream of child!.stdio) stream?.end();
      child!.emit("close", 1, null);
    },
  };
}

const pending = Symbol("pending");
async function stillPending<T>(promise: Promise<T>): Promise<boolean> {
  const winner = await Promise.race([promise, new Promise<typeof pending>((resolve) => setTimeout(() => resolve(pending), 30))]);
  return winner === pending;
}

describe("T-1639 샌드박스 준비 제한은 깨어 있는 시간", () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function kernel(): KernelSandbox {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-awake-bwrap-")));
    return {
      backend: "linux-bwrap",
      tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns" },
      launchFilesDir: tmpdir(),
      spec: makeSandboxSpec({ writePaths: [root] }),
    };
  }

  function start(options: { timer: AwakeTimer; readyTimeoutMs?: number }) {
    const bwrap = fakeBwrap();
    const logger = makeLogger();
    const started = spawnSandboxed(kernel(), ["/bin/true"], {
      cwd: root!,
      env: {},
      stdin: "ignore",
      spawnFn: bwrap.spawnFn,
      arch: "x64",
      logger,
      timer: options.timer,
      ...(options.readyTimeoutMs !== undefined ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
    });
    if (!started.ok) throw started.error;
    return { bwrap, ready: started.process.started, logger };
  }

  async function armedReady(armed: Armed[], ms: number): Promise<Armed> {
    for (let i = 0; i < 100 && !armed.some((a) => a.ms === ms); i++) await new Promise((r) => setTimeout(r, 5));
    const entry = armed.find((a) => a.ms === ms);
    expect(entry, `ready timer ${String(ms)}ms armed`).toBeDefined();
    return entry!;
  }

  it("T-1639 S1 준비 제한이 주입 타이머에 한 번 걸리고, fire 전에는 시간 초과가 없다", async () => {
    const { timer, armed } = fakeTimer();
    const { ready, bwrap } = start({ timer, readyTimeoutMs: 1234 });
    await armedReady(armed, 1234);
    expect(armed.filter((a) => a.ms === 1234)).toHaveLength(1);
    expect(await stillPending(ready)).toBe(true);
    bwrap.reportStarted();
    expect((await ready).ok).toBe(true);
  });

  it("T-1639 S1 readyTimeoutMs 를 주지 않으면 기본 10 s 로 건다", async () => {
    const { timer, armed } = fakeTimer();
    const { ready, bwrap } = start({ timer });
    await armedReady(armed, 10_000);
    bwrap.reportStarted();
    expect((await ready).ok).toBe(true);
  });

  it("T-1639 S2 fire 하면 기존 시작 실패(not started after …ms)로 끝난다", async () => {
    const { timer, armed } = fakeTimer();
    const { ready } = start({ timer, readyTimeoutMs: 1234 });
    (await armedReady(armed, 1234)).fire();
    const result = await ready;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(SandboxStartError);
    expect(result.error.message).toContain("not started after 1234ms");
    // No network in this spec: the stage is the plain start, as before.
    expect((result.error as SandboxStartError).stage).toBe("start");
  });

  it("T-1639 S3 성공 뒤 cancel 한 번, 늦은 fire 는 아무것도 바꾸지 않는다", async () => {
    const { timer, armed } = fakeTimer();
    const { ready, bwrap, logger } = start({ timer, readyTimeoutMs: 1234 });
    const entry = await armedReady(armed, 1234);
    bwrap.reportStarted();
    const result = await ready;
    expect(result.ok).toBe(true);
    expect(entry.cancelled).toBe(1);
    const errorsBefore = logger.error.mock.calls.length;
    expect(() => entry.fire()).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(await ready).toBe(result);
    expect(bwrap.child().signalCode).toBeNull();
    expect(logger.error.mock.calls.length).toBe(errorsBefore);
  });

  it("T-1639 S4 실패 뒤 cancel 한 번, 늦은 fire 는 결과·로그를 바꾸지 않는다", async () => {
    const { timer, armed } = fakeTimer();
    const { ready, bwrap, logger } = start({ timer, readyTimeoutMs: 1234 });
    const entry = await armedReady(armed, 1234);
    bwrap.die();
    const result = await ready;
    expect(result.ok).toBe(false);
    expect(entry.cancelled).toBeGreaterThanOrEqual(1);
    const errorsBefore = logger.error.mock.calls.length;
    // Each attempt arms its own timer; fire them all late.
    for (const a of armed) expect(() => a.fire()).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(await ready).toBe(result);
    expect(logger.error.mock.calls.length).toBe(errorsBefore);
    expect(armed.every((a) => a.cancelled === 1)).toBe(true);
  });
});
