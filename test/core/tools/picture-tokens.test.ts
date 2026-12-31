/** 그림이 든 도구 결과의 토큰 셈과 한도 (T-1979 의 W7·W8, T-2422, run 20261229_pdf-read-token-cap §5 PT). */
import { describe, expect, it } from "vitest";
import { fitsBudget, PICTURE_TOKEN_BUDGET, pictureTokens, resultTextTokens } from "../../../src/core/tools/picture-tokens.js";

describe("그림 토큰", () => {
  it("PT1 28px 칸 수에 안내 글 몫을 더한다", () => {
    expect(pictureTokens(1280, 1280)).toBe(2176);
    expect(pictureTokens(1280, 800)).toBe(1394);
    expect(pictureTokens(1, 1)).toBe(61);
    expect(pictureTokens(1000, 1414)).toBe(1896);
    expect(pictureTokens(1000, 2000)).toBe(2652);
  });

  it("PT2 합이 24,000 까지만 들어간다", () => {
    expect(PICTURE_TOKEN_BUDGET).toBe(24_000);
    expect(fitsBudget(22_000, 2_000)).toBe(true);
    expect(fitsBudget(22_000, 2_001)).toBe(false);
  });

  it("PT3 글은 4자에 1토큰, 올림한다", () => {
    expect([0, 1, 4, 5, 5_000].map(resultTextTokens)).toEqual([0, 1, 1, 2, 1_250]);
  });
});
