// T-1236 — run 시간 초과는 깨어 있던 시간만 잰다 (journal 20261112_t1236-cron-wake, design §5 RT).
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { createWakeSignal, type AwakeTimer, type WakeSignal } from "../../../src/platform/clock/wake-signal.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const SEC = 1_000;
const HOUR = 3_600 * SEC;
const TOL = 1_000;

/** Records each `awakeTimeout` and fires them only when the test says so. */
class FakeAwakeTimer implements AwakeTimer {
  readonly calls: { ms: number; fire: () => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  awakeTimeout(ms: number, fire: () => void): () => void {
    const cancel = vi.fn();
    this.calls.push({ ms, fire, cancel });
    return cancel;
  }
  fireAll(): void {
    for (const call of this.calls) call.fire();
  }
}

const never = () => new Promise<never>(() => {});

function runtimeWith(awakeTimer?: AwakeTimer) {
  return new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger: new InMemoryStructuredLogger(),
    ...(awakeTimer ? { awakeTimer } : {}),
  });
}

const field = (result: unknown, key: string) => (result as Record<string, unknown>)[key];

let signal: WakeSignal | undefined;
afterEach(() => {
  signal?.stop();
  signal = undefined;
  vi.useRealTimers();
});

describe("SpongeAgentRuntime — 깨어 있던 시간 run 시간 초과", () => {
  it("RT-1 run 시간 초과를 주입한 타이머에 맡기고, 터지면 timeout 으로 끝난다", async () => {
    const timer = new FakeAwakeTimer();
    const runtime = runtimeWith(timer);
    const { runId } = runtime.run({ sessionKey: "project:main:rt1", message: "m", timeoutMs: 600 * SEC, runAttempt: never });
    expect(timer.calls).toHaveLength(1);
    expect(timer.calls[0]!.ms).toBe(600 * SEC);
    timer.fireAll();
    const finished = await runtime.wait(runId, { timeoutMs: 500 });
    expect(field(finished, "runId")).toBe(runId);
    expect(field(finished, "status")).toBe("aborted");
    expect(field(finished, "abortReason")).toBe("timeout");
    expect(field(finished, "error")).toBe("run timed out");
  });

  it("RT-2 정상 종료는 타이머를 정확히 한 번 취소하고, 그 뒤 터져도 run 은 그대로", async () => {
    const timer = new FakeAwakeTimer();
    const runtime = runtimeWith(timer);
    const { runId } = runtime.run({
      sessionKey: "project:main:rt2",
      message: "m",
      timeoutMs: 600 * SEC,
      async runAttempt() {
        return { assistantText: "done" };
      },
    });
    const finished = await runtime.wait(runId, { timeoutMs: 500 });
    expect(field(finished, "status")).toBe("complete");
    expect(timer.calls[0]!.cancel).toHaveBeenCalledTimes(1);
    timer.fireAll();
    const after = await runtime.wait(runId, { timeoutMs: 50 });
    expect(field(after, "status")).toBe("complete");
  });

  it("RT-3 오류 종료·사용자 중단도 타이머를 한 번 취소한다", async () => {
    const timer = new FakeAwakeTimer();
    const runtime = runtimeWith(timer);
    const failed = runtime.run({
      sessionKey: "project:main:rt3a",
      message: "m",
      timeoutMs: 600 * SEC,
      models: ["model-a"],
      async runAttempt() {
        throw new Error("boom");
      },
    });
    expect(field(await runtime.wait(failed.runId, { timeoutMs: 500 }), "status")).toBe("error");
    expect(timer.calls[0]!.cancel).toHaveBeenCalledTimes(1);

    const aborted = runtime.run({ sessionKey: "project:main:rt3b", message: "m", timeoutMs: 600 * SEC, runAttempt: never });
    await Promise.resolve();
    runtime.abort(aborted.runId);
    const ended = await runtime.wait(aborted.runId, { timeoutMs: 500 });
    expect(field(ended, "abortReason")).toBe("aborted");
    expect(timer.calls[1]!.cancel).toHaveBeenCalledTimes(1);
    expect(timer.calls).toHaveLength(2);
  });

  it("RT-4 진짜 깨어남 신호 — 18초 깨어 있다 1시간 잠들어도 깬 직후 살아 있고, 깨어 있던 합 600초에 timeout", async () => {
    vi.useFakeTimers();
    let sleptOffset = 0;
    signal = createWakeSignal({ monotonicMs: () => Date.now() + sleptOffset });
    const runtime = runtimeWith(signal);
    const { runId } = runtime.run({ sessionKey: "project:main:rt4", message: "m", timeoutMs: 600 * SEC, runAttempt: never });
    await vi.advanceTimersByTimeAsync(18 * SEC);
    sleptOffset += HOUR;
    await vi.advanceTimersByTimeAsync(1 * SEC);
    expect(field(runtime.runStore.getRecord(runId), "status")).not.toBe("aborted");
    await vi.advanceTimersByTimeAsync(580 * SEC);
    expect(field(runtime.runStore.getRecord(runId), "status")).not.toBe("aborted");
    await vi.advanceTimersByTimeAsync(1 * SEC + TOL);
    expect(field(runtime.runStore.getRecord(runId), "abortReason")).toBe("timeout");
  });

  it("RT-5 타이머를 주입하지 않으면 지금처럼 벽시계로 timeout", async () => {
    vi.useFakeTimers();
    const runtime = runtimeWith();
    const { runId } = runtime.run({ sessionKey: "project:main:rt5", message: "m", timeoutMs: 1_000, runAttempt: never });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(field(runtime.runStore.getRecord(runId), "abortReason")).toBe("timeout");
  });
});
