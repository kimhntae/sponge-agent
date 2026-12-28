/**
 * T-1230 — 조립의 종료 세 단계(`createShutdownSteps`)가 무엇을 어떤 순서로 부르는가.
 * pid 파일은 WS 를 닫은 뒤에 지우고, drain 은 run 을 거둔 뒤 대화 기록·세션 파일 큐를 비운다.
 * 프로세스의 부품은 호출을 기록하는 가짜로 넣는다.
 */
import { describe, expect, it, vi } from "vitest";
import type { ChannelAdapter } from "../../../../src/contracts/channels/adapter.js";
import {
  CHANNEL_STOP_TIMEOUT_MS,
  DRAIN_WRITES_TIMEOUT_MS,
  RESOURCE_DISPOSE_TIMEOUT_MS,
  RUN_ABORT_WAIT_MS,
  createShutdownSteps,
  shellManagerShutdownResource,
  type ShutdownStepDeps,
} from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { createShutdown } from "../../../../src/entrypoints/gateway/shutdown.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { SHUTDOWN_DEADLINE_MS } from "../../../../src/core/gateway/shutdown-deadline.js";

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** One macrotask turn: Node reports an unhandled rejection only after the microtask queue drains. */
const settleMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

function trackUnhandled() {
  const reasons: unknown[] = [];
  const onUnhandled = (reason: unknown) => void reasons.push(reason);
  process.on("unhandledRejection", onUnhandled);
  return { reasons, restore: () => void process.off("unhandledRejection", onUnhandled) };
}

const LOG_SINK_DOWN = new Error("log sink down");

/**
 * The only way the channel-stop promise rejects: the deadline race logs every adapter outcome itself
 * (`stopped` on success, `stop.failed` when the stop or the `stopped` line throws), so both lines must throw.
 */
class ThrowingLogLogger extends InMemoryStructuredLogger {
  override info(event: string, fields?: Record<string, unknown>): void {
    if (event === "gateway.channel.stopped") throw LOG_SINK_DOWN;
    super.info(event, fields);
  }
  override warn(event: string, fields?: Record<string, unknown>): void {
    if (event === "gateway.channel.stop.failed") throw LOG_SINK_DOWN;
    super.warn(event, fields);
  }
}

function fakeProcess(overrides: Partial<ShutdownStepDeps> = {}) {
  const calls: string[] = [];
  const logger = new InMemoryStructuredLogger();
  const channel = { stop: vi.fn(async () => void calls.push("channel.stop")) } as unknown as ChannelAdapter;
  const abortActiveRuns = vi.fn(async (_reason: string, _options: { readonly waitMs: number }) => {
    calls.push("abortActiveRuns");
    return { aborted: 0, unfinished: 0 };
  });
  const transcriptSettle = vi.fn<() => Promise<void>>(async () => void calls.push("transcript.settle"));
  const sessionSettleAll = vi.fn<() => Promise<void>>(async () => void calls.push("sessionStore.settleAll"));
  const deps: ShutdownStepDeps = {
    channels: new Map([["telegram", channel]]),
    logger,
    stopCron: () => void calls.push("cron.stop"),
    stopSystemJobs: () => void calls.push("systemJobs.stop"),
    closeWs: async () => void calls.push("ws.close"),
    removePidFile: () => void calls.push("pid.remove"),
    abortActiveRuns,
    writes: [
      { name: "transcript", settle: transcriptSettle },
      { name: "session-store", settle: sessionSettleAll },
    ],
    resources: [{ name: "mcp-server", dispose: async () => void calls.push("resource.dispose") }],
    ...overrides,
  };
  return { deps, calls, logger, abortActiveRuns, transcriptSettle, sessionSettleAll };
}

describe("createShutdownSteps — 조립의 종료 순서 (T-1230)", () => {
  it("WR-1 release: 채널 정지 시작 → 크론·시스템 작업·WS 닫기 → 채널 정지 대기 끝 → pid 삭제 (T-1365)", async () => {
    const p = fakeProcess();
    await createShutdownSteps(p.deps).release();
    // The adapter's stop() is called from a microtask, so its record lands after the three local calls were
    // made but before the WS close finished; the only fixed position is the pid file at the end.
    expect(p.calls).toEqual(["cron.stop", "systemJobs.stop", "ws.close", "channel.stop", "pid.remove"]);
  });

  it("WR-6 채널 정지가 끝나지 않아도 크론·시스템 작업·WS 닫기는 진행되고, 채널 입력 차단은 WS 닫힘 완료 전, pid 는 맨 끝 (T-1365)", async () => {
    const channelStop = deferred();
    const wsClose = deferred();
    const p = fakeProcess();
    const channel = { stop: vi.fn(() => (p.calls.push("channel.stop"), channelStop.promise)) } as unknown as ChannelAdapter;
    const deps: ShutdownStepDeps = {
      ...p.deps,
      channels: new Map([["telegram", channel]]),
      closeWs: () => (p.calls.push("ws.close"), wsClose.promise),
    };
    let released = false;
    const release = createShutdownSteps(deps).release().then(() => {
      released = true;
    });
    await flush();
    expect(p.calls).toEqual(expect.arrayContaining(["cron.stop", "systemJobs.stop", "ws.close", "channel.stop"]));
    expect(channel.stop).toHaveBeenCalledTimes(1);
    expect(p.calls).not.toContain("pid.remove");
    expect(released).toBe(false);

    wsClose.resolve();
    await flush();
    expect(p.calls).not.toContain("pid.remove");
    expect(released).toBe(false);

    channelStop.resolve();
    await release;
    expect(p.calls.at(-1)).toBe("pid.remove");
  });

  it("WR-7 WS 닫기를 기다리는 동안 채널 정지 promise 가 거부돼도 unhandledRejection 이 없고 release 가 그 오류로 거부 (T-1365)", async () => {
    const unhandled = trackUnhandled();
    try {
      const wsClose = deferred();
      const p = fakeProcess({ logger: new ThrowingLogLogger() });
      let wsClosed = false;
      const deps: ShutdownStepDeps = {
        ...p.deps,
        closeWs: () => (p.calls.push("ws.close"), wsClose.promise.then(() => void (wsClosed = true))),
      };
      const release = createShutdownSteps(deps).release();
      const outcome = release.then(
        () => "resolved",
        (error: unknown) => error,
      );
      await flush();
      await settleMacrotask();
      expect(p.calls).toContain("channel.stop");
      expect(wsClosed).toBe(false);
      wsClose.resolve();
      expect(await outcome).toEqual(LOG_SINK_DOWN);
      expect(p.calls).not.toContain("pid.remove");
      expect(unhandled.reasons).toEqual([]);
    } finally {
      unhandled.restore();
    }
  });

  it("WR-8 로컬 단계(stopCron)가 던져도 채널 정지는 시작·합류하고 release 는 그 오류로 거부 (T-1365)", async () => {
    const channelStop = deferred();
    const cronFailure = new Error("cron stop failed");
    const p = fakeProcess();
    const channel = { stop: vi.fn(() => (p.calls.push("channel.stop"), channelStop.promise)) } as unknown as ChannelAdapter;
    const deps: ShutdownStepDeps = {
      ...p.deps,
      channels: new Map([["telegram", channel]]),
      stopCron: () => {
        throw cronFailure;
      },
    };
    let settled = false;
    const outcome = createShutdownSteps(deps)
      .release()
      .then(
        () => "resolved",
        (error: unknown) => error,
      )
      .finally(() => {
        settled = true;
      });
    await flush();
    expect(channel.stop).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    channelStop.resolve();
    expect(await outcome).toBe(cronFailure);
    expect(p.calls).not.toContain("systemJobs.stop");
    expect(p.calls).not.toContain("ws.close");
    expect(p.calls).not.toContain("pid.remove");
  });

  it("WR-8b 로컬 단계와 채널 정지 promise 가 함께 실패해도 unhandledRejection 없이 release 가 거부 (T-1365)", async () => {
    const unhandled = trackUnhandled();
    try {
      const p = fakeProcess({
        logger: new ThrowingLogLogger(),
        stopCron: () => {
          throw new Error("cron stop failed");
        },
      });
      await expect(createShutdownSteps(p.deps).release()).rejects.toBeInstanceOf(Error);
      await settleMacrotask();
      expect(p.calls).not.toContain("pid.remove");
      expect(unhandled.reasons).toEqual([]);
    } finally {
      unhandled.restore();
    }
  });

  it("WR-9 채널 정지 promise 가 거부되면 로컬 입구는 닫히지만 pid 파일은 남는다 (T-1365)", async () => {
    const p = fakeProcess({ logger: new ThrowingLogLogger() });
    await expect(createShutdownSteps(p.deps).release()).rejects.toBe(LOG_SINK_DOWN);
    expect(p.calls).toEqual(expect.arrayContaining(["cron.stop", "systemJobs.stop", "ws.close"]));
    expect(p.calls).not.toContain("pid.remove");
  });

  it("WR-9b createShutdown 경유 — 채널 정지 promise 거부는 release 단계 실패 1건, drain·dispose 는 계속, exit 0 (T-1365)", async () => {
    const logger = new ThrowingLogLogger();
    const p = fakeProcess({ logger });
    const exits: number[] = [];
    const shutdown = createShutdown({
      logger,
      deadlineMs: SHUTDOWN_DEADLINE_MS,
      exit: (code) => void exits.push(code),
      startDeadline: () => {},
      ...createShutdownSteps(p.deps),
    });
    await shutdown({ reason: "signal", signal: "SIGTERM" });
    const failed = (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "gateway.shutdown.step.failed");
    expect(failed).toEqual([expect.objectContaining({ step: "release" })]);
    expect(p.transcriptSettle).toHaveBeenCalledTimes(1);
    expect(p.sessionSettleAll).toHaveBeenCalledTimes(1);
    expect(p.calls).toContain("resource.dispose");
    expect(p.calls).not.toContain("pid.remove");
    expect(exits).toEqual([0]);
  });

  it("WR-10 어댑터 stop() 자체의 실패는 단계 실패가 아니다 — 경고 1건, release 정상, pid 삭제 (T-1365)", async () => {
    for (const stop of [
      async () => {
        throw new Error("telegram down");
      },
      () => {
        throw new Error("telegram down");
      },
    ]) {
      const p = fakeProcess();
      const channel = { stop: vi.fn(stop) } as unknown as ChannelAdapter;
      await createShutdownSteps({ ...p.deps, channels: new Map([["telegram", channel]]) }).release();
      const events = (p.logger.snapshot() as Array<Record<string, unknown>>).map((e) => e["event"]);
      expect(events.filter((e) => e === "gateway.channel.stop.failed")).toHaveLength(1);
      expect(events).not.toContain("gateway.shutdown.step.failed");
      expect(p.calls.at(-1)).toBe("pid.remove");
    }
  });

  it("WR-2 drain: abortActiveRuns(shutdown, 500) 가 끝난 뒤에야 두 큐를 비운다", async () => {
    let finishAbort: () => void = () => {};
    const p = fakeProcess();
    p.abortActiveRuns.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishAbort = () => resolve({ aborted: 1, unfinished: 0 });
        }),
    );
    const drained = createShutdownSteps(p.deps).drain();
    await flush();
    expect(p.abortActiveRuns).toHaveBeenCalledWith("shutdown", { waitMs: 500 });
    expect(p.transcriptSettle).not.toHaveBeenCalled();
    expect(p.sessionSettleAll).not.toHaveBeenCalled();

    finishAbort();
    await drained;
    expect(p.transcriptSettle).toHaveBeenCalledTimes(1);
    expect(p.sessionSettleAll).toHaveBeenCalledTimes(1);
  });

  it("WR-3 createShutdown 에 세 단계를 넣으면 exit 시점에 두 큐가 이미 비워졌다", async () => {
    const p = fakeProcess();
    const exits: number[] = [];
    let settledAtExit: string[] = [];
    const shutdown = createShutdown({
      logger: p.logger,
      deadlineMs: SHUTDOWN_DEADLINE_MS,
      exit: (code) => {
        exits.push(code);
        settledAtExit = p.calls.filter((c) => c.endsWith("settle") || c.endsWith("settleAll"));
      },
      startDeadline: () => {},
      ...createShutdownSteps(p.deps),
    });
    await shutdown({ reason: "signal", signal: "SIGTERM" });
    expect(exits).toEqual([0]);
    expect(settledAtExit.sort()).toEqual(["sessionStore.settleAll", "transcript.settle"]);
    expect(p.calls.indexOf("sessionStore.settleAll")).toBeLessThan(p.calls.indexOf("resource.dispose"));
  });

  it("WR-4 상한 — run 500ms·쓰기 1s, 채널·drain·자원 상한의 합이 전체 상한보다 작다", () => {
    expect(RUN_ABORT_WAIT_MS).toBe(500);
    expect(DRAIN_WRITES_TIMEOUT_MS).toBe(1_000);
    expect(CHANNEL_STOP_TIMEOUT_MS + RUN_ABORT_WAIT_MS + DRAIN_WRITES_TIMEOUT_MS + RESOURCE_DISPOSE_TIMEOUT_MS).toBeLessThan(SHUTDOWN_DEADLINE_MS);
  });

  it("WR-5 세션 파일 큐가 멈춰도 drain 은 쓰기 상한 뒤 돌아오고 dispose 가 불린다", async () => {
    const timers: Array<{ ms: number; fire: () => void }> = [];
    const p = fakeProcess({
      startTimer: (onTimeout, ms) => {
        timers.push({ ms, fire: onTimeout });
        return () => {};
      },
    });
    p.sessionSettleAll.mockImplementationOnce(() => new Promise<void>(() => {}));
    const steps = createShutdownSteps(p.deps);
    let drained = false;
    const drain = steps.drain().then(() => {
      drained = true;
    });
    await flush();
    expect(drained).toBe(false);
    for (const t of timers.filter((t) => t.ms === DRAIN_WRITES_TIMEOUT_MS)) t.fire();
    await drain;
    await steps.dispose();
    expect(p.calls).toContain("resource.dispose");
    expect(
      (p.logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "gateway.writes.settle.timeout"),
    ).toEqual([expect.objectContaining({ name: "session-store", timeoutMs: DRAIN_WRITES_TIMEOUT_MS })]);
  });
});

describe("종료가 이어지는 셸을 닫는다 (PM-34, T-2287)", () => {
  it("PM-34 A1 셸 자원은 disposeAll 이 끝나야 끝나고, 자기 한도 1.4초를 갖는다", async () => {
    const gate = deferred();
    const disposeAll = vi.fn(() => gate.promise);
    const resource = shellManagerShutdownResource({ disposeAll });
    expect(resource).toMatchObject({ name: "shell-manager", timeoutMs: 1_400 });
    let done = false;
    const closing = resource.dispose().then(() => (done = true));
    await flush();
    expect(done).toBe(false);
    gate.resolve();
    await closing;
    expect(disposeAll).toHaveBeenCalledTimes(1);
  });

  it("A2 셸의 한도를 넣어도 종료 단계의 합은 전체 상한 안이다", () => {
    const own = shellManagerShutdownResource({ disposeAll: async () => undefined }).timeoutMs!;
    const total = CHANNEL_STOP_TIMEOUT_MS + RUN_ABORT_WAIT_MS + DRAIN_WRITES_TIMEOUT_MS + own;
    expect(total).toBe(4_900);
    expect(total).toBeLessThan(SHUTDOWN_DEADLINE_MS);
    expect(RESOURCE_DISPOSE_TIMEOUT_MS).toBe(1_000);
  });
});
