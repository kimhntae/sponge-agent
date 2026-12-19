import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

// T-1893 — agent.run.completed carries the last model call's occupied tokens, only as the provider reported them.

type Step = (input: AttemptInput) => AttemptOutput | Promise<AttemptOutput>;

async function runSteps(models: string[], steps: Step[], key: string) {
  const logger = new InMemoryStructuredLogger();
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger });
  const seen: RuntimeEvent[] = [];
  runtime.onEvent((event) => seen.push(event));
  let index = 0;
  const { runId } = runtime.run({
    sessionKey: `project:main:occupied-log-${key}`,
    message: "x",
    models,
    async runAttempt(input) {
      const step = steps[Math.min(index, steps.length - 1)]!;
      index += 1;
      return step(input);
    },
  });
  await runtime.wait(runId);
  const completed = logger.snapshot().filter((e) => e.event === "agent.run.completed") as Array<Record<string, unknown>>;
  const completedEvent = seen.find((e) => e.runId === runId && e.stream === "run.completed");
  return { runId, completed, completedEvent };
}

const throws: Step = () => {
  const err = new Error("socket hang up");
  (err as unknown as Record<string, unknown>)["code"] = "ECONNRESET";
  throw err;
};

describe("runtime — 완료 로그의 마지막 호출 점유 토큰 (T-1893)", () => {
  it("T-1893 C1 보고된 점유가 로그에 닿고 이웃 칸도 그대로 실린다", async () => {
    const { runId, completed } = await runSteps(
      ["model-a"],
      [
        () => ({
          assistantText: "ok",
          usage: { inputTokens: 10, outputTokens: 5, model: "model-a", cacheReadTokens: 500, cacheWriteTokens: 20, contextOccupiedTokens: 4321 },
        }),
      ],
      "c1",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ runId, attempt: 1, model: "model-a", contextOccupied: 4321, cacheRead: 500, cacheWrite: 20 });
  });

  it("T-1893 C2 usage 에 점유 칸이 없으면 키가 없다", async () => {
    const { completed } = await runSteps(
      ["model-a"],
      [() => ({ assistantText: "ok", usage: { inputTokens: 10, outputTokens: 5, model: "model-a" } })],
      "c2",
    );
    expect(completed).toHaveLength(1);
    expect("contextOccupied" in completed[0]!).toBe(false);
  });

  it("T-1893 C3 usage 자체가 없어도 run 은 완료되고 키가 없다", async () => {
    const { completed } = await runSteps(["model-a"], [() => ({ assistantText: "ok" })], "c3");
    expect(completed).toHaveLength(1);
    expect("contextOccupied" in completed[0]!).toBe(false);
  });

  it("T-1893 C4 앞 시도가 던지고 넘어가면 답을 낸 시도의 값", async () => {
    const { completed } = await runSteps(
      ["model-a", "model-b"],
      [throws, () => ({ assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, model: "model-b", contextOccupiedTokens: 777 } })],
      "c4",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ attempt: 2, contextOccupied: 777 });
  });

  it("T-1893 C5 앞 시도가 빈 답으로 버려지면 그 시도의 점유는 섞이지 않는다", async () => {
    const { completed } = await runSteps(
      ["model-a", "model-b"],
      [
        () => ({ assistantText: "", cutOff: "empty", usage: { inputTokens: 1, outputTokens: 0, model: "model-a", contextOccupiedTokens: 999 } }),
        () => ({ assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, model: "model-b", contextOccupiedTokens: 777 } }),
      ],
      "c5",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]!["contextOccupied"]).toBe(777);
  });

  it("T-1893 C6 점유 0 은 칸 없음이 아니라 0 으로 실린다", async () => {
    const { completed } = await runSteps(
      ["model-a"],
      [() => ({ assistantText: "ok", usage: { inputTokens: 0, outputTokens: 1, model: "model-a", contextOccupiedTokens: 0 } })],
      "c6",
    );
    expect(completed).toHaveLength(1);
    expect("contextOccupied" in completed[0]!).toBe(true);
    expect(completed[0]!["contextOccupied"]).toBe(0);
  });

  it("T-1893 C7 run.completed 이벤트의 점유 기본값은 그대로다", async () => {
    const without = await runSteps(
      ["model-a"],
      [() => ({ assistantText: "ok", usage: { inputTokens: 10, outputTokens: 5, model: "model-a" } })],
      "c7-without",
    );
    expect((without.completedEvent?.data as Record<string, unknown>)["contextOccupiedTokens"]).toBe(0);
    const withValue = await runSteps(
      ["model-a"],
      [() => ({ assistantText: "ok", usage: { inputTokens: 10, outputTokens: 5, model: "model-a", contextOccupiedTokens: 4321 } })],
      "c7-with",
    );
    expect((withValue.completedEvent?.data as Record<string, unknown>)["contextOccupiedTokens"]).toBe(4321);
  });
});
