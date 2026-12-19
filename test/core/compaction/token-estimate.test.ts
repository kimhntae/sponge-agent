import { describe, expect, it } from "vitest";
import { estimateTokens, estimateTokensForContent } from "../../../src/core/compaction/token-estimate.js";

// T-1932: coefficients sit above the fit measured on real claudecode calls (0.35 per ASCII char,
// 1.76 per other unit) by at least the per-call spread (max / median = 1.76 / 1.59 ≈ 1.11).
const FIT_ASCII = 0.35;
const FIT_OTHER = 1.76;
const SPREAD = 1.11;

describe("토큰 추정", () => {
  it("빈 문자열 → 0 반환", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("ASCII 2.5자당 1토큰 — 경계에서 올림", () => {
    expect(estimateTokens("a")).toBe(1);
    expect(estimateTokens("ab")).toBe(1);
    expect(estimateTokens("abc")).toBe(2);
    expect(estimateTokens("abcd")).toBe(2);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("a".repeat(6))).toBe(3);
    expect(estimateTokens("a".repeat(100))).toBe(40);
  });

  it("ASCII 올림은 1~5000자 모두 정수 산식 ceil(2n/5) 와 같다 — 부동소수점 오차 없음", () => {
    for (let n = 1; n <= 5000; n++) {
      expect(estimateTokens("a".repeat(n))).toBe(Math.ceil((2 * n) / 5));
    }
  });

  it("한글은 글자당 2토큰", () => {
    expect(estimateTokens("안녕하세요")).toBe(10);
    expect(estimateTokens("가".repeat(100))).toBe(200);
  });

  it("ASCII 와 한글 혼합 — ceil(ascii/2.5) + 2 × 비-ASCII 수", () => {
    expect(estimateTokens("hello 안녕")).toBe(7); // ceil(6/2.5) + 4
    expect(estimateTokens("abcd안")).toBe(4); // ceil(4/2.5) + 2
  });

  it("이모지(서로게이트 쌍)는 4토큰", () => {
    expect("😀".length).toBe(2);
    expect(estimateTokens("😀")).toBe(4);
  });

  it("같은 길이면 한글이 ASCII 보다 크다 — 과대추정 쪽", () => {
    expect(estimateTokens("가".repeat(40))).toBeGreaterThan(estimateTokens("a".repeat(40)));
  });

  it("T-1932 실측 맞춤값보다 흩어짐(×1.11) 이상 높다 — ASCII·한글·혼합", () => {
    const cases = [
      { text: "a".repeat(100_000), ascii: 100_000, other: 0, expected: 40_000 },
      { text: "가".repeat(100_000), ascii: 0, other: 100_000, expected: 200_000 },
      { text: "a".repeat(60_000) + "가".repeat(20_000), ascii: 60_000, other: 20_000, expected: 64_000 },
    ];
    for (const c of cases) {
      const estimate = estimateTokens(c.text);
      expect(estimate).toBe(c.expected);
      expect(estimate).toBeGreaterThanOrEqual(SPREAD * (FIT_ASCII * c.ascii + FIT_OTHER * c.other));
      // And above the old rule (4 ASCII chars / 1 other unit per token) that measured ~63% of real use.
      expect(estimate).toBeGreaterThan(Math.ceil(c.ascii / 4) + c.other);
    }
  });
});

describe("콘텐츠 토큰 추정", () => {
  it("일반 문자열 처리", () => {
    expect(estimateTokensForContent("abcd")).toBe(2);
  });

  it("텍스트 블록 합산 — 블록마다 올림", () => {
    const blocks = [
      { type: "text" as const, text: "abcd" },
      { type: "text" as const, text: "efgh" },
    ];
    expect(estimateTokensForContent(blocks)).toBe(4);
  });

  it("문자열 내용의 tool_result 처리", () => {
    const blocks = [
      {
        type: "tool_result" as const,
        tool_use_id: "x",
        content: "a".repeat(8),
      },
    ];
    expect(estimateTokensForContent(blocks)).toBe(4);
  });

  it("배열 내용의 tool_result 처리", () => {
    const blocks = [
      {
        type: "tool_result" as const,
        tool_use_id: "x",
        content: [{ type: "text" as const, text: "a".repeat(8) }],
      },
    ];
    expect(estimateTokensForContent(blocks)).toBe(4);
  });

  it("tool_result 안의 한글도 글자당 2토큰 — 문자열·배열 내용 모두", () => {
    const asString = [{ type: "tool_result" as const, tool_use_id: "x", content: "가나다" }];
    const asBlocks = [{ type: "tool_result" as const, tool_use_id: "x", content: [{ type: "text" as const, text: "가나다" }] }];
    expect(estimateTokensForContent(asString)).toBe(6);
    expect(estimateTokensForContent(asBlocks)).toBe(6);
  });

  it("알 수 없는 블록 타입 무시", () => {
    const blocks = [{ type: "image" as unknown as "text", text: "ignored" }];
    expect(estimateTokensForContent(blocks)).toBe(0);
  });
});
