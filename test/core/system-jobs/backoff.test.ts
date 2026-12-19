import { describe, expect, it } from "vitest";
import { backoffMs, RETRY_DELAYS_MS } from "../../../src/core/system-jobs/backoff.js";

describe("실패 재시도 대기", () => {
  it("R3 1~5회째 실패는 30초·1분·5분·15분·1시간", () => {
    expect([1, 2, 3, 4, 5].map(backoffMs)).toEqual([30_000, 60_000, 300_000, 900_000, 3_600_000]);
  });

  it("R3 5회를 넘으면 마지막 값(1시간)에서 멈춘다", () => {
    expect(backoffMs(6)).toBe(3_600_000);
    expect(backoffMs(100)).toBe(3_600_000);
  });

  it("R3 0 이나 음수는 1회째로 본다", () => {
    expect(backoffMs(0)).toBe(30_000);
    expect(backoffMs(-3)).toBe(30_000);
  });

  it("R3 표는 늘어나기만 한다", () => {
    for (let i = 1; i < RETRY_DELAYS_MS.length; i += 1) {
      expect(RETRY_DELAYS_MS[i]!).toBeGreaterThan(RETRY_DELAYS_MS[i - 1]!);
    }
  });
});
