/** T-2183 §5 DR·FD — 초안을 화면 행으로 나누기와, 넘칠 때 보일 행 고르기. */
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import { cursorRowOf, draftRows, fitDraft } from "../../../../../src/adapters/channels/cli/input/draft-rows.js";

const slices = (text: string, width: number): string[] => {
  const lines = text.split("\n");
  return draftRows(text, width).map((row) => lines[row.line]!.slice(row.start, row.end));
};
const graphemes = new Intl.Segmenter();

/** 접두 2칸 뒤에서 시작해 탭을 8칸 정지점까지 편 폭. 터미널처럼 탭은 오른쪽 끝에서 멈춘다. */
function expandedWidth(row: string, limit: number): number {
  let cells = 0;
  for (const { segment } of graphemes.segment(row)) {
    cells += segment === "\t" ? Math.min(8 - ((2 + cells) % 8), limit) : stringWidth(segment);
  }
  return cells;
}

const FAMILY = "👨‍👩‍👧";
const FLAG = "🇰🇷";
const NFD = "한".normalize("NFD");
const ACCENT = "e\u0301";
const SAMPLES = [
  "",
  "a",
  "hello world foo",
  "abcdefghijklmnopqrstuvwxy",
  "가".repeat(10),
  `${FAMILY}${FLAG}${NFD}${ACCENT}`.repeat(6),
  "\ta\tb".repeat(5),
  `안녕 ${FAMILY} hello ${NFD}글 \t${FLAG}끝  둘`.repeat(3),
  "   앞에 빈칸 ",
];

describe("draftRows — 초안을 화면 행으로 나눈다 (T-2183)", () => {
  it("DR1 빈 줄도 행 하나다", () => {
    expect(draftRows("", 20)).toEqual([{ line: 0, start: 0, end: 0 }]);
    expect(slices("a\n\nb", 20)).toEqual(["a", "", "b"]);
    expect(slices("a\n", 20)).toEqual(["a", ""]);
  });

  it("DR2 빈칸에서 접는다", () => {
    expect(slices("hello world foo", 11)).toEqual(["hello ", "world foo"]);
    expect(slices("0123456789", 11)).toHaveLength(1);
    expect(slices("01234567890", 11)).toHaveLength(2);
  });

  it("DR3 빈칸이 없으면 글자에서 접는다", () => {
    expect(slices("abcdefghijklmnopqrstuvwxy", 11).map((row) => row.length)).toEqual([10, 10, 5]);
  });

  it("DR4 두 칸 글자를 가르지 않는다", () => {
    expect(slices("가".repeat(10), 10).map((row) => row.length)).toEqual([4, 4, 2]);
  });

  it("DR5 글자 묶음 안에서 접지 않고, 원문을 정규화하지 않는다", () => {
    const line = `${FAMILY}${FLAG}${NFD}${ACCENT}`.repeat(6);
    const edges = new Set([...graphemes.segment(line)].map((s) => s.index).concat(line.length));
    for (let width = 4; width <= 20; width++) {
      for (const row of draftRows(line, width)) expect(edges.has(row.start) && edges.has(row.end), `폭 ${width}`).toBe(true);
      expect(slices(line, width).join("")).toBe(line);
    }
  });

  it("DR6 탭은 편 폭으로 센다", () => {
    const line = "\ta\tb".repeat(5);
    const rows = slices(line, 20);
    expect(rows.join("")).toBe(line);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) expect(expandedWidth(row, 19)).toBeLessThanOrEqual(19);
  });

  it("DR7 어떤 글과 폭에서도 글자가 빠지거나 겹치지 않고, 행이 폭을 넘지 않는다", () => {
    const text = SAMPLES.join("\n");
    for (let width = 4; width <= 40; width++) {
      const rows = draftRows(text, width);
      SAMPLES.forEach((line, i) => {
        const own = rows.filter((row) => row.line === i);
        expect(own[0]!.start).toBe(0);
        expect(own.at(-1)!.end).toBe(line.length);
        own.slice(1).forEach((row, k) => expect(row.start).toBe(own[k]!.end));
        if (line !== "") for (const row of own) expect(row.end).toBeGreaterThan(row.start);
        for (const row of own) {
          expect(expandedWidth(line.slice(row.start, row.end), width - 1), `폭 ${width} · 줄 ${i}`).toBeLessThanOrEqual(width - 1);
        }
      });
    }
  });

  it("DR8 커서는 늘 제 줄의 행에 있고, 접힌 자리는 다음 행이다", () => {
    const text = SAMPLES.join("\n");
    for (let width = 4; width <= 40; width++) {
      const rows = draftRows(text, width);
      SAMPLES.forEach((line, i) => {
        const last = rows.findLastIndex((row) => row.line === i);
        for (let column = 0; column <= line.length; column++) {
          const at = cursorRowOf(rows, i, column);
          const row = rows[at]!;
          expect(row.line).toBe(i);
          expect(row.start <= column && column <= row.end).toBe(true);
          if (at !== last) expect(column).toBeLessThan(row.end);
        }
        expect(cursorRowOf(rows, i, line.length)).toBe(last);
      });
    }
  });
});

describe("fitDraft — 넘칠 때 보일 행을 고른다 (T-2183)", () => {
  it("FD1 다 들어가면 다 보인다", () => {
    expect(fitDraft(7, 12, 3, 12)).toEqual({ pinned: false, start: 0, end: 12, above: 0, below: 0 });
  });

  it("FD2·FD3 첫 행과 안내를 남기고 커서를 따라간다", () => {
    expect(fitDraft(0, 40, 39, 12)).toEqual({ pinned: true, start: 30, end: 40, above: 29, below: 0 });
    expect(fitDraft(30, 40, 0, 12)).toEqual({ pinned: true, start: 1, end: 11, above: 0, below: 29 });
  });

  it.each([[2, 2], [1, 1], [0, 1], [-3, 1]])("FD4 자리가 %i 이면 창 %i행만 남는다", (room, rows) => {
    const shown = fitDraft(0, 40, 20, room);
    expect(shown.pinned).toBe(false);
    expect(shown.end - shown.start).toBe(rows);
    expect(shown.start <= 20 && 20 < shown.end).toBe(true);
  });

  it("FD5 어떤 크기에서도 커서가 보이고 자리를 넘지 않는다", () => {
    const wrong: string[] = [];
    for (let count = 1; count <= 30; count++) {
      for (let room = -1; room <= 32; room++) {
        const cap = Math.max(room, 1);
        for (let cursor = 0; cursor < count; cursor++) {
          for (let prev = -1; prev <= 31; prev++) {
            const { pinned, start, end, above, below } = fitDraft(prev, count, cursor, room);
            const drawn = end - start + (pinned ? 2 : 0);
            const ok = (pinned ? 1 : 0) + above + (end - start) + below === count &&
              ((pinned && cursor === 0) || (start <= cursor && cursor < end)) &&
              (count > cap ? drawn === cap : drawn === count) &&
              pinned === (count > cap && room >= 3);
            if (!ok) wrong.push(`${count}/${room}/${cursor}/${prev}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("FD6 같은 시작을 다시 넣으면 그대로고, 창 끝을 넘을 때만 한 행씩 민다", () => {
    const first = fitDraft(0, 40, 20, 12);
    expect(fitDraft(first.start, 40, 20, 12)).toEqual(first);
    expect(fitDraft(first.start, 40, first.start, 12)).toEqual(first);
    expect(fitDraft(first.start, 40, first.end, 12).start).toBe(first.start + 1);
    expect(fitDraft(first.start, 40, first.start - 1, 12).start).toBe(first.start - 1);
  });
});
