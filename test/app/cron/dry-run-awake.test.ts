import { afterEach, describe, expect, it, vi } from "vitest";
import { createCronDryRun } from "../../../src/app/cron/dry-run.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";

const SESSION = "project:stocks:cron:job-1";

/** Fires only when the test says the awake time has passed. */
class FakeAwakeTimer implements AwakeTimer {
  readonly calls: { ms: number; fire: () => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  awakeTimeout(ms: number, fire: () => void): () => void {
    const cancel = vi.fn();
    this.calls.push({ ms, fire, cancel });
    return cancel;
  }
}

/** Waits until the check's signal is cut, then throws like a provider does (a bare abort error). */
const waitsForAbort: AttemptExecutor = (input) =>
  new Promise((_resolve, reject) => {
    input.abortSignal?.addEventListener("abort", () => reject(new DOMException("Run aborted", "AbortError")), { once: true });
  });

function portWith(executor: AttemptExecutor, extra: { timer?: AwakeTimer; signal?: () => AbortSignal } = {}) {
  return createCronDryRun({
    robots: async () => "allowed",
    executor: () => executor,
    resolveModel: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
    ...extra,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createCronDryRun — 깨어 있던 시간 (T-1564)", () => {
  it("AW-D1 점검 제한은 주입한 타이머가 180 s 로 재고, 다 차면 timedOut:true", async () => {
    const timer = new FakeAwakeTimer();
    let seenSignal: AbortSignal | undefined;
    const executor: AttemptExecutor = (input) => {
      seenSignal = input.abortSignal;
      return waitsForAbort(input);
    };
    const pending = portWith(executor, { timer }).inspect({ prompt: "x", sessionKey: SESSION });
    await Promise.resolve();
    expect(timer.calls).toHaveLength(1);
    expect(timer.calls[0]!.ms).toBe(180_000);
    timer.calls[0]!.fire();
    const report = await pending;
    expect(report).toEqual({ ok: false, reason: "Run aborted", timedOut: true });
    expect((seenSignal?.reason as Error).name).toBe("TimeoutError");
  });

  it("AW-D2 벽시계가 제한을 넘겨도 점검은 끊기지 않는다", async () => {
    vi.useFakeTimers();
    const timer = new FakeAwakeTimer();
    let aborted: boolean | undefined;
    const executor: AttemptExecutor = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 400_000));
      aborted = input.abortSignal?.aborted;
      return { assistantText: "done" } as never;
    };
    const pending = portWith(executor, { timer }).inspect({ prompt: "x", sessionKey: SESSION });
    await vi.advanceTimersByTimeAsync(400_000);
    const report = await pending;
    expect(aborted).toBe(false);
    expect(report.ok).toBe(true);
  });

  it("AW-D3 주입한 signal 이 이긴다", async () => {
    const timer = new FakeAwakeTimer();
    const injected = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const executor: AttemptExecutor = (input) => {
      seenSignal = input.abortSignal;
      return waitsForAbort(input);
    };
    const pending = portWith(executor, { timer, signal: () => injected.signal }).inspect({ prompt: "x", sessionKey: SESSION });
    await Promise.resolve();
    expect(seenSignal).toBe(injected.signal);
    expect(timer.calls).toHaveLength(0);
    injected.abort(new DOMException("t", "TimeoutError"));
    expect(await pending).toMatchObject({ ok: false, timedOut: true });
  });

  it("AW-D4 점검이 끝나면 성공·실패·throw 모두 타이머를 한 번 끈다", async () => {
    const outcomes: AttemptExecutor[] = [
      async () => ({ assistantText: "done" }) as never,
      async () => ({ assistantText: "", error: "failed" }) as never,
      async () => {
        throw new Error("provider down");
      },
    ];
    for (const executor of outcomes) {
      const timer = new FakeAwakeTimer();
      await portWith(executor, { timer }).inspect({ prompt: "x", sessionKey: SESSION });
      expect(timer.calls).toHaveLength(1);
      expect(timer.calls[0]!.cancel).toHaveBeenCalledTimes(1);
    }
  });
});
