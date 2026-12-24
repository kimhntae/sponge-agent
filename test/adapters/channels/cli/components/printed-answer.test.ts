/** T-2187 §5 P — 이미 찍은 답의 행과 끝난 답이 빈틈·겹침 없이 이어지는지, 끼어든 줄이 있을 때 다시 그리지 않는지의 판정. */
import { describe, expect, it, vi } from "vitest";
import { finalMarkdownPrefix } from "../../../../../src/core/text/markdown.js";
import { assistantTextRows } from "../../../../../src/adapters/channels/cli/components/MarkdownText.js";
import {
  finalAnswerReader,
  nextAnswerRows,
  placeAnswers,
  printAnswerRows,
  type AnswerRowsItem,
  type PrintedAnswer,
} from "../../../../../src/adapters/channels/cli/components/printed-answer.js";

type Item = { id: string; type: string; text?: string };
const item = (id: string, type: string, text?: string): Item => ({ id, type, ...(text === undefined ? {} : { text }) });
const live = (text: string, terminalRows = 23) => ({ text, terminalRows });
const spans = (items: readonly (Item | AnswerRowsItem)[]): string[] =>
  items.map((i) => ("from" in i ? `${i.from}-${i.to ?? "끝"}` : i.id));

describe("nextAnswerRows", () => {
  it("P1 넘친 만큼, 확정된 데까지만 찍는다", () => {
    expect(nextAnswerRows({ overflowRows: 5, finalRows: 10, printedRows: 0 })).toEqual({ from: 0, to: 5 });
    expect(nextAnswerRows({ overflowRows: 9, finalRows: 10, printedRows: 5 })).toEqual({ from: 5, to: 10 });
    expect(nextAnswerRows({ overflowRows: 9, finalRows: 10, printedRows: 10 })).toBeNull();
    expect(nextAnswerRows({ overflowRows: 0, finalRows: 10, printedRows: 5 })).toBeNull();
  });
  it("P1 확정된 데가 찍은 데보다 짧아져도 되돌리지 않는다", () => {
    expect(nextAnswerRows({ overflowRows: 9, finalRows: 3, printedRows: 5 })).toBeNull();
  });
});

describe("placeAnswers", () => {
  const user = item("u", "user", "질문");
  const first = printAnswerRows([], { at: 1, text: "가", from: 0, to: 3, terminalRows: 23 });
  const second = printAnswerRows(first, { at: 1, text: "가\n나", from: 3, to: 7, terminalRows: 23 });

  it("P1 찍은 것이 없으면 목록 그대로다", () => {
    expect(placeAnswers([user], [], live("가"), [])).toEqual({ items: [user], liveRows: 0, continues: true });
  });

  it("P1 조각들과 나머지가 빈틈 없이 이어지고 목록은 늘기만 한다", () => {
    const one = placeAnswers([user], first, live("가\n나"), []);
    const two = placeAnswers([user], second, live("가\n나\n다"), one.items);
    const done = placeAnswers([user, item("a", "assistant", "가\n나\n다")], second, live(""), two.items);
    expect([one, two, done].map((p) => [spans(p.items), p.liveRows, p.continues])).toEqual([
      [["u", "0-3"], 3, true],
      [["u", "0-3", "3-7"], 7, true],
      [["u", "0-3", "3-7", "7-끝"], 0, true],
    ]);
    expect(two.items.slice(0, one.items.length)).toEqual(one.items);
    expect(done.items.slice(0, two.items.length)).toEqual(two.items);
    expect(done.items.at(-1)).toMatchObject({ id: "a", text: "가\n나\n다" });
  });

  it("P1 끝난 답 뒤의 다음 답은 자기 자리에서 0행부터다", () => {
    const items = [user, item("a", "assistant", "가\n나\n다"), item("t", "tool")];
    const next = printAnswerRows(second, { at: 3, text: "가", from: 0, to: 2, terminalRows: 23 });
    // Starts with the first answer's text, and is still another answer.
    expect(placeAnswers(items, second, live("가\n나\n라"), []).liveRows).toBe(0);
    const placed = placeAnswers(items, next, live("가\n나\n라"), []);
    expect(spans(placed.items)).toEqual(["u", "0-3", "3-7", "7-끝", "t", "0-2"]);
    expect(placed).toMatchObject({ liveRows: 2, continues: true });
  });

  const printed = placeAnswers([user], second, live("가\n나\n다"), []).items;
  const broken: [string, Item[], string, number, readonly PrintedAnswer[]][] = [
    ["답 앞에 줄이 끼어들면", [user, item("w", "system", "경고")], "가\n나\n다", 23, second],
    ["터미널 높이가 바뀌면", [user], "가\n나\n다", 30, second],
  ];
  it.each(broken)("P2 %s 다시 그려야 하지만, 찍은 행은 계속 빼고 목록은 그대로 둔다", (_name, items, text, rows, answers) => {
    expect(placeAnswers(items, answers, live(text, rows), printed)).toEqual({ items: printed, liveRows: 7, continues: false });
  });

  it("P2 끼어든 줄과 답의 끝이 함께 와도 목록은 그대로다", () => {
    const items = [user, item("w", "system", "경고"), item("a", "assistant", "가\n나\n다")];
    expect(placeAnswers(items, second, live(""), printed)).toEqual({ items: printed, liveRows: 0, continues: false });
  });

  it("P2 답이 버려지거나 처음부터 다시 오면 이어지지 않는다", () => {
    expect(placeAnswers([user], second, live(""), printed)).toMatchObject({ continues: false, liveRows: 0 });
    expect(placeAnswers([user], second, live("다른 답"), printed)).toMatchObject({ continues: false, liveRows: 0 });
    expect(placeAnswers([], second, live("가\n나"), printed)).toMatchObject({ continues: false });
  });
});

describe("finalAnswerReader — 확정된 앞부분을 다시 계산하지 않는다 (T-2218)", () => {
  function counted(prefixOf: (markdown: string) => string) {
    const prefix = vi.fn(prefixOf);
    const rows = vi.fn((text: string, columns: number) => text.length * 100 + columns);
    return { read: finalAnswerReader({ prefixOf: prefix, rowsOf: rows }), calls: () => [prefix.mock.calls.length, rows.mock.calls.length] };
  }

  it("C1 다시 읽거나 줄바꿈 없는 조각이 붙어도 한 번만 계산한다", () => {
    const { read, calls } = counted((markdown) => markdown.trimEnd());
    for (const markdown of ["가\n", "가\n", "가\n나", "가\n나다"]) expect(read(markdown, 80)).toEqual({ text: "가", rows: 180 });
    expect(calls()).toEqual([1, 1]);
  });

  it("C2 줄이 끝나면 앞부분을 다시 읽고, 행 수는 앞부분이 달라졌을 때만 다시 센다", () => {
    const grown = counted((markdown) => markdown.trimEnd());
    grown.read("가\n", 80);
    expect(grown.read("가\n나\n", 80)).toEqual({ text: "가\n나", rows: 380 });
    expect(grown.calls()).toEqual([2, 2]);

    const held = counted(() => "가");
    held.read("가\n", 80);
    expect(held.read("가\n| 표 |\n", 80)).toEqual({ text: "가", rows: 180 });
    expect(held.calls()).toEqual([2, 1]);
  });

  it("C3 폭이 바뀌면 행 수만 한 번 다시 센다", () => {
    const { read, calls } = counted((markdown) => markdown.trimEnd());
    read("가\n", 80);
    expect(read("가\n", 40)).toEqual({ text: "가", rows: 140 });
    expect(read("가\n", 40)).toEqual({ text: "가", rows: 140 });
    expect(calls()).toEqual([1, 2]);
  });

  it("C4 한 글자씩 자라든 다른 답으로 바뀌든 직접 계산한 값과 같다", () => {
    const answer = ["# 제목", "", "문단 ".repeat(30), "- 목록", "| a | b |", "|---|---|", "| 1 | 2 |", "", "```ts", "const a = 1;", "", "```", "끝"].join("\n");
    const others = [answer.replaceAll("문단", "단락"), "짧은\n답", answer.replace("# 제목", "# 다른"), ""];
    const read = finalAnswerReader({ prefixOf: finalMarkdownPrefix, rowsOf: assistantTextRows });
    for (const markdown of [...Array.from({ length: answer.length }, (_, i) => answer.slice(0, i + 1)), ...others]) {
      const text = finalMarkdownPrefix(markdown);
      expect(read(markdown, 40)).toEqual({ text, rows: text === "" ? 0 : assistantTextRows(text, 40) });
    }
  });
});
