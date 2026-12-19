/** 여러 화면 찍기의 걸음·겹침·토큰 셈 (T-1979, design 20261213_t1979-screenshot-screens §5 W1~W8). */
import { describe, expect, it } from "vitest";
import type { ScreenView } from "../../../src/contracts/tools/browser.js";
import { correctedTop, fitsBudget, nextScreenTop, PICTURE_TOKEN_BUDGET, pictureTokens } from "../../../src/core/browser/screen-walk.js";

const view = (over: Partial<ScreenView> = {}): ScreenView => ({ y: 0, max: 4000, view: 1000, page: 5000, top: 0, bottom: 0, pending: 0, ...over });

describe("nextScreenTop", () => {
  it("W1 막대가 없으면 화면의 10% 를 겹쳐 내려간다", () => {
    expect(nextScreenTop(view())).toBe(900);
  });

  it("W2 위·아래 막대가 10% 보다 크면 그 높이만큼 겹친다", () => {
    expect(nextScreenTop(view({ top: 100, bottom: 80 }))).toBe(820);
    expect(nextScreenTop(view({ top: 60, bottom: 30 }))).toBe(900);
  });

  it("W3 막대가 아무리 커도 화면의 20% 이상 내려간다", () => {
    expect(nextScreenTop(view({ top: 400, bottom: 400 }))!).toBeGreaterThanOrEqual(200);
    expect(nextScreenTop(view({ top: 500, bottom: 500 }))!).toBeGreaterThanOrEqual(200);
  });

  it("W4 바닥을 넘지 않고, 바닥이면 undefined", () => {
    expect(nextScreenTop(view({ y: 3500 }))).toBe(4000);
    expect(nextScreenTop(view({ y: 3998 }))).toBe(4000);
    expect(nextScreenTop(view({ y: 3999 }))).toBeUndefined();
    expect(nextScreenTop(view({ y: 4000 }))).toBeUndefined();
    expect(nextScreenTop(view({ max: 0 }))).toBeUndefined();
  });
});

describe("correctedTop", () => {
  it("W5 새로 나타난 막대가 못 본 띠를 가리면 그만큼 올라간다", () => {
    expect(correctedTop(view(), view({ y: 900 }))).toBeUndefined();
    expect(correctedTop(view(), view({ y: 900, top: 100 }))).toBeUndefined();
    expect(correctedTop(view(), view({ y: 900, top: 150 }))).toBe(850);
    expect(correctedTop(view({ bottom: 80 }), view({ y: 900, top: 100 }))).toBe(820);
    expect(correctedTop(view({ bottom: 400 }), view({ y: 900, top: 400 }))!).toBeGreaterThan(0);
  });
});

describe("끝까지 걷기", () => {
  const bars: Record<string, (y: number) => { top: number; bottom: number }> = {
    "막대 없음": () => ({ top: 0, bottom: 0 }),
    "위 150": () => ({ top: 150, bottom: 0 }),
    "아래 120": () => ({ top: 0, bottom: 120 }),
    "내려가면 위 150 이 나타남": (y) => ({ top: y > 300 ? 150 : 0, bottom: 0 }),
  };
  const cases = [5000, 12345].flatMap((page) => Object.keys(bars).map((bar) => [page, bar] as const));

  it.each(cases)("W6 %dpx · %s — 유한한 걸음에 바닥에 닿고 빠지는 줄이 없다", (page, bar) => {
    const at = (y: number): ScreenView => view({ y, page, max: page - 1000, ...bars[bar]!(y) });
    const seen = new Uint8Array(page);
    let now = at(0);
    let steps = 0;
    for (;;) {
      seen.fill(1, now.y + now.top, now.y + now.view - now.bottom);
      const to = nextScreenTop(now);
      if (to === undefined) break;
      const moved = at(to);
      const back = correctedTop(now, moved);
      now = back === undefined ? moved : at(back);
      expect(++steps).toBeLessThan(100);
    }
    expect(now.y).toBe(page - 1000);
    const start = bars[bar]!(0).top;
    const end = page - bars[bar]!(page).bottom;
    expect(seen.subarray(start, end).indexOf(0)).toBe(-1);
  });
});

describe("그림 토큰", () => {
  it("W7 28px 칸 수에 안내 글 몫을 더한다", () => {
    expect(pictureTokens(1280, 1280)).toBe(2176);
    expect(pictureTokens(1280, 800)).toBe(1394);
    expect(pictureTokens(1, 1)).toBe(61);
  });

  it("W8 합이 24,000 까지만 들어간다", () => {
    expect(PICTURE_TOKEN_BUDGET).toBe(24_000);
    expect(fitsBudget(22_000, 2_000)).toBe(true);
    expect(fitsBudget(22_000, 2_001)).toBe(false);
  });
});
