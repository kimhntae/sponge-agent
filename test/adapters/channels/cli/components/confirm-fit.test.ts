/**
 * 승인 창 본문을 터미널 높이에 맞춰 자르는 계산 — T-1158 run 20261108_t1158-confirm-dialog-fits §5 F-W·F-B.
 * 행 수와 자르기의 기준은 `screenRows` 가 아니라 Ink 의 실제 접기(`renderToString`)다.
 * 화면 줄 단위 자르기는 T-1774 (run 20261207_t1774-check-picker-visible-prefix §5 F-W6~W8·F-B4·F-B7~B11).
 */
import React from "react";
import { Box, Text, renderToString } from "ink";
import { describe, expect, it } from "vitest";
import { fitBodyBlocks, screenRows, wrappedRows, type BodyBlock } from "../../../../../src/adapters/channels/cli/components/confirm-fit.js";

function inkRows(line: string, width: number): number {
  const out = renderToString(
    React.createElement(Box, { width }, React.createElement(Text, { wrap: "wrap" }, line)),
    { columns: width },
  );
  return out.split("\n").length;
}

/** `text` 가 차지하는 Ink 행 수. 뒤에 표식 줄을 두어 끝의 빈 행이 빠지지 않게 한다. */
function drawnRows(text: string, width: number): number {
  const out = renderToString(
    React.createElement(
      Box,
      { width, flexDirection: "column" },
      React.createElement(Text, { wrap: "wrap" }, text),
      React.createElement(Text, null, "END"),
    ),
    { columns: width },
  );
  return out.split("\n").findIndex((row) => row.startsWith("END"));
}

const RED = "\u001b[31m+ red line\u001b[0m with some words that wrap around the edge of a narrow column";
const WRAPPING = [
  RED,
  `start ${"x".repeat(95)} end`,
  "🍣🍣🍣 이모지와 한글이 섞인 diff 줄 — 스킬 파일에서 바뀐 부분입니다 🍣🍣🍣",
  "+ const value = computeSomething(alpha, beta, gamma) // a long diff line from a skill script",
  "- " + "word ".repeat(40),
];

describe("wrappedRows — Ink 접기와 같다", () => {
  it("F-W1 빈 줄은 1행", () => {
    expect(wrappedRows("", 40)).toBe(1);
  });

  it("F-W2 ASCII 한 단어 39·40·41자 (폭 40)", () => {
    expect(wrappedRows("a".repeat(39), 40)).toBe(1);
    expect(wrappedRows("a".repeat(40), 40)).toBe(1);
    expect(wrappedRows("a".repeat(41), 40)).toBe(2);
  });

  it("F-W3 한글(폭 2) 20자·21자 (폭 40)", () => {
    expect(wrappedRows("가".repeat(20), 40)).toBe(1);
    expect(wrappedRows("가".repeat(21), 40)).toBe(2);
  });

  it("F-W4 단어 접기로 ceil(폭/너비) 보다 한 행 더 생기는 문장", () => {
    const line = `${"a".repeat(30)} ${"b".repeat(15)} ${"c".repeat(30)}`; // 폭 77, 단어마다 다음 행으로
    expect(Math.ceil(77 / 40)).toBe(2);
    expect(inkRows(line, 40)).toBe(3);
    expect(wrappedRows(line, 40)).toBeGreaterThanOrEqual(3);
    expect(wrappedRows(line, 40)).toBeGreaterThanOrEqual(inkRows(line, 40));
  });

  it("F-W5 색 코드·폭보다 긴 단어·이모지·여러 단어 줄도 Ink 행 수 이상", () => {
    for (const width of [20, 37, 60, 126]) {
      for (const line of WRAPPING) {
        expect(wrappedRows(line, width), `${width}: ${line}`).toBeGreaterThanOrEqual(inkRows(line, width));
      }
    }
  });
});

describe("screenRows — 화면 줄 (T-1774)", () => {
  it("F-W6 탭 없는 줄은 Ink 행 수와 같다", () => {
    const lines = [...WRAPPING, "a\n\nb\n\nc", "    앞 공백이 있는 줄    그리고 더", "한글로만 된 아주 긴 줄입니다 ".repeat(12)];
    for (const width of [8, 20, 37, 60, 126]) {
      for (const line of lines) expect(wrappedRows(line, width), `${width}: ${line}`).toBe(drawnRows(line, width));
    }
  });

  it("F-W7 탭 줄은 적게 세지 않는다", () => {
    expect(wrappedRows("a\tb", 4)).toBe(3);
    expect(wrappedRows("a\tb", 4)).toBeGreaterThanOrEqual(drawnRows("a\tb", 4));
    const mixed = `\tone\t\ttwo ${"x".repeat(55)}\tthree`;
    for (const width of [10, 40]) expect(wrappedRows(mixed, width)).toBeGreaterThanOrEqual(drawnRows(mixed, width));
  });

  it("F-W8 screenRows 는 화면 줄을 돌려준다", () => {
    expect(screenRows("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(screenRows("", 10)).toEqual([""]);
    expect(screenRows("a\n\nb", 10)).toEqual(["a", "", "b"]);
    expect(screenRows("가나다라마", 5)).toEqual(["가나", "다라", "마"]);
    expect(screenRows("a\tb", 20)).toEqual(["a       b"]);
  });
});

describe("fitBodyBlocks — 고정 줄은 남고 숨긴 수는 화면 줄 단위", () => {
  const body = ["files", ...Array.from({ length: 10 }, (_, i) => `line ${i}`)];

  it("F-B1 예산이 넉넉하면 전부 보이고 숨김 0", () => {
    const fitted = fitBodyBlocks([{ lines: body, pinned: 1 }], 20, 80);
    expect(fitted.blocks).toEqual([body]);
    expect(fitted.hidden).toBe(0);
  });

  it("F-B2 예산 5 — 고정 1 + 본문 3 + '더' 자리 1", () => {
    const fitted = fitBodyBlocks([{ lines: body, pinned: 1 }], 5, 80);
    expect(fitted.blocks).toEqual([body.slice(0, 4)]);
    expect(fitted.hidden).toBe(7);
  });

  it("F-B3 예산이 고정 줄보다 작아도 고정 줄은 그대로", () => {
    for (const budget of [0, -3]) {
      const fitted = fitBodyBlocks([{ lines: body, pinned: 1 }], budget, 80);
      expect(fitted.blocks).toEqual([["files"]]);
      expect(fitted.hidden).toBe(10);
    }
  });

  it("F-B4 예산이 접힌 줄 중간에서 끝나면 들어가는 앞 행까지 보인다", () => {
    const long = "x".repeat(25); // 폭 10 에서 3행
    const lines = ["head", "short", long, "tail"];
    const row = "x".repeat(10);
    const expected = [
      { budget: 3, shown: ["head", "short"], hidden: 4 },
      { budget: 4, shown: ["head", "short", row], hidden: 3 },
      { budget: 5, shown: ["head", "short", `${row}\n${row}`], hidden: 2 },
      { budget: 6, shown: lines, hidden: 0 },
    ];
    for (const { budget, shown, hidden } of expected) {
      expect(fitBodyBlocks([{ lines, pinned: 1 }], budget, 10), `budget ${budget}`).toEqual({ blocks: [shown], hidden });
    }
  });

  it("F-B5 묶음 둘 — 각 고정 줄이 남고, 표시 순서대로 채우다 끊긴다", () => {
    const paths = { lines: ["[w] /a", "[w] /b", "[w] /c"], pinned: 1 };
    const skill = { lines: ["files: x", "+ 1", "+ 2"], pinned: 1 };
    const fitted = fitBodyBlocks([paths, skill], 4, 80); // 고정 2 + 더 1 → 1행 남음
    expect(fitted.blocks).toEqual([["[w] /a", "[w] /b"], ["files: x"]]);
    expect(fitted.hidden).toBe(3);
  });

  it("F-B6 예산이 정확히 전부와 같으면 숨김 0", () => {
    const fitted = fitBodyBlocks([{ lines: body, pinned: 1 }], body.length, 80);
    expect(fitted.hidden).toBe(0);
    expect(fitted.blocks).toEqual([body]);
  });

  it("F-B7 여러 줄 지시는 앞 줄들이 보이고 남은 화면 줄을 센다", () => {
    const prompt = Array.from({ length: 40 }, (_, i) => `l${i}`);
    const fitted = fitBodyBlocks([{ lines: ["일정", prompt.join("\n"), "note"], pinned: 1 }], 10, 80);
    expect(fitted.blocks).toEqual([["일정", prompt.slice(0, 8).join("\n")]]);
    expect(fitted.hidden).toBe(33);
  });

  it("F-B8 빈 줄도 한 행이다", () => {
    const blocks = [{ lines: ["h", "a\n\nb\n\nc"], pinned: 1 }];
    expect(fitBodyBlocks(blocks, 4, 10)).toEqual({ blocks: [["h", "a\n"]], hidden: 3 });
    expect(fitBodyBlocks(blocks, 5, 10)).toEqual({ blocks: [["h", "a\n\nb"]], hidden: 2 });
  });

  it("F-B9 묶음 둘 — 끊긴 줄 뒤는 채우지 않는다", () => {
    const row = "y".repeat(10);
    const fitted = fitBodyBlocks(
      [
        { lines: ["p1", "y".repeat(25)], pinned: 1 },
        { lines: ["p2", "z"], pinned: 1 },
      ],
      5,
      10,
    );
    expect(fitted).toEqual({ blocks: [["p1", `${row}\n${row}`], ["p2"]], hidden: 2 });
  });

  it("F-B10·F-B11 어느 예산에서도 보인 행 + 숨긴 수 = 전체 행이고, 끊긴 원소는 원본의 앞 행 그대로다", () => {
    const sets: BodyBlock[][] = [
      [{ lines: ["고정 줄", "a\nb\n\nc", "word ".repeat(20), "note"], pinned: 1 }],
      [
        { lines: ["p1", "한글이 섞인 긴 줄입니다 ".repeat(5), "x".repeat(130)], pinned: 1 },
        { lines: ["p2", "one two three\nfour five six seven eight nine ten", RED], pinned: 1 },
      ],
    ];
    let cut = 0;
    for (const blocks of sets) {
      for (const width of [8, 10, 37, 60]) {
        const sum = (lines: readonly string[]) => lines.reduce((n, line) => n + drawnRows(line, width), 0);
        const total = sum(blocks.flatMap((b) => b.lines));
        const pinned = sum(blocks.flatMap((b) => b.lines.slice(0, b.pinned)));
        for (let budget = 0; budget <= total + 1; budget += 1) {
          const where = `width ${width} budget ${budget}`;
          const fitted = fitBodyBlocks(blocks, budget, width);
          const visible = sum(fitted.blocks.flat());
          expect(visible + fitted.hidden, where).toBe(total);
          if (fitted.hidden > 0 && budget - 1 >= pinned) expect(visible, where).toBe(budget - 1);
          let changed = 0;
          blocks.forEach((block, i) => {
            const shown = fitted.blocks[i] ?? [];
            expect(shown.slice(0, block.pinned), where).toEqual(block.lines.slice(0, block.pinned));
            shown.forEach((element, j) => {
              const source = block.lines[j] ?? "";
              if (element === source) return;
              changed += 1;
              const k = drawnRows(element, width);
              expect(element, where).toBe(screenRows(source, width).slice(0, k).join("\n"));
            });
          });
          expect(changed, where).toBeLessThanOrEqual(1);
          cut += changed;
        }
      }
    }
    expect(cut).toBeGreaterThan(0);
  }, 30_000);
});
