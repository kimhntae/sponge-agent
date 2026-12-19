/**
 * 투명한 원래 라디오·체크박스·스위치의 요소 목록 (T-2026 design §5 A~F). 라이브러리는 `opacity: 0` 인 원래 칸을 그림 위에 놓는다.
 * linkedom 에는 레이아웃이 없어 자리(`data-b="왼쪽,위,폭,높이"`)와 `style` 은 마크업이 말하고, 맨 위 요소는 케이스가 좌표로 답한다.
 * 실제 Chrome 에서의 칠하는 순서는 TC-BROWSER-01 ⑪.
 */
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { DESCRIBE_SCRIPT, READ_SCRIPT, TARGET_SCRIPT, callScript } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { parseElementDescription, parseElementTarget, parsePageSnapshot } from "../../../../src/contracts/tools/browser.js";

const VIEW = { width: 800, height: 600 };
type Node = Record<string, unknown> & { id: string; parentElement: Node | null; getAttribute(name: string): string | null };
type Hit = string | null | ((x: number, y: number) => string | null);

/** `hit` 은 그 점의 맨 위 요소 id. 창 밖의 점에는 실제처럼 null 로 답한다. */
function page(html: string, hit: Hit = null) {
  const { document } = parseHTML(`<html><head><title>t</title></head><body>${html}</body></html>`);
  const calls = { styles: 0, boxes: 0, scrolls: 0 };
  const asked: Array<[number, number]> = [];
  const all = [document.documentElement, ...(document.querySelectorAll("*") as unknown as unknown[])] as unknown as Node[];
  const own = new Map<Node, Record<string, string>>();
  for (const el of all) {
    const css: Record<string, string> = {};
    for (const part of (el.getAttribute("style") ?? "").split(";")) {
      const [name, value] = part.split(":");
      if (name && value) css[name.trim().replace(/-(\w)/g, (_m, c: string) => c.toUpperCase())] = value.trim();
    }
    own.set(el, css);
    const [left, top, width, height] = (el.getAttribute("data-b") ?? "0,0,800,600").split(",").map(Number) as [number, number, number, number];
    el["getBoundingClientRect"] = () => {
      calls.boxes += 1;
      return { left, top, width, height, right: left + width, bottom: top + height };
    };
    el["getClientRects"] = () => [];
    el["scrollIntoView"] = () => void (calls.scrolls += 1);
    Object.defineProperty(el, "isContentEditable", { value: false });
  }
  const inherited = (el: Node, name: string, initial: string): string => {
    for (let at: Node | null = el; at; at = at.parentElement) {
      const value = own.get(at)?.[name];
      if (value !== undefined) return value;
    }
    return initial;
  };
  const getComputedStyle = (raw: unknown) => {
    calls.styles += 1;
    const el = raw as Node;
    return {
      display: "block", opacity: "1", position: "static", zIndex: "auto", overflowX: "visible", overflowY: "visible", transform: "none", cursor: "auto", ...own.get(el),
      visibility: inherited(el, "visibility", "visible"), pointerEvents: inherited(el, "pointerEvents", "auto"),
    };
  };
  Object.defineProperty(document, "elementFromPoint", {
    value: (x: number, y: number) => {
      asked.push([x, y]);
      if (x < 0 || y < 0 || x >= VIEW.width || y >= VIEW.height) return null;
      const id = typeof hit === "function" ? hit(x, y) : hit;
      return id === null ? null : document.getElementById(id);
    },
  });
  const window = { innerWidth: VIEW.width, innerHeight: VIEW.height, scrollTo: () => void (calls.scrolls += 1) };
  const context = vm.createContext({ document, window, getComputedStyle, location: { href: "https://a.com/p" }, getSelection: () => null });
  const ask = (script: string, arg: Record<string, unknown>): unknown => JSON.parse(JSON.stringify(vm.runInContext(callScript(script, arg), context)));
  const read = () => {
    const parsed = parsePageSnapshot(ask(READ_SCRIPT, { maxChars: 1000, maxElements: 2000, replaceList: true }));
    if (!parsed.ok) throw new Error("unexpected read");
    return parsed.value.elements;
  };
  const ids = () => {
    read();
    return (vm.runInContext("__spongeElements", context) as Node[]).map((el) => el.id);
  };
  const target = (n = 1) => {
    const parsed = parseElementTarget(ask(TARGET_SCRIPT, { n, typing: false }));
    if (!parsed.ok) throw new Error("unexpected target");
    return parsed.value;
  };
  const describeElement = (n = 1) => {
    const parsed = parseElementDescription(ask(DESCRIBE_SCRIPT, { n, typing: false }));
    if (!parsed.ok) throw new Error("unexpected description");
    return parsed.value;
  };
  return { read, ids, target, describeElement, calls, asked, byId: (id: string) => document.getElementById(id) as unknown as Node };
}

const CLEAR = "opacity:0;position:absolute;z-index:1";
/** 그림 위에 놓인 투명한 칸(`i`) — Ant Design·MUI 의 모양. `y` 는 위쪽 자리. */
const field = (attrs = 'type="checkbox"', y = 10, style = CLEAR, box = `10,${String(y)},16,16`) =>
  `<label id="l" data-b="10,${String(y)},100,20"><span id="w" data-b="10,${String(y)},16,16" style="position:relative"><input id="i" ${attrs} data-b="${box}" style="${style}"><span id="d" data-b="10,${String(y)},16,16"></span></span>서울</label>`;
const FAR = 2000;

describe("투명해도 누르기를 받는 칸은 번호를 받는다 (T-2026)", () => {
  it.each([
    ['type="radio"', "input:radio", ["transparent"]],
    ['type="radio" checked', "input:radio", ["checked", "transparent"]],
    ['type="checkbox"', "input:checkbox", ["transparent"]],
    ['type="checkbox" checked', "input:checkbox", ["checked", "transparent"]],
    ['type="checkbox" role="switch"', "input:checkbox", ["unchecked", "transparent"]],
    ['type="checkbox" role="switch" checked', "input:checkbox", ["checked", "transparent"]],
  ])("A1 (T-2026) %s", (attrs, kind, states) => {
    const t = page(field(`${attrs} aria-label="서울"`), "i");
    const el = t.byId("i");
    Object.defineProperty(el, "checked", { value: attrs.endsWith(" checked") });
    expect(t.read()).toEqual([{ n: 1, kind, label: "서울", states }]);
    expect(t.asked).toEqual([[18, 18]]);
  });

  it("A1b (T-2026) 이름은 보이는 칸과 같이 label 의 글이다", () => {
    const t = page(field(), "i");
    Object.defineProperty(t.byId("i"), "labels", { value: [{ innerText: "서울" }] });
    expect(t.read()[0]!.label).toBe("서울");
  });

  it.each([["옆의 그림", "d"], ["자기 label", "l"], ["무관한 상자", "x"], ["없음", null]])("A2 (T-2026) 가운데의 맨 위가 %s 이면 나오지 않는다", (_name, hit) => {
    expect(page(`${field()}<div id="x"></div>`, hit).read()).toEqual([]);
  });

  it.each([
    ["크기 0", field(undefined, 10, CLEAR, "10,10,0,0")],
    ["7×7", field(undefined, 10, CLEAR, "10,10,7,7")],
    ["화면 왼쪽 밖", field(undefined, 10, CLEAR, "-9999,10,16,16")],
    ["visibility", field(undefined, 10, `${CLEAR};visibility:hidden`)],
    ["display", field(undefined, 10, `${CLEAR};display:none`)],
    ["pointer-events", field(undefined, 10, `${CLEAR};pointer-events:none`)],
    ["조상의 pointer-events", `<div style="pointer-events:none">${field()}</div>`],
    ["disabled", field('type="checkbox" disabled')],
    ["aria-disabled", field('type="checkbox" aria-disabled="true"')],
  ])("A3 (T-2026) %s 은 맨 위여도 나오지 않는다 — 창 밖에서도", (_name, html) => {
    expect(page(html, "i").read()).toEqual([]);
    expect(page(html.replaceAll(",10,", `,${String(FAR)},`), "i").read()).toEqual([]);
  });

  it("A3b (T-2026) 8×8 은 나온다", () => {
    expect(page(field(undefined, 10, CLEAR, "10,10,8,8"), "i").read()).toHaveLength(1);
  });

  it("A5 (T-2026) 비활성 fieldset 안의 칸은 나오지 않는다", () => {
    const t = page(`<fieldset disabled>${field()}</fieldset>`, "i");
    const el = t.byId("i");
    const matches = (el["matches"] as (s: string) => boolean).bind(el);
    el["matches"] = (selector: string) => selector === ":disabled" || matches(selector);
    expect(t.read()).toEqual([]);
  });

  it.each(['<a href="/x" S>a</a>', "<button S>a</button>", '<input type="text" S>', '<input type="file" S>', '<input type="submit" S>', "<select S></select>", "<textarea S></textarea>", '<div role="checkbox" S></div>', '<div role="switch" S></div>'])(
    "A4 PM-29 (T-2026) 다른 종류는 투명하면 여전히 나오지 않는다: %s",
    (html) => {
      for (const y of [10, FAR]) expect(page(html.replace("S", `id="i" data-b="10,${String(y)},16,16" style="${CLEAR}"`), "i").read()).toEqual([]);
    },
  );
});

/** 손수 만든 체크박스: 투명한 칸 뒤에 positioned 그림이 온다. */
const drawnOver = (y: number, drawing = `data-b="10,${String(y)},25,25" style="position:absolute"`, tag = "label") =>
  `<${tag} data-b="10,${String(y)},100,30"><input id="i" type="checkbox" data-b="10,${String(y)},20,20" style="opacity:0;position:absolute"><span id="d" ${drawing}></span></${tag}>`;

describe("창 밖의 칸은 칠하는 순서로 가린다 (T-2026)", () => {
  it("B1 (T-2026) 그림보다 위에 칠해지면 나오고, 읽는 동안 스크롤하지 않는다", () => {
    const t = page(field(undefined, FAR), "i");
    expect(t.read()).toMatchObject([{ kind: "input:checkbox", states: ["transparent"] }]);
    expect(t.calls.scrolls).toBe(0);
  });

  it("B2 (T-2026) 음수 z-index 는 나오지 않는다", () => {
    expect(page(field(undefined, FAR, "opacity:0;position:absolute;z-index:-1")).read()).toEqual([]);
  });

  it("B3 (T-2026) 뒤에 오는 그림이 가운데를 덮으면 나오지 않는다 — label 이 없어도", () => {
    expect(page(drawnOver(FAR)).read()).toEqual([]);
    expect(page(drawnOver(FAR, undefined, "div")).read()).toEqual([]);
  });

  it("B3b (T-2026) 앞에 오는 그림은 z-index 가 더 클 때만 덮는다", () => {
    const before = (z: string) => `<label data-b="10,${String(FAR)},100,30"><span data-b="10,${String(FAR)},25,25" style="position:absolute;z-index:${z}"></span><input type="checkbox" data-b="10,${String(FAR)},20,20" style="${CLEAR}"></label>`;
    expect([page(before("1")).read().length, page(before("2")).read().length]).toEqual([1, 0]);
  });

  it.each([
    ["가운데에 닿지 않음", `data-b="60,${String(FAR)},25,25" style="position:absolute"`],
    ["pointer-events 없음", `data-b="10,${String(FAR)},25,25" style="position:absolute;pointer-events:none"`],
    ["숨음", `data-b="10,${String(FAR)},25,25" style="position:absolute;visibility:hidden"`],
    ["흐름 안의 그림", `data-b="10,${String(FAR)},25,25"`],
  ])("B4 (T-2026) 누르기를 막지 않는 그림이면 나온다: %s", (_name, drawing) => {
    expect(page(drawnOver(FAR, drawing)).read()).toHaveLength(1);
  });

  it("B5 (T-2026) 접힌 상자가 자른 칸은 나오지 않는다", () => {
    expect(page(`<div data-b="0,${String(FAR)},800,0" style="overflow-x:hidden;overflow-y:hidden">${field(undefined, FAR)}</div>`).read()).toEqual([]);
  });

  it("B6 (T-2026) 안쪽 스크롤 상자에서 밀려난 칸도 칠하는 순서로 가린다", () => {
    const box = (inner: string) => page(`<div id="s" data-b="0,0,800,60" style="overflow-x:auto;overflow-y:auto">${inner}</div><p id="x"></p>`, "x").read();
    expect([box(field(undefined, 300)).length, box(drawnOver(300)).length]).toEqual([1, 0]);
  });

  it("B7 (T-2026) 창 안과 창 밖의 답이 같다", () => {
    expect([page(field(), "i").read().length, page(field(undefined, FAR)).read().length]).toEqual([1, 1]);
    expect([page(drawnOver(10), "d").read().length, page(drawnOver(FAR)).read().length]).toEqual([0, 0]);
  });
});

describe("투명하다는 것이 줄에 보인다 (T-2026)", () => {
  it("C1 PM-29 (T-2026) 다른 글을 덮은 칸은 자기 이름과 transparent 로 나오고 아래 글이 섞이지 않는다", () => {
    const t = page(`<div data-b="0,0,300,30">전체 삭제<input id="i" type="checkbox" aria-label="광고 동의" data-b="0,0,300,30" style="${CLEAR}"></div>`, "i");
    expect(t.read()).toEqual([{ n: 1, kind: "input:checkbox", label: "광고 동의", states: ["transparent"] }]);
  });

  it("C2 (T-2026) 조상이 투명한 칸은 지금처럼 나오고 transparent 만 더해진다", () => {
    for (const type of ["radio", "checkbox"]) {
      const html = (opacity: string) => page(`<div style="opacity:${opacity}"><p><input type="${type}" aria-label="a" data-b="10,10,16,16"></p></div>`).read()[0]!;
      expect(html("0")).toEqual({ ...html("1"), states: ["transparent"] });
    }
  });

  it("C3 (T-2026) 보이는 칸·반투명한 칸·투명한 조상 안의 다른 요소에는 붙지 않는다", () => {
    const t = page('<input type="radio"><input type="checkbox" style="opacity:0.5"><div style="opacity:0"><button>b</button><a href="/x">a</a></div>');
    expect(t.read().map((e) => e.states)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("C4 (T-2026) 빠지는 투명한 칸은 다른 줄을 바꾸지 않는다", () => {
    const rest = (extra: string) => page(`<button>a</button>${extra}<a href="/x">b</a>${extra}<input type="checkbox" aria-label="c">`, "x").read();
    expect(rest(field())).toEqual(rest(""));
    expect(rest(drawnOver(FAR))).toEqual(rest(""));
  });
});

const IN = `<input id="i" type="T" data-b="10,10,16,16" style="${CLEAR}">`;
const input = (type: string) => IN.replace("T", type);

describe("컨트롤 하나에 한 줄 (T-2026)", () => {
  it("D1 (T-2026) label 이 번호를 받으면 그 줄만 나온다", () => {
    expect(page('<label id="l" onclick="">a</label>', "i").ids()).toEqual(["l"]);
    expect(page(`<label id="l" onclick="">a${input("checkbox")}</label>`, "i").ids()).toEqual(["l"]);
    const beside = page(`<label id="l" onclick="">a</label><p>${input("checkbox")}</p>`, "i");
    Object.defineProperty(beside.byId("i"), "labels", { value: [beside.byId("l")] });
    expect(beside.ids()).toEqual(["l"]);
  });

  it.each([["checkbox", "checkbox"], ["switch", "checkbox"], ["radio", "radio"], ["option", "checkbox"], ["menuitem", "checkbox"], ["menuitemcheckbox", "checkbox"], ["menuitemradio", "radio"]])(
    "D2 (T-2026) role=%s 이 품은 칸은 따로 나오지 않는다",
    (role, type) => {
      expect(page(`<div id="c" role="${role}" onclick="">a<b>${input(type)}</b></div>`, "i").ids()).toEqual(["c"]);
    },
  );

  it("D2b (T-2026) 품은 쪽이 번호를 받지 않으면 칸이 나온다", () => {
    expect(page(`<div role="menuitemcheckbox">a${input("checkbox")}</div>`, "i").ids()).toEqual(["i"]);
    expect(page(`<div role="checkbox" data-b="0,0,0,0">a${input("checkbox")}</div>`, "i").ids()).toEqual(["i"]);
  });

  it.each([["checkbox", "checkbox"], ["switch", "checkbox"], ["radio", "radio"]])("D3 (T-2026) 바로 옆의 role=%s 이 따로 놓였으면 그 줄만 나온다", (role, type) => {
    const copy = `<span id="c" role="${role}" data-b="60,10,16,16">a</span>`;
    expect(page(input(type) + copy, "i").ids()).toEqual(["c"]);
    expect(page(copy + input(type), "i").ids()).toEqual(["c"]);
  });

  it.each([["checkbox", "checkbox"], ["switch", "checkbox"], ["radio", "radio"]])("D4 (T-2026) 옆의 role=%s 이 칸 밑에 깔렸으면 눌리는 칸만 나온다 — 창 밖에서도", (role, type) => {
    const html = `${input(type)}<span id="c" role="${role}" data-b="10,10,16,16">a</span>`;
    expect(page(html, "i").ids()).toEqual(["i"]);
    expect(page(html.replaceAll(",10,", `,${String(FAR)},`)).ids()).toEqual(["i"]);
  });

  it("D5 (T-2026) 다른 일을 하는 행·링크·종류가 다른 옆 컨트롤은 함께 나온다", () => {
    expect(page(`<div id="r" onclick="">a${input("checkbox")}</div>`, "i").ids()).toEqual(["r", "i"]);
    expect(page(`<a id="r" href="/x">a${input("checkbox")}</a>`, "i").ids()).toEqual(["r", "i"]);
    expect(page(`<span id="r" role="radio" data-b="60,10,16,16">a</span>${input("checkbox")}`, "i").ids()).toEqual(["r", "i"]);
  });

  it("D6 (T-2026) 나란한 라디오 셋은 문서 순서대로 셋이다", () => {
    const three = [1, 2, 3].map((n) => `<input id="i${String(n)}" type="radio" data-b="${String(n * 20)},10,16,16" style="${CLEAR}">`).join("");
    expect(page(three, (x) => `i${String(Math.floor(x / 20))}`).ids()).toEqual(["i1", "i2", "i3"]);
  });
});

describe("누르기 전 확인은 그대로다 (T-2026)", () => {
  it("E1 (T-2026) 투명한 칸은 그 칸으로 눌리고 그 칸으로 설명된다", () => {
    const t = page(field('type="radio" aria-label="서울"'), "i");
    t.read();
    expect(t.target()).toMatchObject({ ok: true, x: 18, y: 18, kind: "input:radio" });
    expect(t.describeElement()).toMatchObject({ ok: true, tag: "input", inputType: "radio", label: "서울" });
  });

  it("E2 PM-29 (T-2026) 투명한 칸이 덮은 버튼은 누르지 않고 덮은 칸을 이름 댄다", () => {
    const t = page(`<button id="b" data-b="0,0,300,30">주문 내역</button><input id="i" type="checkbox" aria-label="광고 동의" data-b="0,0,300,30" style="${CLEAR}">`, "i");
    expect(t.ids()).toEqual(["b", "i"]);
    expect(t.target(1)).toEqual({ ok: false, reason: "covered", by: { tag: "input", label: "광고 동의" } });
  });

  it("E2b PM-29 (T-2026) 투명한 링크가 덮은 투명한 칸은 나오지 않고, 그 링크도 나오지 않는다", () => {
    expect(page(`${field()}<a id="a" href="/pay" data-b="0,0,300,30" style="${CLEAR}">결제</a>`, "a").read()).toEqual([]);
  });

  it("E3 PM-29 (T-2026) 창 밖이라 나온 칸을 먼 요소가 덮으면 누르기 직전에 거절한다", () => {
    let box = FAR;
    const t = page(`<div id="bar">머리띠</div>${field(undefined, FAR)}`, "bar");
    expect(t.read()).toHaveLength(1);
    box = 10;
    t.byId("i")["getBoundingClientRect"] = () => ({ left: 10, top: box, width: 16, height: 16, right: 26, bottom: box + 16 });
    expect(t.target()).toMatchObject({ ok: false, reason: "covered", by: { tag: "div", label: "머리띠" } });
  });
});

describe("읽은 뒤 페이지가 투명한 칸을 바꿔치기하면 누르지 않는다 (T-2026)", () => {
  const listed = () => {
    const t = page(`${field('type="checkbox" aria-label="알림 받기"')}<button id="pay">결제하기</button>`, "i");
    expect(t.read().map((e) => e.label)).toEqual(["알림 받기", "결제하기"]);
    return t;
  };

  it("E4 PM-29 (T-2026) 같은 자리·같은 이름의 새 칸으로 갈아 끼우면 옛 번호로는 아무것도 눌리지 않는다", () => {
    const t = listed();
    const old = t.byId("i") as unknown as { outerHTML: string; replaceWith(node: unknown): void; cloneNode(): unknown };
    old.replaceWith(old.cloneNode());
    expect(t.describeElement()).toEqual({ ok: false, reason: "missing" });
    expect(t.target()).toEqual({ ok: false, reason: "missing" });
  });

  it("E5 PM-29 (T-2026) 칸의 이름·종류가 바뀌면 승인한 것과 다른 설명이 나온다", () => {
    const t = listed();
    const before = t.describeElement();
    const el = t.byId("i") as unknown as { setAttribute(name: string, value: string): void };
    el.setAttribute("aria-label", "결제하기");
    expect(t.describeElement()).toMatchObject({ label: "결제하기" });
    el.setAttribute("aria-label", "알림 받기");
    expect(t.describeElement()).toEqual(before);
    el.setAttribute("type", "submit");
    expect(t.describeElement()).not.toEqual(before);
  });

  it("E6 PM-29 (T-2026) 읽은 뒤 투명한 버튼이 그 자리를 덮으면 covered 이고 덮은 것을 말한다", () => {
    let top = "i";
    const t = page(`${field()}<button id="pay" style="${CLEAR}">결제하기</button>`, () => top);
    expect(t.read()).toHaveLength(1);
    top = "pay";
    expect(t.target()).toEqual({ ok: false, reason: "covered", by: { tag: "button", label: "결제하기" } });
  });
});

describe("읽는 비용 (T-2026)", () => {
  it.each([["창 안", 10], ["창 밖", FAR]])("F1 (T-2026) 칸이 4배면 페이지에 묻는 횟수도 5배 안이다 — %s", (_name, y) => {
    const cost = (count: number) => {
      const t = page(Array.from({ length: count }, () => field(undefined, y)).join(""), "i");
      t.read();
      return t.calls.styles + t.calls.boxes + t.asked.length;
    };
    expect(cost(400)).toBeLessThanOrEqual(cost(100) * 5);
  });

  it("F1b (T-2026) label 없이 한 부모 아래 나란해도 같다", () => {
    const cost = (count: number) => {
      const t = page(Array.from({ length: count }, () => `<input type="checkbox" data-b="10,${String(FAR)},16,16" style="opacity:0"><i data-b="60,0,1,1"></i>`).join(""));
      t.read();
      return t.calls.styles + t.calls.boxes;
    };
    expect(cost(400)).toBeLessThanOrEqual(cost(100) * 5);
  });

  it("F2 (T-2026) 투명한 칸이 없으면 점을 묻지 않는다", () => {
    const t = page(Array.from({ length: 1000 }, (_, i) => (i % 2 ? "<button>a</button>" : '<input type="checkbox">')).join(""));
    expect(t.read()).toHaveLength(1000);
    expect(t.asked).toEqual([]);
  });
});
