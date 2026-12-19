import { describe, expect, it } from "vitest";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { AttemptController } from "../../../src/app/agent/attempt-controller.js";
import type { RunRecord } from "../../../src/app/agent/run-store.js";
import type { AttemptOutput } from "../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

function makeRunRecord(aborted = false, abortReason?: string): RunRecord {
  const controller = new AbortController();
  if (aborted) {
    controller.abort();
  }
  return {
    runId: "run-1",
    sessionId: "sess-1",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    message: "hello",
    status: "streaming",
    acceptedAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    completedAt: null,
    attempts: 1,
    modelTrace: ["claude-sonnet-5"],
    result: null,
    error: null,
    abortReason: abortReason ?? null,
    waiters: [],
    abortController: controller,
    timeoutHandle: null,
    usage: { toolCalls: 0, assistantMessages: 0 },
  };
}

describe("AttemptController — execute()", () => {
  it("runAttempt가 정상 완료하면 결과 반환", async () => {
    const output = { assistantText: "hi" };
    const controller = new AttemptController({});

    const result = await controller.execute(makeRunRecord(), {
      runId: "run-1",
      sessionId: "sess-1",
      attempt: 1,
      provider: "anthropic",
      model: "default",
      turn: "hello",
      history: [],
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      runAttempt: async () => output,
    });

    expect(result).toEqual(output);
  });

  it("signal이 이미 aborted 상태면 즉시 AbortError", async () => {
    const controller = new AttemptController({});
    const record = makeRunRecord(true);

    await expect(
      controller.execute(record, {
        runId: "run-1",
        sessionId: "sess-1",
        attempt: 1,
        provider: "anthropic",
        model: "default",
        turn: "hello",
        history: [],
        sessionKey: normalizeStoreSessionKey("project:main:test"),
        runAttempt: async () => { throw new Error("should not reach"); },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("실행 중 abort 신호 수신 시 AbortError", async () => {
    const abortController = new AbortController();
    const record = {
      ...makeRunRecord(),
      abortController,
    } as RunRecord;

    const controller = new AttemptController({});

    const executePromise = controller.execute(record, {
      runId: "run-1",
      sessionId: "sess-1",
      attempt: 1,
      provider: "anthropic",
      model: "default",
      turn: "hello",
      history: [],
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      runAttempt: () =>
        new Promise<AttemptOutput>((resolve) =>
          setTimeout(() => resolve({ assistantText: "late" }), 5000),
        ),
    });

    // 100ms 후 abort
    setTimeout(() => abortController.abort(), 10);

    await expect(executePromise).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("AttemptController — toolRegistry 전달", () => {
  it("baseToolRegistry를 그대로 executeRunAttempt에 넘긴다", async () => {
    const baseTool = {
      getTools: () => [],
      getTool: () => undefined,
    };
    const controller = new AttemptController({ baseToolRegistry: baseTool as never });

    const output = {};
    let receivedRegistry: unknown;

    await controller.execute(makeRunRecord(), {
      runId: "run-1",
      sessionId: "sess-1",
      attempt: 1,
      provider: "anthropic",
      model: "default",
      turn: "hello",
      history: [],
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      runAttempt: async (input) => {
        receivedRegistry = input.toolRegistry;
        return output as never;
      },
    });

    expect(receivedRegistry).toBe(baseTool);
  });
});

describe("AttemptController — 늦은 거부 기록 (원칙 3)", () => {
  it("abort가 이긴 뒤 시도가 늦게 거부돼도 unhandledRejection이 아니고 debug로 남는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const controller = new AttemptController({ logger });
    const record = makeRunRecord();
    let rejectAttempt!: (err: Error) => void;

    const running = controller.execute(record, {
      runId: "run-1",
      sessionId: "sess-1",
      attempt: 1,
      provider: "anthropic",
      model: "default",
      turn: "hello",
      history: [],
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      runAttempt: () =>
        new Promise<AttemptOutput>((_resolve, reject) => {
          rejectAttempt = reject;
        }),
    });
    record.abortController.abort();
    await expect(running).rejects.toThrow();

    rejectAttempt(new Error("late boom"));
    await new Promise((r) => setTimeout(r, 10));

    expect(logger.snapshot().find((e) => e.event === "agent.attempt.settled_rejection")).toMatchObject({
      level: "debug",
      runId: "run-1",
      aborted: true,
      error: "late boom",
    });
  });
});

