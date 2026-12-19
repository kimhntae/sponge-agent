import { describe, expect, it } from "vitest";
import * as usageReport from "../../../src/core/observability/usage-report.js";
import { summarizeUsage, type UsageRow } from "../../../src/core/observability/usage-report.js";

const row = (model: string, i: number, o: number, cr = 0, cw = 0): UsageRow => ({
  model, totalInputTokens: i, totalOutputTokens: o, totalCacheReadTokens: cr, totalCacheWriteTokens: cw,
});

describe("summarizeUsage", () => {
  it("기록이 없으면 모델도 합계도 비어 있다", () => {
    expect(summarizeUsage([])).toEqual({ models: [], total: 0 });
  });

  it("summarizeUsage merges rows by model — 같은 모델의 여러 집계 행을 첫 등장 순서로 합친다", () => {
    const { models } = summarizeUsage([row("cc-sonnet", 100, 50), row("cc-opus", 10, 5), row("cc-sonnet", 20, 10)]);
    expect(models.map((m) => m.model)).toEqual(["cc-sonnet", "cc-opus"]);
    expect(models[0]).toMatchObject({ totalInputTokens: 120, totalOutputTokens: 60, total: 180 });
    expect(models[1]!.total).toBe(15);
  });

  it("summarizeUsage totals equal the sum of rows — 입력·출력·캐시를 모두 더한다", () => {
    const summary = summarizeUsage([row("cc-sonnet", 70_000, 5_120, 12_000, 1_000), row("cc-opus", 1, 2, 3, 4)]);
    expect(summary.models[0]!.total).toBe(88_120);
    expect(summary.total).toBe(summary.models.reduce((acc, m) => acc + m.total, 0));
    expect(summary.total).toBe(88_130);
  });

  it("the table is no longer formatted here — 표 모양은 화면 렌더러 한 곳에만 있다", () => {
    expect(Object.keys(usageReport)).toEqual(["summarizeUsage"]);
  });
});
