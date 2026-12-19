import { describe, it, expect } from "vitest";
import { callOccupancy, hasReportedUsage, recordTokenUsage } from "../../../../src/adapters/providers/_common/token-utils.js";
import { UsageAggregator } from "../../../../src/platform/observability/usage.js";

describe("recordTokenUsage", () => {
  const base = { sessionKey: "s1", model: "m1", inputTokens: 0, outputTokens: 0 };

  it("UR-1: input 0 with output only is still recorded", () => {
    const agg = new UsageAggregator();
    recordTokenUsage(agg, { ...base, outputTokens: 50 });
    expect(agg.list()).toMatchObject([{ sessionKey: "s1", model: "m1", totalOutputTokens: 50, sampleCount: 1 }]);
  });

  it("UR-2: input 0 with cache read only (full cache hit) is recorded", () => {
    const agg = new UsageAggregator();
    recordTokenUsage(agg, { ...base, cacheReadTokens: 1200 });
    expect(agg.list()).toMatchObject([{ totalCacheReadTokens: 1200, sampleCount: 1 }]);
  });

  it("UR-3: input 0 with cache write only is recorded", () => {
    const agg = new UsageAggregator();
    recordTokenUsage(agg, { ...base, cacheWriteTokens: 800 });
    expect(agg.list()).toMatchObject([{ totalCacheWriteTokens: 800, sampleCount: 1 }]);
  });

  it("UR-4: all four fields zero is skipped", () => {
    const agg = new UsageAggregator();
    recordTokenUsage(agg, { ...base, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(agg.list()).toEqual([]);
  });

  it("UR-6: a normal call is recorded as before", () => {
    const agg = new UsageAggregator();
    recordTokenUsage(agg, { ...base, inputTokens: 100, outputTokens: 20 });
    expect(agg.list()).toMatchObject([{ totalInputTokens: 100, totalOutputTokens: 20, sampleCount: 1 }]);
  });

  it("UR-7: two zero-input calls on the same key fold into one row", () => {
    const agg = new UsageAggregator();
    recordTokenUsage(agg, { ...base, outputTokens: 10 });
    recordTokenUsage(agg, { ...base, outputTokens: 5 });
    expect(agg.list()).toMatchObject([{ totalOutputTokens: 15, sampleCount: 2 }]);
  });
});

describe("callOccupancy", () => {
  it("AC-4a: input + cacheRead + cacheWrite", () => {
    expect(
      callOccupancy({ inputTokens: 50_000, cacheReadTokens: 5_000, cacheWriteTokens: 2_000 }),
    ).toBe(57_000);
  });

  it("AC-4b: missing cache fields degrade to 0", () => {
    expect(callOccupancy({ inputTokens: 50_000 })).toBe(50_000);
  });

  it("AC-4c: only cacheRead present", () => {
    expect(callOccupancy({ inputTokens: 30_000, cacheReadTokens: 10_000 })).toBe(40_000);
  });
});

// T-085 — "보고된 usage 가 있다" 판정은 이 함수 하나다.
describe("hasReportedUsage", () => {
  it("T1: input only", () => {
    expect(hasReportedUsage({ inputTokens: 10, outputTokens: 0 })).toBe(true);
  });

  it("T2: input 0 with output only", () => {
    expect(hasReportedUsage({ inputTokens: 0, outputTokens: 5 })).toBe(true);
  });

  it("T3: input and output 0 with cache read or write only", () => {
    expect(hasReportedUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1200 })).toBe(true);
    expect(hasReportedUsage({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 800 })).toBe(true);
  });

  it("T4: all zero or missing cache fields", () => {
    expect(hasReportedUsage({ inputTokens: 0, outputTokens: 0 })).toBe(false);
    expect(hasReportedUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(false);
  });
});
