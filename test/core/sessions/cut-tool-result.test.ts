/**
 * 긴 도구 결과를 자르는 모양 — 이번 턴의 결과(T-1956)와 지난 턴의 기록 줄(T-1970)이 같이 쓴다.
 * 앞 60% · 가운데 표시 · 뒤 40%. 상한 1,500 은 900·600, 상한 8,000 은 4,800·3,200 이다.
 */
import { describe, expect, it } from "vitest";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { cutToolResult } from "../../../src/core/sessions/cut-tool-result.js";
import { fillTemplate } from "../../../src/core/text/template.js";
import { bareToolName, renderToolNames } from "../../../src/core/tools/tool-name-placeholder.js";

const REF = "2a0a6e23#1";
const reader = { ref: REF, naming: bareToolName };
const copy = MODEL_COPY.messages.toolHistory;
const gap = (omitted: number, total: number, offset: number): string =>
  renderToolNames(fillTemplate(copy.gap, { omitted, total, ref: REF, offset }), bareToolName);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** 자리마다 다른 글 — 어느 구간이 남았는지 글자로 드러난다. */
const numbered = (length: number): string =>
  Array.from({ length: Math.ceil(length / 7) }, (_, i) => String(i).padStart(6, "0") + " ").join("").slice(0, length);

/** 잘린 글을 앞·표시의 숫자·뒤로 나눈다. */
function parts(cut: string): { head: string; omitted: number; total: number; offset: number; tail: string } {
  const match = /\n… \[(\d+) of (\d+) chars omitted here — [^\]]*offset (\d+)\] …\n/.exec(cut)!;
  return {
    head: cut.slice(0, match.index),
    omitted: Number(match[1]),
    total: Number(match[2]),
    offset: Number(match[3]),
    tail: cut.slice(match.index + match[0].length),
  };
}

describe("cutToolResult", () => {
  it.each([0, 1499, 1500])("C1 상한 이하(%i자)는 그대로다", (length) => {
    const text = numbered(length);
    expect(cutToolResult(text, 1500, reader)).toBe(text);
    expect(cutToolResult(text, 1500, undefined)).toBe(text);
  });

  it("C2 한 글자만 넘어도 앞 900 · 표시 · 뒤 600", () => {
    const text = numbered(1501);
    expect(cutToolResult(text, 1500, reader)).toBe(`${text.slice(0, 900)}\n${gap(1, 1501, 900)}\n${text.slice(-600)}`);
  });

  it.each([
    { length: 5000, limit: 1500, head: 900, tail: 600 },
    { length: 20_000, limit: 8000, head: 4800, tail: 3200 },
  ])("C3 상한 $limit 은 앞 $head · 뒤 $tail — 상한만 다르고 모양은 같다", ({ length, limit, head, tail }) => {
    const text = numbered(length);
    expect(cutToolResult(text, limit, reader)).toBe(
      `${text.slice(0, head)}\n${gap(length - limit, length, head)}\n${text.slice(-tail)}`,
    );
  });

  const emojiOnEdges = "a".repeat(899) + "😀" + "b".repeat(2000) + "😀" + "c".repeat(599);
  it("C4 경계에 걸린 이모지를 쪼개지 않고, 남긴 글은 상한을 넘지 않는다", () => {
    const { head, tail } = parts(cutToolResult(emojiOnEdges, 1500, reader));
    expect(LONE_SURROGATE.test(head + "|" + tail)).toBe(false);
    expect(head.length + tail.length).toBeLessThanOrEqual(1500);
    expect(head.length + tail.length).toBeGreaterThanOrEqual(1498);
  });

  it.each([
    { name: "경계의 이모지", text: emojiOnEdges },
    { name: "줄바꿈이 많은 글", text: "줄 😀\n\n".repeat(900) },
  ])("C5 앞 + offset 부터의 빠진 구간 + 뒤 = 원문 ($name)", ({ text }) => {
    const { head, omitted, total, offset, tail } = parts(cutToolResult(text, 1500, reader));
    expect(total).toBe(text.length);
    expect(offset).toBe(head.length);
    expect(head + text.slice(offset, offset + omitted) + tail).toBe(text);
  });

  it("C6 참조가 없으면 빠진 수와 전체 길이만 적는다", () => {
    const text = numbered(2000);
    const cut = cutToolResult(text, 1500, undefined);
    expect(cut).toBe(`${text.slice(0, 900)}\n${fillTemplate(copy.gapNoRef, { omitted: 500, total: 2000 })}\n${text.slice(-600)}`);
    expect(cut).toContain("500 of 2000");
    expect(cut).not.toMatch(/tool_output|ref|offset|\{\{/);
  });
});
