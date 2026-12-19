import { describe, expect, it } from "vitest";
import {
  BAR_CELLS,
  barFill,
  clipAnsiLine,
  displayWidth,
  nextUsageScroll,
  padToWidth,
  renderUsageScreen,
  stripSgr,
  usageScrollRange,
  type UsageScreenModel,
} from "../../../../src/adapters/channels/cli/usage-screen.js";

const ESC = "\x1B[";
const HINT = { keys: ["esc", "q"], text: "esc 또는 q 를 누르면 닫습니다" };

const modelsChapter = {
  title: "이 세션 토큰 사용량 (실측)",
  body: {
    kind: "models" as const,
    headers: { model: "모델", total: "토큰", detail: "내역" },
    rows: [
      { label: "cc-sonnet", total: "123", detail: "입력 100 · 출력 23" },
      { label: "cc-opus", total: "123,456", detail: "입력 100,000 · 출력 23,456" },
    ],
    sum: { label: "합계", total: "123,579" },
  },
};

const contextChapter = (rows: Array<{ label: string; tokens: string; percent: number }>) => ({
  title: "컨텍스트 구성 (추정)",
  body: {
    kind: "context" as const,
    rows,
    total: { label: "합계", tokens: "1000" },
    notes: ["  컨텍스트 창: 10% 사용", "  ※ 추정치입니다."],
  },
});

const mixedRows = [
  { label: "런타임 프롬프트", tokens: "120", percent: 55 },
  { label: "PROJECT.md", tokens: "9,999", percent: 4 },
  { label: "대화", tokens: "7", percent: 0 },
];

const full: UsageScreenModel = { hint: HINT, chapters: [modelsChapter, contextChapter(mixedRows)] };

const render = (model: UsageScreenModel, columns = 193, rows = 46, color = false): string[] =>
  renderUsageScreen(model, { columns, rows, color }).split("\n");

describe("width helpers", () => {
  it("padToWidth counts CJK as 2 columns", () => {
    for (const label of ["런타임 프롬프트", "PROJECT.md", "대화 abc"]) {
      expect(displayWidth(padToWidth(label, 18))).toBe(18);
      expect(displayWidth(padToWidth(label, 18, "right"))).toBe(18);
    }
  });

  it("padToWidth ignores SGR sequences", () => {
    const styled = `${ESC}1m${ESC}36mabc${ESC}0m`;
    expect(displayWidth(padToWidth(styled, 10))).toBe(10);
    expect(displayWidth(styled)).toBe(3);
  });

  it("clipAnsiLine never exceeds columns", () => {
    for (const line of ["가".repeat(40), `${ESC}2m${"abc ".repeat(20)}${ESC}0m`, "짧음"]) {
      for (const columns of [1, 5, 10, 33]) expect(displayWidth(clipAnsiLine(line, columns))).toBeLessThanOrEqual(columns);
    }
    expect(clipAnsiLine("a\nb".replace("\n", " "), 80)).toBe("a b");
  });

  it("clipAnsiLine closes open styles with a reset", () => {
    const clipped = clipAnsiLine(`${ESC}33m${"x".repeat(40)}${ESC}0m`, 10);
    expect(clipped.endsWith(`…${ESC}0m`)).toBe(true);
  });

  it("clipAnsiLine never cuts inside an escape sequence", () => {
    const clipped = clipAnsiLine(`${ESC}1m${ESC}36m${"가".repeat(20)}${ESC}0m`, 7);
    expect(stripSgr(clipped)).not.toContain("\x1B");
    expect(clipped.replace(/\x1B\[[0-9;]*m/g, "")).not.toContain("[");
  });
});

describe("renderUsageScreen", () => {
  it("context chapter aligns the token column across Korean and English labels", () => {
    const lines = render(full).filter((l) => /^\s+(런타임 프롬프트|PROJECT\.md|대화)\s/.test(l));
    expect(lines).toHaveLength(3);
    const ends = lines.map((l) => {
      const m = /\s(\d[\d,]*)\s+\d+%/.exec(l)!;
      return displayWidth(l.slice(0, m.index + 1 + m[1]!.length));
    });
    expect(new Set(ends).size).toBe(1);
  });

  it("model table has a header row and right-aligned numbers", () => {
    const lines = render(full);
    const header = lines.findIndex((l) => l.includes("모델") && l.includes("토큰"));
    const sonnet = lines.findIndex((l) => l.includes("cc-sonnet"));
    const opus = lines.findIndex((l) => l.includes("cc-opus"));
    expect(header).toBeGreaterThan(-1);
    expect(header).toBeLessThan(sonnet);
    const end = (l: string, n: string): number => displayWidth(l.slice(0, l.indexOf(n) + n.length));
    expect(end(lines[sonnet]!, "123")).toBe(end(lines[opus]!, "123,456"));
  });

  it("bar is 30 cells wide at any percentage", () => {
    for (const percent of [0, 0.4, 3, 49, 50, 100]) {
      const line = render({ hint: HINT, chapters: [contextChapter([{ label: "x", tokens: "1", percent }])] })
        .find((l) => l.includes("x  "))!;
      expect([...line].filter((c) => c === "█" || c === "░")).toHaveLength(BAR_CELLS);
    }
  });

  it("bar fills proportionally", () => {
    expect(barFill(50)).toBe(15);
    expect(barFill(100)).toBe(BAR_CELLS);
    expect(barFill(10)).toBe(3);
  });

  it("bar shows at least one cell for nonzero share under 1/30", () => {
    expect(barFill(0.5)).toBe(1);
    expect(barFill(0.01)).toBe(1);
  });

  it("bar is empty at 0", () => {
    expect(barFill(0)).toBe(0);
  });

  it("bar turns yellow at 50 percent and above", () => {
    const at = (percent: number): string =>
      renderUsageScreen({ hint: HINT, chapters: [contextChapter([{ label: "x", tokens: "1", percent }])] }, {
        columns: 120, rows: 30, color: true,
      });
    expect(at(50)).toContain(`${ESC}33m`);
    expect(at(49)).not.toContain(`${ESC}33m`);
  });

  it("color:true styles chapter title bold+cyan, hint dim, keys bold", () => {
    const lines = render(full, 193, 46, true);
    const title = lines.find((l) => stripSgr(l).includes("컨텍스트 구성"))!;
    expect(title).toContain(`${ESC}1m`);
    expect(title).toContain(`${ESC}36m`);
    const separator = lines.find((l) => stripSgr(l).includes("────"))!;
    expect(separator).toContain(`${ESC}2m`);
    const hint = lines[lines.length - 1]!;
    expect(hint).toContain(`${ESC}2m`);
    expect(hint).toContain(`${ESC}1mesc${ESC}0m`);
    expect(hint).toContain(`${ESC}1mq${ESC}0m`);
  });

  it("color:false output contains no escape character", () => {
    const plain = renderUsageScreen(full, { columns: 193, rows: 46, color: false });
    expect(plain).not.toContain("\x1B");
    const colored = renderUsageScreen(full, { columns: 193, rows: 46, color: true });
    expect(stripSgr(colored)).toBe(plain);
  });

  it("content width is min(columns-4, 100)", () => {
    const sepWidth = (columns: number): number =>
      Math.max(...render(full, columns).filter((l) => /^ +─+$/.test(l)).map((l) => displayWidth(l.trim())));
    expect(sepWidth(193)).toBe(100);
    expect(sepWidth(80)).toBe(76);
  });

  it("separator width follows the content width", () => {
    for (const columns of [60, 120]) {
      const widths = render(full, columns).filter((l) => /^ +─+$/.test(l)).map((l) => displayWidth(l.trim()));
      expect(new Set(widths).size).toBe(1);
      expect(widths[0]).toBe(Math.min(columns - 4, 100));
    }
  });

  it("every line fits columns for columns 40, 80, 193", () => {
    for (const columns of [40, 80, 193]) {
      for (const color of [false, true]) {
        const lines = render(full, columns, 46, color);
        expect(lines.every((l) => displayWidth(l) <= columns), `${columns}/${color}`).toBe(true);
      }
    }
  });

  it("hint line is always last and survives row clipping", () => {
    for (const rows of [2, 5, 12, 46]) {
      const lines = render(full, 120, rows);
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(lines[lines.length - 1]).toContain(HINT.text);
    }
  });

  it("middle body lines are dropped when rows are short", () => {
    const lines = render(full, 120, 5);
    expect(lines).toHaveLength(5);
    expect(lines.filter((l) => l.includes(HINT.text))).toHaveLength(1);
    const roomy = render(full, 120, 100);
    expect(roomy.length).toBeLessThan(100);
    expect(roomy.some((l) => l.includes("컨텍스트 구성"))).toBe(true);
  });

  it("rows=1 renders only the hint", () => {
    const lines = render(full, 120, 1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(HINT.text);
  });

  it("empty usage shows the empty message plus next-action line", () => {
    const model: UsageScreenModel = {
      hint: HINT,
      chapters: [{ title: "사용량", body: { kind: "notice", lines: ["아직 기록된 사용량이 없습니다.", "대화를 나누면 쌓입니다."] } }],
    };
    const text = render(model).join("\n");
    expect(text).toContain("아직 기록된 사용량이 없습니다.");
    expect(text).toContain("대화를 나누면 쌓입니다.");
    expect(text).not.toContain("모델");
  });

  it("closeHint:false omits the margin and the hint (plain embedded output)", () => {
    const lines = renderUsageScreen(full, { columns: 80, rows: 1000, color: false, closeHint: false }).split("\n");
    expect(lines[0]).not.toBe("");
    expect(lines.join("\n")).not.toContain(HINT.text);
  });

  it("resize: the same model re-renders at the new width", () => {
    const wide = render(full, 120);
    const narrow = render(full, 60);
    expect(Math.max(...wide.map(displayWidth))).toBeGreaterThan(60);
    expect(Math.max(...narrow.map(displayWidth))).toBeLessThanOrEqual(60);
  });

  it("long label never exceeds columns and leaks no style", () => {
    const model: UsageScreenModel = {
      hint: HINT,
      chapters: [contextChapter([{ label: "아주 긴 라벨 ".repeat(20), tokens: "1", percent: 60 }])],
    };
    const lines = render(model, 40, 30, true);
    expect(lines.every((l) => displayWidth(l) <= 40)).toBe(true);
    for (const l of lines) {
      const opens = (l.match(/\x1B\[[1-9][0-9;]*m/g) ?? []).length;
      if (opens > 0) expect(l.endsWith(`${ESC}0m`)).toBe(true);
    }
  });
});

describe("scrolling a screen taller than the terminal", () => {
  const SCROLL_HINT = { keys: ["↑↓", "esc", "q"], text: (position: number, total: number) => `↑↓ 스크롤 · esc 또는 q 를 누르면 닫습니다 (${position}/${total})` };
  const scrollable: UsageScreenModel = { ...full, scrollHint: SCROLL_HINT };
  /** Content lines above the hint: the whole screen when nothing is clipped. */
  const contentOf = (model: UsageScreenModel): string[] => render({ ...model, scrollHint: undefined }, 80, 1000).slice(0, -1);
  const N = contentOf(full).length;
  const draw = (options: { rows: number; scroll?: number; columns?: number; color?: boolean }, model = scrollable): string[] =>
    renderUsageScreen(model, { columns: options.columns ?? 80, rows: options.rows, color: options.color ?? false, ...(options.scroll === undefined ? {} : { scroll: options.scroll }) }).split("\n");

  it("content that fits renders exactly as before, whatever the scroll", () => {
    const before = renderUsageScreen(full, { columns: 80, rows: 1000, color: true });
    for (const scroll of [undefined, 0, 5]) {
      expect(renderUsageScreen(scrollable, { columns: 80, rows: 1000, color: true, ...(scroll === undefined ? {} : { scroll }) })).toBe(before);
    }
    const plain = draw({ rows: 1000 });
    expect(plain[plain.length - 1]).toContain(HINT.text);
    expect(plain[plain.length - 1]).not.toMatch(/\(\d+\/\d+\)/);
  });

  it("content exactly as tall as the window does not scroll", () => {
    const rows = N + 1;
    expect(usageScrollRange(scrollable, { columns: 80, rows })).toEqual({ max: 0, page: N });
    expect(draw({ rows }).join("\n")).toBe(renderUsageScreen(full, { columns: 80, rows, color: false }));
  });

  it("overflowing content draws rows lines: a window of rows-1 content lines and the scroll hint", () => {
    const lines = draw({ rows: 12, scroll: 0 });
    expect(lines).toHaveLength(12);
    expect(lines.slice(0, 11)).toEqual(contentOf(full).slice(0, 11));
    expect(lines[11]).toContain(`(11/${N})`);
    expect(lines[11]).toContain("↑↓ 스크롤");
  });

  it("the position is the number of the last content line on screen", () => {
    const { max } = usageScrollRange(scrollable, { columns: 80, rows: 12 });
    expect(max).toBe(N - 11);
    expect(draw({ rows: 12, scroll: 3 })[11]).toContain(`(14/${N})`);
    expect(draw({ rows: 12, scroll: 3 }).slice(0, 11)).toEqual(contentOf(full).slice(3, 14));
    const bottom = draw({ rows: 12, scroll: max });
    expect(bottom).toHaveLength(12);
    expect(bottom[11]).toContain(`(${N}/${N})`);
    expect(bottom.slice(0, 11)).toEqual(contentOf(full).slice(N - 11));
  });

  it("an out-of-range scroll is clamped to the ends", () => {
    const { max } = usageScrollRange(scrollable, { columns: 80, rows: 12 });
    expect(draw({ rows: 12, scroll: -3 })).toEqual(draw({ rows: 12, scroll: 0 }));
    expect(draw({ rows: 12, scroll: max + 10 })).toEqual(draw({ rows: 12, scroll: max }));
  });

  it("usageScrollRange: max is content minus window, 0 when it fits, and the width does not change it", () => {
    expect(usageScrollRange(scrollable, { columns: 80, rows: 12 })).toEqual({ max: N - 11, page: 11 });
    expect(usageScrollRange(scrollable, { columns: 80, rows: 1000 }).max).toBe(0);
    for (const columns of [40, 193]) expect(usageScrollRange(scrollable, { columns, rows: 12 }).max).toBe(N - 11);
    expect(usageScrollRange(full, { columns: 80, rows: 12 }).max).toBe(0);
  });

  it("nextUsageScroll moves one line, one window, and stops at both ends", () => {
    const range = { max: 20, page: 11 };
    expect(nextUsageScroll(5, "up", range)).toBe(4);
    expect(nextUsageScroll(5, "down", range)).toBe(6);
    expect(nextUsageScroll(5, "pageDown", range)).toBe(16);
    expect(nextUsageScroll(5, "pageUp", range)).toBe(0);
    expect(nextUsageScroll(16, "pageDown", range)).toBe(20);
    for (const key of ["up", "pageUp"] as const) expect(nextUsageScroll(0, key, range)).toBe(0);
    for (const key of ["down", "pageDown"] as const) expect(nextUsageScroll(20, key, range)).toBe(20);
    for (const key of ["up", "down", "pageUp", "pageDown"] as const) expect(nextUsageScroll(0, key, { max: 0, page: 11 })).toBe(0);
  });

  it("the scroll hint emphasises its keys like the close hint, and color:false has no escapes", () => {
    const hint = draw({ rows: 12, color: true })[11]!;
    for (const key of ["↑↓", "esc", "q"]) expect(hint).toContain(`${ESC}1m${key}${ESC}0m`);
    expect(hint).toContain(`${ESC}2m스크롤${ESC}0m`);
    expect(draw({ rows: 12, color: false }).join("\n")).not.toContain("\x1B");
  });

  it("every line of a scrolled window fits columns", () => {
    for (const columns of [40, 80, 193]) {
      for (const scroll of [0, 4, 99]) {
        expect(draw({ rows: 12, columns, scroll }).every((l) => displayWidth(l) <= columns)).toBe(true);
      }
    }
  });
});
