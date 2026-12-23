/** T-2182 §5 U — 살아 있는 영역이 터미널보다 길 때 무엇을 찍고 언제 다시 그리는지의 판정. */
import { describe, expect, it } from "vitest";
import { nextOverflow, printedRowsNow, type PrintedOverflow, type SeenLiveArea } from "../../../../../src/adapters/channels/cli/components/live-overflow.js";

const context = { items: 3, modalId: "req-1", isRunning: true, terminalRows: 23, leadRows: 0 };
const printed = (rows: number, over: Partial<PrintedOverflow> = {}): PrintedOverflow => ({ rows, ...context, ...over });
const seen = (contentRows: number, visibleRows: number, over: Partial<SeenLiveArea> = {}): SeenLiveArea => ({
  contentRows,
  visibleRows,
  ...context,
  ...over,
});

describe("nextOverflow", () => {
  it("U1 찍은 것이 없고 넘치지 않으면 그대로 둔다", () => {
    expect(nextOverflow(null, seen(10, 10))).toEqual({ kind: "keep" });
    expect(nextOverflow(null, seen(0, 0))).toEqual({ kind: "keep" });
  });

  it("U2 처음 넘치면 0부터 찍는다", () => {
    expect(nextOverflow(null, seen(27, 20))).toEqual({ kind: "print", from: 0, to: 7 });
  });

  it("U3·U4 더 넘친 만큼만 이어서 찍고, 같으면 그대로 둔다", () => {
    expect(nextOverflow(printed(7), seen(30, 20))).toEqual({ kind: "print", from: 7, to: 10 });
    expect(nextOverflow(printed(7), seen(27, 20))).toEqual({ kind: "keep" });
  });

  it("U5·U6 넘침이 줄어도 찍은 행보다 짧아지기 전에는 다시 그리지 않는다", () => {
    expect(nextOverflow(printed(7), seen(24, 20))).toEqual({ kind: "keep" });
    expect(nextOverflow(printed(7), seen(8, 8))).toEqual({ kind: "keep" });
    expect(nextOverflow(printed(7), seen(7, 7))).toEqual({ kind: "keep" });
    expect(nextOverflow(printed(7), seen(6, 6))).toEqual({ kind: "redraw" });
  });

  const changes: [string, Partial<SeenLiveArea>][] = [
    ["대화 항목", { items: 4 }],
    ["창이 닫힘", { modalId: null }],
    ["창이 바뀜", { modalId: "req-2" }],
    ["실행 종료", { isRunning: false }],
    ["터미널 높이", { terminalRows: 30 }],
  ];
  it.each(changes)("U7·U8 %s 이 바뀌면 다시 그린다 — 찍은 것이 있을 때만", (_name, change) => {
    expect(nextOverflow(printed(7), seen(27, 20, change))).toEqual({ kind: "redraw" });
    expect(nextOverflow(printed(7), seen(40, 20, change))).toEqual({ kind: "redraw" });
    expect(nextOverflow(null, seen(10, 10, change))).toEqual({ kind: "keep" });
    expect(nextOverflow(null, seen(27, 20, change))).toEqual({ kind: "print", from: 0, to: 7 });
  });

  it("U9 위쪽 줄이 생기거나 사라지면 찍은 끝도 같이 움직인다 — 한 줄이 두 번 찍히거나 빠지지 않는다", () => {
    expect(nextOverflow(printed(7), seen(28, 20, { leadRows: 1 }))).toEqual({ kind: "keep" });
    expect(nextOverflow(printed(7), seen(30, 20, { leadRows: 1 }))).toEqual({ kind: "print", from: 8, to: 10 });
    expect(nextOverflow(printed(8, { leadRows: 1 }), seen(29, 20))).toEqual({ kind: "print", from: 7, to: 9 });
    expect(printedRowsNow(printed(1, { leadRows: 3 }), 0)).toBe(0);
    expect(printedRowsNow(null, 2)).toBe(0);
  });

  it("U7b 창이 새로 뜨는 것은 다시 그릴 일이 아니다", () => {
    expect(nextOverflow(printed(7, { modalId: null }), seen(27, 20))).toEqual({ kind: "keep" });
    expect(nextOverflow(printed(7, { modalId: null }), seen(37, 20))).toEqual({ kind: "print", from: 7, to: 17 });
  });
});
