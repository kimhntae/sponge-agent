import { describe, expect, it, vi } from "vitest";
import { AutoReplyPipeline } from "../../../src/app/auto-reply/pipeline.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const testLogger = new InMemoryStructuredLogger();

function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  return vi.waitFor(() => { if (!fn()) throw new Error("not done"); }, { timeout: timeoutMs });
}

const phaseStreamMap: Record<string, string> = {
  started: "run.started",
  complete: "run.completed",
  aborted: "run.aborted",
  error: "run.failed",
};

function isPhase(e: RuntimeEvent, phase: string): boolean {
  return e.stream === (phaseStreamMap[phase] ?? `run.${phase}`);
}

function makeInstantExecutor(delayMs = 0): AttemptExecutor {
  return async (params) => {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (params.abortSignal?.aborted) throw new Error("aborted");
    return { assistantText: `echo: ${params.turn}` };
  };
}

function makeRuntime(delayMs = 0) {
  return new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, attemptExecutor: makeInstantExecutor(delayMs) });
}

describe("AutoReplyPipeline — 유휴 세션 (즉시 실행)", () => {
  it("세션 유휴 시 즉시 실행", async () => {
    const runtime = makeRuntime();
    const pipeline = new AutoReplyPipeline(runtime);
    const completed: RuntimeEvent[] = [];
    runtime.onEvent((e) => { if (isPhase(e, "complete")) completed.push(e); });
    const onAccepted = vi.fn();

    pipeline.submit({ sessionKey: "project:main:user-1", message: "hello", onAccepted });

    await waitFor(() => completed.length >= 1);
    expect(completed.length).toBe(1);
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });
});

describe("AutoReplyPipeline — 바쁜 세션 (T-243: 기다리지 않고 바로 run 으로 등록)", () => {
  it("P2 바쁜 세션에 보낸 메시지도 즉시 run 으로 등록되고 순서대로 답한다", async () => {
    const runtime = makeRuntime(30);
    const pipeline = new AutoReplyPipeline(runtime);
    const sessionKey = "project:main:busy-run";
    const accepted: string[] = [];
    const completed: string[] = [];
    runtime.onEvent((e) => { if (isPhase(e, "complete")) completed.push(e.runId); });

    pipeline.submit({ sessionKey, message: "first", onAccepted: (id) => accepted.push(id) });
    pipeline.submit({ sessionKey, message: "second", onAccepted: (id) => accepted.push(id) });

    // 둘 다 제출 즉시 수락된다 — 앞 run 이 끝나길 기다리지 않는다.
    expect(accepted).toHaveLength(2);
    await waitFor(() => completed.length === 2);
    expect(completed).toEqual(accepted);
  });

  it("P5 대기 상한이 없다 — 11건을 보내면 11건 모두 답한다", async () => {
    const runtime = makeRuntime(1);
    const pipeline = new AutoReplyPipeline(runtime);
    const sessionKey = "project:main:no-cap";
    const completed: RuntimeEvent[] = [];
    runtime.onEvent((e) => { if (isPhase(e, "complete")) completed.push(e); });

    for (let i = 0; i < 11; i++) pipeline.submit({ sessionKey, message: `m${i}` });

    await waitFor(() => completed.length === 11, 5000);
    expect(completed).toHaveLength(11);
  });
});

describe("AutoReplyPipeline — skipIfBusy (cron)", () => {
  it("P3 바쁜 세션에는 쌓지 않고 onSkipped로 돌려준다", async () => {
    const runtime = makeRuntime(50);
    const pipeline = new AutoReplyPipeline(runtime);
    const sessionKey = "project:main:busy";
    const completed: RuntimeEvent[] = [];
    runtime.onEvent((e) => { if (isPhase(e, "complete")) completed.push(e); });

    const onAccepted = vi.fn();
    pipeline.submit({ sessionKey, message: "first", onAccepted });
    await waitFor(() => onAccepted.mock.calls.length === 1);

    const onSkipped = vi.fn();
    const onAcceptedLate = vi.fn();
    pipeline.submit({ sessionKey, message: "cron", skipIfBusy: true, onAccepted: onAcceptedLate, onSkipped });

    expect(onSkipped).toHaveBeenCalledTimes(1);
    expect(onAcceptedLate).not.toHaveBeenCalled();
    // 나중에 엉뚱한 시각에 배달되지 않는다 — 첫 메시지만 끝나고 더 늘지 않는다.
    await waitFor(() => completed.length === 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(completed).toHaveLength(1);
  });

  it("P4 유휴 세션이면 skipIfBusy여도 평소처럼 즉시 실행된다", async () => {
    const runtime = makeRuntime();
    const pipeline = new AutoReplyPipeline(runtime);
    const onAccepted = vi.fn();
    const onSkipped = vi.fn();

    pipeline.submit({ sessionKey: "project:main:idle", message: "cron", skipIfBusy: true, onAccepted, onSkipped });

    await waitFor(() => onAccepted.mock.calls.length === 1);
    expect(onSkipped).not.toHaveBeenCalled();
  });

  it("C8 TR-16 pastToolLines 는 runtime.run 에 그대로 넘어간다 (T-1920·T-2020)", () => {
    const runtime = makeRuntime();
    const run = vi.spyOn(runtime, "run");
    const pipeline = new AutoReplyPipeline(runtime);

    pipeline.submit({ sessionKey: "project:main:cron:c8", message: "cron", skipIfBusy: true, pastToolLines: "trace" });

    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0]).toMatchObject({ pastToolLines: "trace" });
    run.mockRestore();
  });

  it.each([[5], [undefined]])("PL-12 pastRunLimit 는 runtime.run 에 그대로 넘어간다 — %s (T-2153)", (pastRunLimit) => {
    const runtime = makeRuntime();
    const run = vi.spyOn(runtime, "run");
    new AutoReplyPipeline(runtime).submit({
      sessionKey: "project:main:cron:pl12",
      message: "cron",
      skipIfBusy: true,
      ...(pastRunLimit !== undefined ? { pastRunLimit } : {}),
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0].pastRunLimit).toBe(pastRunLimit);
    run.mockRestore();
  });

  it.each([[{ atMs: 1_797_000_000_000 }], ["in-message" as const], [undefined]])(
    "CD-10 runDate 는 runtime.run 에 그대로 넘어간다 — %j (T-2027)",
    (runDate) => {
      const runtime = makeRuntime();
      const run = vi.spyOn(runtime, "run");
      new AutoReplyPipeline(runtime).submit({
        sessionKey: "project:main:cron:cd10",
        message: "cron",
        skipIfBusy: true,
        ...(runDate !== undefined ? { runDate } : {}),
      });
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0]![0].runDate).toEqual(runDate);
      run.mockRestore();
    },
  );
});
