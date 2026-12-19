import { describe, it, expect } from "vitest";
import {
  computeTtftMs,
  foldTtftSample,
  type TtftSample,
} from "../../../src/core/observability/ttft.js";

const sample = (ms: number, overrides: Partial<TtftSample> = {}): TtftSample => ({
  provider: "anthropic",
  model: "claude-sonnet-5",
  ttftMs: ms,
  granularity: "token",
  ...overrides,
});

describe("computeTtftMs", () => {
  it("경과 시간을 ms로 낸다", () => {
    expect(computeTtftMs(1000, 1350)).toBe(350);
  });

  it("동시각이면 0 (유효한 측정이다)", () => {
    expect(computeTtftMs(1000, 1000)).toBe(0);
  });

  it("시계 역행(음수 경과)은 기록하지 않는다", () => {
    expect(computeTtftMs(2000, 1000)).toBeUndefined();
  });

  it("비정상 시각(0·음수)은 기록하지 않는다", () => {
    expect(computeTtftMs(0, 1000)).toBeUndefined();
    expect(computeTtftMs(1000, 0)).toBeUndefined();
    expect(computeTtftMs(-1, 1000)).toBeUndefined();
  });

  it("NaN·Infinity는 기록하지 않는다", () => {
    expect(computeTtftMs(NaN, 1000)).toBeUndefined();
    expect(computeTtftMs(1000, Infinity)).toBeUndefined();
  });

  /** 0을 돌려주면 "매우 빠름"으로 읽혀 평균이 오염된다 — 부재는 부재로 남긴다. */
  it("신뢰 불가 입력에 0을 돌려주지 않는다", () => {
    expect(computeTtftMs(2000, 1000)).not.toBe(0);
  });
});

describe("foldTtftSample", () => {
  it("첫 표본은 min·max·average가 모두 그 값이다", () => {
    const agg = foldTtftSample(undefined, sample(300));
    expect(agg).toMatchObject({ sampleCount: 1, minMs: 300, maxMs: 300, averageMs: 300 });
  });

  it("표본을 누적하며 min·max·평균을 갱신한다", () => {
    let agg = foldTtftSample(undefined, sample(300));
    agg = foldTtftSample(agg, sample(500));
    agg = foldTtftSample(agg, sample(100));
    expect(agg).toMatchObject({ sampleCount: 3, minMs: 100, maxMs: 500, averageMs: 300 });
    expect(agg.totalMs).toBe(900);
  });

  it("평균은 반올림한다", () => {
    let agg = foldTtftSample(undefined, sample(100));
    agg = foldTtftSample(agg, sample(101));
    expect(agg.averageMs).toBe(101);
  });

  it("입력 집계를 변형하지 않는다 (순수)", () => {
    const first = foldTtftSample(undefined, sample(300));
    const snapshot = { ...first };
    foldTtftSample(first, sample(900));
    expect(first).toEqual(snapshot);
  });

  it("기존 집계의 입도를 유지한다", () => {
    const agg = foldTtftSample(undefined, sample(300, { granularity: "block", provider: "claudecode" }));
    const next = foldTtftSample(agg, sample(400, { granularity: "block", provider: "claudecode" }));
    expect(next.granularity).toBe("block");
  });

  it("0ms 표본도 정상 집계한다", () => {
    const agg = foldTtftSample(undefined, sample(0));
    expect(agg).toMatchObject({ sampleCount: 1, minMs: 0, averageMs: 0 });
  });
});
