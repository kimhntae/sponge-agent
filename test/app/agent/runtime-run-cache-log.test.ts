import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

// T-1871 — agent.run.completed carries the run's cache tokens, only as the provider reported them.

type Step = (input: AttemptInput) => AttemptOutput | Promise<AttemptOutput>;

async function runSteps(models: string[], steps: Step[], key: string) {
  const logger = new InMemoryStructuredLogger();
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger });
  const seen: RuntimeEvent[] = [];
  runtime.onEvent((event) => seen.push(event));
  let index = 0;
  const { runId } = runtime.run({
    sessionKey: `project:main:cache-log-${key}`,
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
  return { completed, completedEvent };
}

const throws: Step = () => {
  const err = new Error("socket hang up");
  (err as unknown as Record<string, unknown>)["code"] = "ECONNRESET";
  throw err;
};

describe("runtime — 완료 로그의 캐시 토큰 (T-1871)", () => {
  it("R1 시도가 돌려준 캐시 토큰이 로그까지 닿고, 입력·출력 토큰 칸은 없다", async () => {
    const { completed } = await runSteps(
      ["model-a"],
      [() => ({ assistantText: "ok", usage: { inputTokens: 10, outputTokens: 5, model: "model-a", cacheReadTokens: 500, cacheWriteTokens: 20 } })],
      "r1",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ cacheRead: 500, cacheWrite: 20 });
    for (const k of ["inputTokens", "outputTokens", "input", "output"]) expect(k in completed[0]!).toBe(false);
  });

  it("R2 usage 에 캐시 칸이 없으면 두 키가 없다", async () => {
    const { completed } = await runSteps(
      ["model-a"],
      [() => ({ assistantText: "ok", usage: { inputTokens: 10, outputTokens: 5, model: "model-a" } })],
      "r2",
    );
    expect(completed).toHaveLength(1);
    expect("cacheRead" in completed[0]!).toBe(false);
    expect("cacheWrite" in completed[0]!).toBe(false);
  });

  it("R3 usage 자체가 없어도 run 은 완료되고 두 키가 없다", async () => {
    const { completed } = await runSteps(["model-a"], [() => ({ assistantText: "ok" })], "r3");
    expect(completed).toHaveLength(1);
    expect("cacheRead" in completed[0]!).toBe(false);
    expect("cacheWrite" in completed[0]!).toBe(false);
  });

  it("R4 앞 시도가 던지고 넘어가면 답을 낸 시도의 값만", async () => {
    const { completed } = await runSteps(
      ["model-a", "model-b"],
      [throws, () => ({ assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, model: "model-b", cacheReadTokens: 7, cacheWriteTokens: 3 } })],
      "r4",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ attempt: 2, cacheRead: 7, cacheWrite: 3 });
  });

  it("R5 앞 시도가 빈 답으로 버려지면(T-1226) 그 시도의 캐시 토큰은 섞이지 않는다", async () => {
    const { completed } = await runSteps(
      ["model-a", "model-b"],
      [
        () => ({ assistantText: "", cutOff: "empty", usage: { inputTokens: 1, outputTokens: 0, model: "model-a", cacheReadTokens: 999, cacheWriteTokens: 99 } }),
        () => ({ assistantText: "ok", usage: { inputTokens: 1, outputTokens: 1, model: "model-b", cacheReadTokens: 7, cacheWriteTokens: 3 } }),
      ],
      "r5",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ cacheRead: 7, cacheWrite: 3 });
  });

  it("R6 새 세션 첫 run 의 로그 cacheRead 는 run.completed 의 세션 누계와 같다", async () => {
    const { completed, completedEvent } = await runSteps(
      ["model-a"],
      [() => ({ assistantText: "ok", usage: { inputTokens: 10, outputTokens: 5, model: "model-a", cacheReadTokens: 500, cacheWriteTokens: 20 } })],
      "r6",
    );
    const data = completedEvent?.data as Record<string, unknown>;
    expect(data["sessionTotalCacheRead"]).toBe(500);
    expect(completed[0]!["cacheRead"]).toBe(data["sessionTotalCacheRead"]);
  });
});
