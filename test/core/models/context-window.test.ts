import { describe, expect, it } from "vitest";
import {
  defaultContextWindow,
  LARGE_CONTEXT_WINDOW,
  pickContextWindowFromUsage,
  STANDARD_CONTEXT_WINDOW,
} from "../../../src/core/models/context-window.js";

describe("defaultContextWindow", () => {
  it.each([
    ["cc-sonnet", LARGE_CONTEXT_WINDOW],
    ["cc-opus", LARGE_CONTEXT_WINDOW],
    ["sonnet", LARGE_CONTEXT_WINDOW],
    ["cc-haiku", LARGE_CONTEXT_WINDOW],
    ["haiku", LARGE_CONTEXT_WINDOW],
    ["claude-haiku-5-5", LARGE_CONTEXT_WINDOW],
    ["claude-haiku-5-5-20261201", LARGE_CONTEXT_WINDOW],
    ["claude-haiku-6-0", LARGE_CONTEXT_WINDOW],
    ["claude-haiku-5-0", STANDARD_CONTEXT_WINDOW],
    ["claude-haiku-4-5", STANDARD_CONTEXT_WINDOW],
    ["claude-sonnet-5-6", LARGE_CONTEXT_WINDOW],
    ["claude-opus-5-6", LARGE_CONTEXT_WINDOW],
    ["claude-sonnet-5-5", LARGE_CONTEXT_WINDOW],
    ["claude-sonnet-5", LARGE_CONTEXT_WINDOW],
    ["claude-opus-5-5", LARGE_CONTEXT_WINDOW],
    ["claude-opus-4-6", LARGE_CONTEXT_WINDOW],
    ["claude-sonnet-4-6", LARGE_CONTEXT_WINDOW],
    ["claude-opus-4-5", STANDARD_CONTEXT_WINDOW],
    ["claude-sonnet-4-5-20250929", STANDARD_CONTEXT_WINDOW],
    ["claude-haiku-4-5-20251001", STANDARD_CONTEXT_WINDOW],
    ["claude-fable-5-1", LARGE_CONTEXT_WINDOW],
    ["cc-claude-opus-5", LARGE_CONTEXT_WINDOW],
  ])("%s → %i", (model, expected) => {
    expect(defaultContextWindow(model)).toBe(expected);
  });

  it("claude 계열이 아니면 undefined — 다른 provider는 자기 값을 쓴다", () => {
    expect(defaultContextWindow("gpt-4o")).toBeUndefined();
    expect(defaultContextWindow("gemini-3.5-flash")).toBeUndefined();
  });
});

describe("pickContextWindowFromUsage", () => {
  const usage = (o: Record<string, number>) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { contextWindow: v, inputTokens: 1 }]));

  it("별칭 요청은 그 family로 풀린 항목의 값을 쓴다", () => {
    expect(pickContextWindowFromUsage(usage({ "claude-sonnet-5-5": 1_000_000 }), "cc-sonnet")).toBe(1_000_000);
  });

  it("서브에이전트 등으로 항목이 여러 개여도 요청 모델과 맞는 항목만 쓴다", () => {
    const u = usage({ "claude-haiku-4-5-20251001": 200_000, "claude-sonnet-5-5": 1_000_000 });
    expect(pickContextWindowFromUsage(u, "cc-sonnet")).toBe(1_000_000);
    expect(pickContextWindowFromUsage(u, "cc-haiku")).toBe(200_000);
  });

  it("고정 ID는 정확히 같은 키를 쓴다", () => {
    const u = usage({ "claude-sonnet-5-5": 1_000_000, "claude-sonnet-5": 900_000 });
    expect(pickContextWindowFromUsage(u, "cc-claude-sonnet-5")).toBe(900_000);
  });

  it("항목이 여럿이고 맞는 게 없으면 추측하지 않는다", () => {
    expect(pickContextWindowFromUsage(usage({ a: 1, b: 2 }), "cc-sonnet")).toBeUndefined();
  });

  it("값이 없거나 비정상이면 undefined", () => {
    expect(pickContextWindowFromUsage(undefined, "cc-sonnet")).toBeUndefined();
    expect(pickContextWindowFromUsage({ "claude-sonnet-5-5": { contextWindow: 0 } }, "cc-sonnet")).toBeUndefined();
    expect(pickContextWindowFromUsage({ "claude-sonnet-5-5": { contextWindow: "1M" } }, "cc-sonnet")).toBeUndefined();
    expect(pickContextWindowFromUsage({ "claude-sonnet-5-5": null }, "cc-sonnet")).toBeUndefined();
  });
});

describe("T-2166 부 번호 10 이상", () => {
  it.each([
    ["C1", "claude-opus-4-10", LARGE_CONTEXT_WINDOW],
    ["C1", "claude-sonnet-4-10-20261201", LARGE_CONTEXT_WINDOW],
    ["C2", "claude-haiku-5-10", LARGE_CONTEXT_WINDOW],
    ["C2", "claude-haiku-4-10", STANDARD_CONTEXT_WINDOW],
  ])("%s %s → %i", (_case, model, expected) => {
    expect(defaultContextWindow(model)).toBe(expected);
  });
});
