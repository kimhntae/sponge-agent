/** 스크롤한 뒤의 자리와 안쪽에서 스크롤되는 페이지 (T-2010 design §5 S). 실제 움직임은 TC-PM-29-2. */
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { SCROLL_SCRIPT, callScript } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { parseScrollPosition } from "../../../../src/contracts/tools/browser.js";
import { framePageTools } from "../../../helpers/fake-frame-page.js";

interface Part {
  tagName: string;
  overflowY?: string;
  scrollHeight?: number;
  clientHeight?: number;
  parentElement?: Part | null;
}

/** `smooth` 인 창: `instant` 가 아니면 물을 때 아직 움직이지 않았다. */
function page(height: number, middle?: Part) {
  const calls: Array<Record<string, unknown>> = [];
  const window = {
    innerHeight: 1000, innerWidth: 800, scrollY: 0,
    scrollBy: (arg: { top: number; behavior?: string }) => {
      calls.push(arg);
      if (arg.behavior === "instant") window.scrollY = Math.max(0, Math.min(height - 1000, window.scrollY + arg.top));
    },
  };
  const document = { documentElement: { scrollHeight: height }, body: {}, elementFromPoint: () => middle ?? null };
  const context = vm.createContext({ window, document, getComputedStyle: (el: Part) => ({ overflowY: el.overflowY ?? "visible" }) });
  const scroll = (direction: "up" | "down") => {
    const parsed = parseScrollPosition(JSON.parse(JSON.stringify(vm.runInContext(callScript(SCROLL_SCRIPT, { direction }), context))));
    if (!parsed.ok) throw new Error("unexpected scroll");
    return parsed.value;
  };
  return { calls, window, scroll };
}
const BOX: Part = { tagName: "DIV", overflowY: "auto", scrollHeight: 5000, clientHeight: 900 };

describe("SCROLL_SCRIPT", () => {
  it("S-01 바로 옮겨 달라고 한다", () => {
    const t = page(5000);
    t.scroll("down");
    expect(t.calls).toEqual([{ left: 0, top: 800, behavior: "instant" }]);
  });
  it("S-02 창이 스크롤되지 않고 가운데가 스크롤되는 상자나 프레임이면 그렇다고 답한다", () => {
    for (const middle of [BOX, { tagName: "P", parentElement: BOX }, { tagName: "IFRAME" }]) expect(page(1000, middle).scroll("down")).toEqual({ y: 0, max: 0, inner: true });
  });
  it("S-03 창이 스크롤되거나 스크롤할 것이 없으면 말하지 않는다", () => {
    expect(page(5000, BOX).scroll("down")).toEqual({ y: 800, max: 4000 });
    for (const middle of [undefined, { tagName: "P" }, { ...BOX, scrollHeight: 900 }, { ...BOX, overflowY: "hidden" }]) expect(page(1000, middle).scroll("down")).toEqual({ y: 0, max: 0 });
  });
  it("S-04 연달아 물어도 답한 자리가 그때의 실제 자리다", () => {
    const t = page(2500);
    const seen = (["down", "down", "up"] as const).map((direction) => [t.scroll(direction).y, t.window.scrollY]);
    expect(seen).toEqual([[800, 800], [1500, 1500], [700, 700]]);
  });
});

describe("browser_scroll 의 답", () => {
  it("S-02·S-03 안쪽 스크롤 문장은 그럴 때만 한 번 나온다", async () => {
    const t = framePageTools({ id: "T", url: "https://a.com/p" });
    await t.open();
    expect(await t.run("browser_scroll", { direction: "down" })).not.toContain("scrolls on its own");
    t.page.answers.set("scroll", () => ({ y: 0, max: 0, inner: true }));
    expect((await t.run("browser_scroll", { direction: "down" })).match(/scrolls on its own/g)).toHaveLength(1);
  });
});
