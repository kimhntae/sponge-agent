/**
 * 피커 목록의 보이는 창 — T-1163 run 20261109_t1163-picker-scroll-window §5 W1~W11·W-INV.
 * 창은 선택이 밖으로 나갈 때만 움직이고(sticky), 늘 목록 안에서 꽉 찬다. end 는 배타.
 */
import { describe, expect, it } from "vitest";
import { scrollWindow } from "../../../../../src/adapters/channels/cli/components/picker-window.js";

const w = (start: number, end: number, above: number, below: number) => ({ start, end, above, below });

describe("scrollWindow (T-1163)", () => {
  it("W1 다 들어가면 처음부터 끝까지 — prevStart 무시", () => {
    expect(scrollWindow(5, 2, 4, 10)).toEqual(w(0, 4, 0, 0));
  });

  it("W2 빈 목록은 빈 창, 예외 없음", () => {
    expect(scrollWindow(0, 0, 0, 5)).toEqual(w(0, 0, 0, 0));
    expect(scrollWindow(3, 0, 0, 0)).toEqual(w(0, 0, 0, 0));
  });

  it("W3 용량 0·음수는 1 로 본다 — 선택 행은 늘 보인다", () => {
    expect(scrollWindow(0, 7, 20, 0)).toEqual(w(7, 8, 7, 12));
    expect(scrollWindow(0, 7, 20, -3)).toEqual(w(7, 8, 7, 12));
  });

  it("W4 창 안 이동이면 창은 그대로", () => {
    expect(scrollWindow(2, 3, 20, 5)).toMatchObject({ start: 2, end: 7 });
    expect(scrollWindow(2, 6, 20, 5)).toMatchObject({ start: 2, end: 7 });
  });

  it("W5 아래로 나가면 선택이 맨 아래 행", () => {
    expect(scrollWindow(0, 5, 20, 5)).toEqual(w(1, 6, 1, 14));
  });

  it("W6 위로 나가면 선택이 맨 위 행", () => {
    expect(scrollWindow(5, 4, 20, 5)).toEqual(w(4, 9, 4, 11));
  });

  it("W7 맨 끝", () => {
    expect(scrollWindow(15, 19, 20, 5)).toEqual(w(15, 20, 15, 0));
  });

  it("W8 높이가 늘면 범위 안으로 끌어와 끝에 빈 칸이 없다", () => {
    expect(scrollWindow(15, 19, 20, 10)).toEqual(w(10, 20, 10, 0));
  });

  it("W9 높이가 줄어도 선택이 보인다", () => {
    expect(scrollWindow(10, 14, 20, 3)).toEqual(w(12, 15, 12, 5));
  });

  it("W10 목록이 줄거나 prevStart 가 범위 밖이면 범위 안으로", () => {
    expect(scrollWindow(15, 7, 8, 5)).toEqual(w(3, 8, 3, 0));
    expect(scrollWindow(-4, 0, 20, 5)).toEqual(w(0, 5, 0, 15));
  });

  it("W11 돌려받은 start 를 다시 넣으면 같은 창 (두 번 그려도 안전)", () => {
    for (const [prev, sel, len, cap] of [[0, 5, 20, 5], [15, 7, 8, 5], [5, 4, 20, 5], [10, 14, 20, 3], [0, 7, 20, 0]] as const) {
      const first = scrollWindow(prev, sel, len, cap);
      expect(scrollWindow(first.start, sel, len, cap)).toEqual(first);
    }
  });

  it("W-INV 전수 스윕 — 선택이 창 안, 창이 꽉 참, 창 안 이동은 그대로", () => {
    for (let length = 0; length <= 12; length++) {
      for (let capacity = -1; capacity <= 14; capacity++) {
        const cap = Math.max(1, capacity);
        for (let selected = 0; selected < Math.max(1, length); selected++) {
          for (let prevStart = -2; prevStart <= length + 2; prevStart++) {
            const r = scrollWindow(prevStart, selected, length, capacity);
            if (length === 0) {
              expect(r).toEqual(w(0, 0, 0, 0));
              continue;
            }
            expect(r.start).toBeGreaterThanOrEqual(0);
            expect(r.start).toBeLessThanOrEqual(selected);
            expect(selected).toBeLessThan(r.end);
            expect(r.end).toBeLessThanOrEqual(length);
            expect(r.end - r.start).toBe(Math.min(cap, length));
            expect(r.above).toBe(r.start);
            expect(r.below).toBe(length - r.end);
            if (prevStart >= 0 && prevStart <= selected && selected < prevStart + cap && prevStart + cap <= length) {
              expect(r.start).toBe(prevStart);
            }
          }
        }
      }
    }
  });
});
