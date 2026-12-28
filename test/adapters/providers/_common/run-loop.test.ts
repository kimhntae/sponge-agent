import { describe, it, expect } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { runToolLoop, type ToolLoopTurn } from "../../../../src/adapters/providers/_common/run-loop.js";
import type { ExecutorDeps } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { callOccupancy } from "../../../../src/adapters/providers/_common/token-utils.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { turnOf } from "../../../helpers/tool-loop-turn.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-085 — 공용 루프의 최종 usage·점유량·usage-missing 경고는 "보고된 usage 가 있는가" 하나로 정한다.

type TurnUsage = NonNullable<ToolLoopTurn["usage"]>;

const input = {
  runId: "r1",
  sessionId: "s1",
  attempt: 1,
  provider: "fake",
  model: "m1",
  history: [] as AttemptInput["history"], turn: "hi",
  sessionKey: "project:main:test",
  abortSignal: new AbortController().signal,
  workingDir: "/tmp",
} as AttemptInput;

const registry: ToolRegistry = {
  listTools: async () => [defineTool("noop", "", Type.Unknown(), TEST_TOOL_SECURITY)],
  executeTool: async () => "ok",
};

function makeDeps(logger: InMemoryStructuredLogger): ExecutorDeps {
  return { toolPolicy: allowAllPolicy(), toolRegistry: registry, logger } as unknown as ExecutorDeps;
}

/** 각 턴의 usage 를 순서대로 돌려주는 가짜 callModel. 마지막 턴 말고는 도구 호출로 다음 턴을 잇는다. */
async function run(turns: Array<TurnUsage | undefined>, opts: { warnOnMissingUsage?: boolean } = {}) {
  const logger = new InMemoryStructuredLogger();
  let turn = 0;
  const result = await runToolLoop({
    input,
    deps: makeDeps(logger),
    model: "m1",
    providerName: "fake",
    logger,
    ...(opts.warnOnMissingUsage !== undefined ? { warnOnMissingUsage: opts.warnOnMissingUsage } : {}),
    callModel: async () => {
      const usage = turns[turn];
      const isLast = turn === turns.length - 1;
      turn += 1;
      return turnOf({
        text: "t",
        toolCalls: isLast ? [] : [{ id: `c${turn}`, name: "noop", input: {} }],
        ...(usage ? { usage } : {}),
      });
    },
    replaceTurn: () => undefined,
    withdrawToolResults: () => undefined,
    submitToolResults: () => undefined,
  });
  return { result, logger };
}

describe("runToolLoop — usage 판정 (T-085)", () => {
  it("R1: 입력 0 + 출력 > 0 → usage 가 실리고 출력이 보존된다", async () => {
    const { result } = await run([{ inputTokens: 0, outputTokens: 7 }]);
    expect(result.usage).toMatchObject({ inputTokens: 0, outputTokens: 7, model: "m1" });
  });

  it("R2: 입력·출력 0 + 캐시 읽기 > 0 → usage 가 있다 (undefined 아님)", async () => {
    const { result } = await run([{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1200 }]);
    expect(result.usage).toBeDefined();
  });

  it("R3: 점유량이 0 이면 contextOccupiedTokens 필드가 없다 (0 이 아니다)", async () => {
    const { result } = await run([{ inputTokens: 0, outputTokens: 7 }]);
    expect(result.usage).toBeDefined();
    expect("contextOccupiedTokens" in (result.usage ?? {})).toBe(false);
  });

  it("R4: 입력 0 이고 캐시 > 0 → 점유량은 callOccupancy 값이다", async () => {
    const turn = { inputTokens: 0, outputTokens: 3, cacheReadTokens: 1200, cacheWriteTokens: 50 };
    const { result } = await run([turn]);
    expect(result.usage?.contextOccupiedTokens).toBe(callOccupancy(turn));
    expect(result.usage?.contextOccupiedTokens).toBe(1250);
  });

  it("R5: 정상 입력 여러 턴 — 입출력은 누적하고 점유량은 마지막 호출 값이다", async () => {
    const { result } = await run([
      { inputTokens: 30_000, outputTokens: 10 },
      { inputTokens: 55_000, outputTokens: 20, cacheReadTokens: 5_000 },
    ]);
    expect(result.usage).toEqual({
      inputTokens: 85_000,
      outputTokens: 30,
      model: "m1",
      contextOccupiedTokens: 60_000,
      cacheReadTokens: 5_000,
    });
  });

  it("CT-01 (T-141): 캐시를 보고하지 않는 provider 의 usage 에는 캐시 키 자체가 없다", async () => {
    const { result } = await run([
      { inputTokens: 10, outputTokens: 1 },
      { inputTokens: 20, outputTokens: 2 },
    ]);
    expect(result.usage).toMatchObject({ inputTokens: 30, outputTokens: 3 });
    expect("cacheReadTokens" in (result.usage ?? {})).toBe(false);
    expect("cacheWriteTokens" in (result.usage ?? {})).toBe(false);
  });

  it("CT-02 (T-141): 턴마다 보고된 캐시 읽기·쓰기를 더한다 (보고된 0 도 합에 들어간다)", async () => {
    const { result } = await run([
      { inputTokens: 1, outputTokens: 1, cacheReadTokens: 100, cacheWriteTokens: 50 },
      { inputTokens: 1, outputTokens: 1, cacheReadTokens: 200, cacheWriteTokens: 0 },
    ]);
    expect(result.usage?.cacheReadTokens).toBe(300);
    expect(result.usage?.cacheWriteTokens).toBe(50);
  });

  it("CT-03 (T-141): 한 필드만 보고되면 보고되지 않은 필드는 키가 없다", async () => {
    const { result } = await run([
      { inputTokens: 1, outputTokens: 1 },
      { inputTokens: 1, outputTokens: 1, cacheReadTokens: 70 },
    ]);
    expect(result.usage?.cacheReadTokens).toBe(70);
    expect("cacheWriteTokens" in (result.usage ?? {})).toBe(false);
  });

  it("R6: warnOnMissingUsage — 입력 0 이어도 출력이 보고되면 usage-missing 경고가 없다", async () => {
    const { logger } = await run([{ inputTokens: 0, outputTokens: 7 }], { warnOnMissingUsage: true });
    expect(logger.snapshot().some((e) => e.event === "fake.executor.usage-missing")).toBe(false);
  });

  it("R7: warnOnMissingUsage — usage 가 없거나 전부 0 이면 undefined 와 경고 1회", async () => {
    const cases: Array<Array<TurnUsage | undefined>> = [[undefined], [{ inputTokens: 0, outputTokens: 0 }]];
    for (const turns of cases) {
      const { result, logger } = await run(turns, { warnOnMissingUsage: true });
      expect(result.usage).toBeUndefined();
      expect(logger.snapshot().filter((e) => e.event === "fake.executor.usage-missing")).toHaveLength(1);
    }
  });

  it("R8: 하나라도 보고된 턴이 있으면 usage 가 있다", async () => {
    const { result } = await run([
      { inputTokens: 0, outputTokens: 0 },
      { inputTokens: 0, outputTokens: 4 },
    ]);
    expect(result.usage).toMatchObject({ inputTokens: 0, outputTokens: 4 });
  });
});
