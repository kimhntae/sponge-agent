import { describe, it, expect } from "vitest";
import { splitForTelegram, splitSegmentsForTelegram, TELEGRAM_MAX_MESSAGE_LENGTH } from "../../../../src/adapters/channels/telegram/split.js";
import type { TextSegment } from "../../../../src/contracts/channels/text-format.js";

describe("splitForTelegram (ISSUE-R3)", () => {
  it("빈 문자열 → 빈 배열", () => {
    expect(splitForTelegram("")).toEqual([]);
  });

  it("상한 이하 → 그대로 한 조각", () => {
    expect(splitForTelegram("hello")).toEqual(["hello"]);
  });

  it("모든 조각이 상한 이하", () => {
    const text = Array.from({ length: 500 }, (_, i) => `line ${i} ${"x".repeat(30)}`).join("\n");
    const parts = splitForTelegram(text);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
  });

  it("분할 후 개행으로 재결합하면 원문과 동일 (개행 경계 분할)", () => {
    const text = Array.from({ length: 300 }, (_, i) => `row-${i}-${"y".repeat(20)}`).join("\n");
    const parts = splitForTelegram(text);
    expect(parts.join("\n")).toBe(text);
  });

  it("개행 없는 초장문 줄은 상한으로 하드 컷", () => {
    const text = "z".repeat(TELEGRAM_MAX_MESSAGE_LENGTH * 2 + 100);
    const parts = splitForTelegram(text);
    expect(parts).toHaveLength(3);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(parts.join("")).toBe(text);
  });

  it("커스텀 maxLength 존중", () => {
    const parts = splitForTelegram("aaa\nbbb\nccc", 5);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(5);
  });
});

describe("splitSegmentsForTelegram (T-2014)", () => {
  const plain = (text: string): TextSegment => ({ text, format: "plain" });
  const markdown = (text: string): TextSegment => ({ text, format: "markdown" });
  const joined = (segments: readonly TextSegment[]) => segments.map((segment) => segment.text).join("");
  const cases: Record<string, TextSegment[]> = {
    "짧은 조각 여러 개": [plain("머리"), plain("\n\n[a] "), markdown("**b**"), plain("\n끝")],
    "4,096자 경계에서 조각이 바뀜": [plain("a".repeat(4096)), plain("\n\n"), markdown("b")],
    "한 조각이 여러 메시지에 걸침": [plain("[a] "), markdown(Array.from({ length: 900 }, (_, i) => `- 줄 ${i}`).join("\n")), plain("\n\n[b] "), markdown("끝")],
    "줄바꿈 없는 긴 줄": [markdown("가".repeat(9000)), plain("\n\n\n[b] 끝")],
  };

  it.each(Object.entries(cases))("T-2014 D10 D11 %s — 경계는 splitForTelegram 과 같고, 나간 것과 나머지를 이으면 원문이다", (_name, segments) => {
    const parts = splitSegmentsForTelegram(segments);
    expect(parts.map((part) => joined(part.pieces))).toEqual(splitForTelegram(joined(segments)));
    let sent = "";
    for (const { pieces, rest } of parts) {
      sent += joined(pieces);
      expect((sent + joined(rest)).replace(/\n/g, "")).toBe(joined(segments).replace(/\n/g, ""));
      // `rest` is the tail of the input: the same segments, the first of them possibly cut at the front.
      const tail = rest.length === 0 ? [] : segments.slice(-rest.length);
      expect(rest.map((segment) => segment.format)).toEqual(tail.map((segment) => segment.format));
      rest.forEach((segment, i) => expect(tail[i]!.text.endsWith(segment.text)).toBe(true));
      expect(rest.slice(1)).toEqual(tail.slice(1));
    }
    expect(parts.at(-1)!.rest).toEqual([]);
  });

  it("T-2014 D11 빈 입력은 메시지가 없다", () => {
    expect(splitSegmentsForTelegram([])).toEqual([]);
  });
});
