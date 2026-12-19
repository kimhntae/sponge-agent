/**
 * T-1809 — 이미 멈추는 중인 실행에 다시 온 abort 는 첫 이유를 덮지 않는다(D215: 첫 이유 = 시간 초과를 남긴다).
 * 실행에 보낸 신호의 이유와 실행 기록의 이유가 같아야 한다. 재현: 시간 초과로 요약 호출이 끊기는 동안 `/stop` 이
 * 오면, 요약이 AbortError 가 아닌 오류로 끝나 기록이 `aborted` 로 바뀌었다. 근거 design 20261202_t1763-t1809-b2 §5 AB.
 */
import { describe, expect, it, vi } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { ContextEntry } from "../../../src/core/compaction/types.js";
import { CompactionFailureError } from "../../../src/core/compaction/overflow.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

/** Holds the run timeout and fires it only when the test says so. */
class FakeAwakeTimer implements AwakeTimer {
  private fires: Array<() => void> = [];
  awakeTimeout(_ms: number, fire: () => void): () => void {
    this.fires.push(fire);
    return vi.fn();
  }
  fireAll(): void {
    for (const fire of this.fires) fire();
  }
}

type Gate = { readonly opened: Promise<void>; open(): void };
function gate(): Gate {
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

/**
 * A compaction manager whose summary call waits on the run signal: once the signal fires it waits for `release`
 * and then fails with a compaction failure — not an AbortError — the way a cut summary call ends.
 */
function cutSummaryCompaction(entered: Gate, release: Gate, seenSignals: AbortSignal[]): CompactionManager {
  return {
    runWithCompaction: async <T>(
      _session: unknown,
      _getMessages: () => ContextEntry[],
      _run: (messages: ContextEntry[]) => Promise<T>,
      _mode: unknown,
      options: { signal?: AbortSignal },
    ): Promise<T> => {
      const signal = options.signal!;
      seenSignals.push(signal);
      entered.open();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      await release.opened;
      throw new CompactionFailureError("summary call was cut");
    },
  } as unknown as CompactionManager;
}

function assemble(options: { compactionManager?: CompactionManager } = {}) {
  const logger = new InMemoryStructuredLogger();
  const timer = new FakeAwakeTimer();
  const runtime = new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger,
    awakeTimer: timer,
    ...(options.compactionManager ? { compactionManager: options.compactionManager } : {}),
    attemptExecutor: async () => ({ assistantText: "ok" }),
  });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));
  const abortedEvents = (runId: string) => events.filter((e) => e.runId === runId && e.stream === "run.aborted");
  const abortedLogs = (runId: string) =>
    (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "agent.run.aborted" && e["runId"] === runId);
  return { runtime, timer, abortedEvents, abortedLogs };
}

const field = (result: unknown, key: string) => (result as Record<string, unknown>)[key];
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** An attempt that resolves only when the test lets it, and then fails with a plain error (not an AbortError). */
function lateFailingAttempt(release: Gate, entered: Gate, seenSignals: AbortSignal[]) {
  return async ({ abortSignal }: { abortSignal?: AbortSignal }): Promise<never> => {
    if (abortSignal) seenSignals.push(abortSignal);
    entered.open();
    await release.opened;
    throw new Error("provider stream closed");
  };
}

describe("SpongeAgentRuntime.abort — 첫 이유를 남긴다 (T-1809)", () => {
  it("AB-1 요약 중 시간 초과 뒤 /stop — 요약이 AbortError 아닌 오류로 끝나도 기록은 timeout", async () => {
    const entered = gate();
    const release = gate();
    const signals: AbortSignal[] = [];
    const t = assemble({ compactionManager: cutSummaryCompaction(entered, release, signals) });
    const { runId } = t.runtime.run({ sessionKey: "project:main:ab1", message: "m", timeoutMs: 600_000 });
    await entered.opened;

    t.timer.fireAll();
    t.runtime.abort(runId, { reason: "user_stop" });
    release.open();

    const finished = await t.runtime.wait(runId, { timeoutMs: 2_000 });
    expect(field(finished, "status")).toBe("aborted");
    expect(field(finished, "abortReason")).toBe("timeout");
    expect(t.abortedEvents(runId).map((e) => (e.data as Record<string, unknown>)["reason"])).toEqual(["timeout"]);
    expect(signals[0]!.reason).toBe("timeout");
  });

  it("AB-2 시도 중 시간 초과 뒤 /stop (요약 없음) — 기록은 timeout", async () => {
    const entered = gate();
    const release = gate();
    const signals: AbortSignal[] = [];
    const t = assemble();
    const { runId } = t.runtime.run({
      sessionKey: "project:main:ab2",
      message: "m",
      timeoutMs: 600_000,
      runAttempt: lateFailingAttempt(release, entered, signals),
    });
    await entered.opened;

    t.timer.fireAll();
    t.runtime.abort(runId, { reason: "user_stop" });
    release.open();

    const finished = await t.runtime.wait(runId, { timeoutMs: 2_000 });
    expect(field(finished, "status")).toBe("aborted");
    expect(field(finished, "abortReason")).toBe("timeout");
  });

  it("AB-3·AB-4 멈추는 중인 실행의 두 번째 abort 는 첫 이유만 돌려주고 신호를 다시 보내지 않는다", async () => {
    const entered = gate();
    const release = gate();
    const signals: AbortSignal[] = [];
    const t = assemble({ compactionManager: cutSummaryCompaction(entered, release, signals) });
    const { runId } = t.runtime.run({ sessionKey: "project:main:ab3", message: "m", timeoutMs: 600_000 });
    await entered.opened;
    const listener = vi.fn();
    signals[0]!.addEventListener("abort", listener);

    t.timer.fireAll();
    const second = t.runtime.abort(runId, { reason: "user_stop" });

    expect(second).toEqual({ runId, status: "aborted", aborted: true, reason: "timeout" });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(signals[0]!.reason).toBe("timeout");
    expect(field(t.runtime.runStore.getRecord(runId), "abortReason")).toBe("timeout");
    release.open();
    await t.runtime.wait(runId, { timeoutMs: 2_000 });
  });

  it("AB-5 순서 반대 — /stop 으로 멈추는 중에 시간 초과가 와도 aborted 를 남긴다", async () => {
    const entered = gate();
    const release = gate();
    const signals: AbortSignal[] = [];
    const t = assemble({ compactionManager: cutSummaryCompaction(entered, release, signals) });
    const { runId } = t.runtime.run({ sessionKey: "project:main:ab5", message: "m", timeoutMs: 600_000 });
    await entered.opened;

    t.runtime.abort(runId, { reason: "user_stop" });
    t.timer.fireAll();
    release.open();

    const finished = await t.runtime.wait(runId, { timeoutMs: 2_000 });
    expect(field(finished, "status")).toBe("aborted");
    expect(field(finished, "abortReason")).toBe("aborted");
    expect(signals[0]!.reason).toBe("aborted");
  });

  it("AB-6 종료 drain 이 시간 초과로 멈추는 중인 실행을 만나도 timeout 이고 종료 이벤트·로그는 한 번", async () => {
    const entered = gate();
    const release = gate();
    const signals: AbortSignal[] = [];
    const t = assemble({ compactionManager: cutSummaryCompaction(entered, release, signals) });
    const { runId } = t.runtime.run({ sessionKey: "project:main:ab6", message: "m", timeoutMs: 600_000 });
    await entered.opened;

    t.timer.fireAll();
    const drained = t.runtime.abortActiveRuns("shutdown", { waitMs: 2_000 });
    await tick();
    release.open();
    await drained;

    const finished = await t.runtime.wait(runId, { timeoutMs: 2_000 });
    expect(field(finished, "abortReason")).toBe("timeout");
    expect(t.abortedEvents(runId)).toHaveLength(1);
    expect(t.abortedLogs(runId)).toHaveLength(1);
  });

  it("AB-7 처음 abort 는 그대로 — 그 이유로 신호를 보내고 기록한다", async () => {
    const entered = gate();
    const release = gate();
    const signals: AbortSignal[] = [];
    const t = assemble({ compactionManager: cutSummaryCompaction(entered, release, signals) });
    const { runId } = t.runtime.run({ sessionKey: "project:main:ab7", message: "m", timeoutMs: 600_000 });
    await entered.opened;

    const first = t.runtime.abort(runId, { reason: "user_stop" });
    expect(first).toEqual({ runId, status: "aborted", aborted: true, reason: "aborted" });
    expect(signals[0]!.reason).toBe("aborted");
    release.open();
    const finished = await t.runtime.wait(runId, { timeoutMs: 2_000 });
    expect(field(finished, "abortReason")).toBe("aborted");
  });
});
