import { describe, expect, it } from "vitest";
import { UsageAggregator } from "../../../src/platform/observability/usage.js";

function makeSample(overrides?: Partial<{
  sessionKey: string; model: string; inputTokens: number; outputTokens: number;
}>) {
  return {
    sessionKey: "p1",
    model: "claude-3-5-sonnet",
    inputTokens: 100,
    outputTokens: 50,
    recordedAt: Date.now(),
    ...overrides,
  };
}

describe("UsageAggregator — record", () => {
  it("초기에 비어있음", () => {
    const agg = new UsageAggregator();
    expect(agg.list()).toHaveLength(0);
    expect(agg.totalTokens()).toEqual({ input: 0, output: 0 });
  });

  it("동일 profile+model에 토큰 누적", () => {
    const agg = new UsageAggregator();
    agg.record(makeSample({ inputTokens: 100, outputTokens: 50 }));
    agg.record(makeSample({ inputTokens: 200, outputTokens: 100 }));
    const list = agg.list();
    expect(list).toHaveLength(1);
    expect(list[0]!.totalInputTokens).toBe(300);
    expect(list[0]!.totalOutputTokens).toBe(150);
    expect(list[0]!.sampleCount).toBe(2);
  });

  it("다른 모델에 별도 집계 추적", () => {
    const agg = new UsageAggregator();
    agg.record(makeSample({ model: "model-a" }));
    agg.record(makeSample({ model: "model-b" }));
    expect(agg.list()).toHaveLength(2);
  });

  it("캐시 토큰 추적", () => {
    const agg = new UsageAggregator();
    agg.record({ ...makeSample(), cacheReadTokens: 40, cacheWriteTokens: 20 });
    const entry = agg.list()[0]!;
    expect(entry.totalCacheReadTokens).toBe(40);
    expect(entry.totalCacheWriteTokens).toBe(20);
  });
});

describe("UsageAggregator — 전체 토큰", () => {
  it("모든 프로파일·모델에 걸쳐 합산", () => {
    const agg = new UsageAggregator();
    agg.record(makeSample({ sessionKey: "p1", model: "m1", inputTokens: 100, outputTokens: 50 }));
    agg.record(makeSample({ sessionKey: "p2", model: "m2", inputTokens: 200, outputTokens: 80 }));
    expect(agg.totalTokens()).toEqual({ input: 300, output: 130 });
  });
});

describe("UsageAggregator — 집계 키 (D19, T-576)", () => {
  it("같은 sessionKey·모델의 샘플은 한 행으로 합쳐지고, 행은 sessionKey 를 갖는다(profileId 없음)", () => {
    const agg = new UsageAggregator();
    agg.record(makeSample({ sessionKey: "s1", model: "m1", inputTokens: 1, outputTokens: 2 }));
    agg.record(makeSample({ sessionKey: "s1", model: "m1", inputTokens: 3, outputTokens: 4 }));
    const rows = agg.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionKey: "s1", totalInputTokens: 4, totalOutputTokens: 6, sampleCount: 2 });
    expect(rows[0]).not.toHaveProperty("profileId");
  });
});

describe("UsageAggregator — 초기화", () => {
  it("모든 집계 초기화", () => {
    const agg = new UsageAggregator();
    agg.record(makeSample());
    agg.reset();
    expect(agg.list()).toHaveLength(0);
    expect(agg.totalTokens()).toEqual({ input: 0, output: 0 });
  });
});
