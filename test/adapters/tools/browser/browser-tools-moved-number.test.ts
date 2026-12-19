/**
 * 앞서 알려 준 번호가 이제 다른 요소를 가리키면 누르지 않는다 (T-2031 design §5 U·M). 실제 페이지 스크립트를 자리가 있는 가짜 문서에서 돌린다.
 */
import { describe, expect, it } from "vitest";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { framePageTools, type FakeDoc, type FakeElement } from "../../../helpers/fake-frame-page.js";
import { LaidOutPage } from "../../../helpers/laid-out-page.js";

const COPY = MODEL_COPY.results.browser;
const ROW = 40;
const refused = (n: number) => COPY.movedNumber.split("{{n}}").join(String(n));
const row = (id: string, y: number, label = id) => `<button id="${id}" data-b="0,${String(y)},100,30">${label}</button>`;
const field = (id: string, y: number) => `<input id="${id}" type="text" data-b="0,${String(y)},100,30" aria-label="${id}">`;

function setup(count = 400, make: (id: string, y: number) => string = row) {
  const page = new LaidOutPage(Array.from({ length: count }, (_, i) => make(`b${String(i + 1)}`, i * ROW)).join(""), count * ROW + 1000);
  const pressed: string[] = [];
  let onPress: (() => void) | undefined;
  const t = framePageTools({ id: "T", url: page.url }, { attach: (cdp) => page.attach(cdp, { press: (_x, y) => {
    pressed.push(`b${String(Math.floor((y + page.scrollY) / ROW) + 1)}`);
    onPress?.();
  } }) });
  const insert = (id = "new") => {
    page.id("b1").insertAdjacentHTML("beforebegin", make(id, count * ROW + 100));
    page.equip();
  };
  return { ...t, page, pressed, insert, onPress: (fn: () => void) => void (onPress = fn), far: () => void (page.scrollY = 300 * ROW), top: () => void (page.scrollY = 0) };
}

describe.each(["logged-in", "anonymous"] as const)("번호가 가리키던 요소 (T-2031 D3) — %s", (window) => {
  it("U1·U2 PM-29 (T-2031) 끼어든 요소 때문에 다른 것이 된 번호는 묻지도 누르지도 않고, 다시 읽어도 그렇다", async () => {
    const t = setup();
    await t.open(window);
    t.insert();
    t.far();
    for (let reads = 0; reads < 2; reads++) {
      await t.read();
      expect(await t.click(5)).toBe(refused(5));
    }
    expect([t.asked, t.pressed]).toEqual([[], []]);
  });

  it("U1 PM-29 (T-2031) 치기와 제출도 같다", async () => {
    const t = setup(400, field);
    await t.open(window);
    t.insert();
    t.far();
    await t.read();
    expect(await t.type(5)).toBe(refused(5));
    expect(await t.type(5, true)).toBe(refused(5));
    expect([t.asked, t.inputs()]).toEqual([[], []]);
  });

  it("U6 (T-2031) 목록에 없어도 같은 요소면 눌린다", async () => {
    const t = setup();
    await t.open(window);
    t.far();
    expect(await t.read()).not.toContain("[5]");
    await t.click(5);
    expect(t.pressed).toEqual(["b5"]);
  });
});

describe("번호가 가리키던 요소 (T-2031 D3)", () => {
  it("U3 PM-29 (T-2031) 누른 결과로 알려 준 번호가 다음 읽기에서 다른 것이 되면 거절한다", async () => {
    const t = setup();
    await t.open();
    t.onPress(() => {
      t.page.id("b390").setAttribute("aria-label", "바뀐 단추");
    });
    expect(await t.click(1)).toContain("[390]");
    t.insert();
    await t.read();
    expect(await t.click(390)).toBe(refused(390));
    expect(t.pressed).toEqual(["b1"]);
  });

  it("U4 PM-29 (T-2031) 다른 문서에서 알려 준 번호는 새 화면의 목록에 없으면 거절한다", async () => {
    const t = setup();
    await t.open();
    t.page.newDocument();
    t.far();
    await t.read();
    expect(await t.click(5)).toBe(refused(5));
    expect(t.pressed).toEqual([]);
  });

  it("U7 (T-2031) 새 목록에 다시 나온 번호는 그 요소를 누른다", async () => {
    const t = setup();
    await t.open();
    t.insert();
    t.far();
    await t.read();
    t.top();
    expect(await t.read()).toContain('[5] button "b4"');
    await t.click(5);
    expect(t.pressed).toEqual(["b4"]);
  });

  it("U8 PM-29 (T-2031) 알려 준 적 없는 번호는 지금처럼 묻고 누른다", async () => {
    const t = setup();
    await t.open("logged-in");
    await t.click(300);
    expect([t.asked.length, t.pressed]).toEqual([1, ["b300"]]);
  });

  it("U9 PM-29 (T-2031·T-2033) 누른 직후라도 다른 것이 된 번호는 거절한다", async () => {
    const t = setup();
    await t.open();
    t.onPress(() => {
      if (t.pressed.length === 1) t.insert();
    });
    expect(await t.click(1)).toContain(COPY.renumbered);
    expect(await t.click(5)).toBe(refused(5));
    expect(t.pressed).toEqual(["b1"]);
  });

  it("U10 (T-2031) 150개 이하면 끼어든 뒤에도 목록의 모든 번호가 눌리고, 전체보다 큰 번호는 안 눌린다", async () => {
    const t = setup(20);
    await t.open();
    t.insert();
    await t.read();
    for (let n = 2; n <= 21; n++) await t.click(n);
    expect(t.pressed).toEqual(Array.from({ length: 20 }, (_, i) => `b${String(i + 1)}`));
    expect(await t.click(22)).toContain("22");
    expect(t.pressed).toHaveLength(20);
  });
});

const button = (label: string): FakeElement => ({ kind: "button", label });
const buttons = (count: number, name: string) => Array.from({ length: count }, (_, i) => button(`${name}${String(i + 1)}`));

describe("프레임의 목록 (T-2031)", () => {
  const top = (child: Partial<FakeDoc> = {}, count = 3): FakeDoc => ({
    id: "T", url: "https://a.com/p", elements: buttons(count, "위"), children: [{ id: "F", url: "https://a.com/f", elements: buttons(3, "속"), ...child }],
  });
  const rest = (above: number, below: number, stuck: number) => ({ above, below, stuck });

  it("U5 PM-29 (T-2031) 맨 위 문서에 끼어들어 프레임 번호가 밀리고 새 목록에 없으면 거절한다", async () => {
    const t = framePageTools(top());
    await t.open();
    t.page.top.elements!.unshift(button("새것"));
    // 프레임의 읽기는 이제 첫 단추만 싣는다 — 번호 6 은 "속3" 이었고 지금은 "속2" 다.
    t.page.answers.set("read", (doc) => (doc.id !== "F" ? undefined : { title: "", url: doc.url, origin: "https://a.com", text: "", textLength: 0, elements: [{ n: 1, kind: "button", label: "속1" }], more: 2, rest: rest(0, 2, 0) }));
    await t.read();
    expect(await t.click(6)).toBe(refused(6));
    expect(t.page.count("target")).toBe(0);
    expect(await t.click(5)).not.toBe(refused(5));
  });

  it("F1·F3 (T-2031) 프레임의 밀린 번호는 프레임 앞 개수만큼 더하고, 남은 수는 문서마다의 합이다", async () => {
    const t = framePageTools(top());
    await t.open();
    t.page.answers.set("read", (doc) => {
      const part = doc.id === "F" ? { n: 3, more: 4, rest: rest(1, 2, 1), moved: [1] } : { n: 2, more: 10, rest: rest(4, 6, 0), moved: [1] };
      return { title: "", url: doc.url, origin: "https://a.com", text: "", textLength: 0, elements: [{ n: part.n, kind: "button", label: doc.id }], more: part.more, rest: part.rest, moved: part.moved, ...(doc.id === "T" ? { frames: 1 } : {}) };
    });
    const out = await t.read();
    expect(out).toContain('[2] button "T"');
    expect(out).toContain('[14] button "F"');
    expect(out).toContain("14 more elements not listed (5 farther up, 8 farther down)");
    expect(out).toContain("1 of them");
    expect(await t.click(1)).toBe(refused(1));
  });

  it("F2·F3 (T-2031) 바깥에서 보이는 자리를 프레임마다 빼 가며 넘기고, 자리를 모르면 넘기지 않는다", async () => {
    const inner: FakeDoc = { id: "G", url: "https://a.com/g", elements: buttons(1, "안") };
    const t = framePageTools(top({ children: [inner] }));
    t.page.answers.set("owner", (_doc, arg) => ({ shown: true, reachable: true, ...(arg["place"] === true ? { at: { top: arg["id"] === "F" ? -500 : 200, window: 600, stuck: arg["id"] === "G" } } : {}) }));
    await t.open();
    const asked = (id: string) => t.page.log.filter((one) => one.script === "read" && one.doc === id).at(-1)!.arg;
    expect(asked("T")).toEqual({ maxChars: 12_000, maxElements: 150, replaceList: true, nearest: true });
    expect(asked("F")).toMatchObject({ nearest: true, view: { top: 500, bottom: 1100 }, stuck: false });
    expect(asked("G")).toMatchObject({ view: { top: 300, bottom: 900 }, stuck: true });
    t.page.answers.delete("owner");
    await t.read();
    expect(asked("F")).not.toHaveProperty("view");
  });

  it("F5 (T-2031) 프레임의 자리는 페이지를 읽을 때만 묻는다", async () => {
    const t = framePageTools(top());
    await t.open();
    const places = () => t.page.log.filter((one) => one.script === "owner" && one.arg["place"] === true).length;
    expect(places()).toBe(1);
    await t.click(4);
    expect([places(), t.page.count("owner") > 1]).toEqual([1, true]);
  });

  it("F4 PM-26 (T-2031) 승인 없는 사이트의 프레임은 읽지도 세지도 않는다", async () => {
    const t = framePageTools(top({ url: "https://other.example/f" }));
    const out = await t.open();
    expect(out).not.toContain("속1");
    expect(out).not.toContain("more elements not listed");
    expect(t.page.count("read", "F")).toBe(0);
  });

  it("M5 (T-2031) 누르기 앞뒤의 비교 읽기는 화면을 고르지 않는다", async () => {
    const t = framePageTools({ id: "T", url: "https://a.com/p", elements: buttons(3, "위") });
    await t.open();
    await t.click(1);
    expect(t.page.log.filter((one) => one.script === "read").slice(1).map((one) => one.arg)).toEqual(
      [false, true].map((replaceList) => ({ maxChars: 200_000, maxElements: 5_000, replaceList })),
    );
  });
});

describe("싣지 못한 요소의 안내 (T-2031 D4)", () => {
  const notice = async (rest: { above: number; below: number; stuck: number } | undefined, more = rest === undefined ? 7 : rest.above + rest.below + rest.stuck) => {
    const t = framePageTools({ id: "T", url: "https://a.com/p" });
    t.page.answers.set("read", () => ({ title: "", url: "https://a.com/p", origin: "https://a.com", text: "글", textLength: 1, elements: [{ n: 1, kind: "button", label: "a" }], more, ...(rest ? { rest } : {}) }));
    return (await t.open()).split("\n").slice(-2).join("\n");
  };

  it("M1·M2·M3 (T-2031) 스크롤로 오는 것과 안 오는 것을 나눠 말한다", async () => {
    const away = await notice({ above: 2, below: 5, stuck: 0 });
    expect(away).toContain("… 7 more elements not listed (2 farther up, 5 farther down)");
    expect(away).toContain("browser_scroll");
    expect(away).not.toContain("tell the user");
    const stuck = await notice({ above: 0, below: 0, stuck: 9 });
    expect(stuck).toContain("… 9 more elements not listed");
    expect(stuck).toContain("tell the user");
    expect(stuck).toContain("open the folded part when the list has a button for it");
    expect(stuck).not.toContain("browser_scroll");
    const both = await notice({ above: 0, below: 5, stuck: 3 });
    expect(both).toContain("… 8 more elements not listed (0 farther up, 5 farther down)");
    expect(both).toContain("3 of them");
    expect(await notice({ above: 0, below: 0, stuck: 0 })).not.toContain("not listed");
  });

  it("M4 (T-2031) 누른 뒤 바뀐 요소가 넘치면 위·아래나 스크롤을 말하지 않는다", async () => {
    const t = framePageTools({ id: "T", url: "https://a.com/p", elements: [button("a")] });
    await t.open();
    t.page.answers.set("target", (doc) => {
      doc.elements = [button("a"), ...buttons(200, "새")];
      return undefined;
    });
    // 누르기 전 읽기가 지난 뒤에 늘어나도록, 첫 비교 읽기는 옛 목록으로 답한다.
    let reads = 0;
    t.page.answers.set("read", (doc) => (reads++ === 0 ? { title: "", url: doc.url, origin: "https://a.com", text: "", textLength: 0, elements: [{ n: 1, kind: "button", label: "a" }], more: 0 } : undefined));
    const out = await t.click(1);
    expect(out).toContain("… 50 more elements not listed");
    expect(out).not.toMatch(/farther|scroll/);
  });
});
