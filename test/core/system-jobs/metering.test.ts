import { describe, expect, it } from "vitest";
import { addUsage, EMPTY_USAGE } from "../../../src/core/system-jobs/metering.js";

describe("시스템 작업 사용량 합산", () => {
  it("D21 호출 수와 토큰을 더하고 모델을 기록한다", () => {
    const first = addUsage(EMPTY_USAGE, {
      inputTokens: 100,
      outputTokens: 10,
      model: "m1",
      cacheReadTokens: 4,
      cacheWriteTokens: 2,
    });
    const second = addUsage(first, { inputTokens: 50, outputTokens: 5, model: "m2" });
    expect(second).toEqual({
      llmCalls: 2,
      tokens: { input: 150, output: 15, cacheRead: 4, cacheWrite: 2 },
      model: "m2",
    });
  });

  it("D22 usage 가 없는 응답은 호출 수만 늘리고 모델·토큰은 그대로", () => {
    const base = addUsage(EMPTY_USAGE, { inputTokens: 7, outputTokens: 3, model: "m1" });
    const next = addUsage(base, undefined);
    expect(next.llmCalls).toBe(2);
    expect(next.tokens).toEqual(base.tokens);
    expect(next.model).toBe("m1");
  });

  it("D22 처음부터 usage 가 없으면 토큰 0, 모델 없음", () => {
    expect(addUsage(EMPTY_USAGE, undefined)).toEqual({
      llmCalls: 1,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      model: undefined,
    });
  });

  it("순수 함수 — 입력 합계와 EMPTY_USAGE 를 바꾸지 않는다", () => {
    const total = { llmCalls: 1, tokens: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }, model: "a" };
    const snapshot = structuredClone(total);
    const usage = { inputTokens: 9, outputTokens: 9, model: "b" };
    const usageSnapshot = structuredClone(usage);
    addUsage(total, usage);
    addUsage(total, undefined);
    addUsage(EMPTY_USAGE, usage);
    expect(total).toEqual(snapshot);
    expect(usage).toEqual(usageSnapshot);
    expect(EMPTY_USAGE).toEqual({ llmCalls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, model: undefined });
  });
});
