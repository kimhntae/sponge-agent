/**
 * 페이지에 넣는 고정 스크립트의 정적 검사 (spec PM-29, T-1471 design §5 R-4)와 읽기 스크립트의 요소 상태 (T-1861).
 * 실제 페이지의 포커스·스크롤 불변은 기계로 못 본다 — TC-PM-29-2.
 * 읽기 스크립트는 linkedom 문서에서 실제로 돌린다. linkedom 에는 레이아웃이 없어 보임 판정(크기·계산된 스타일)만
 * "보임"으로 덮는다 — 상태·title 읽기는 덮지 않는다. fieldset 안 요소의 `:disabled` 는 linkedom 이 계산하지 못해
 * 여기서 보지 않는다(2026-12-04 실제 Chrome 에서 확인 — T-1861 PR). 실제 사이트의 요소 줄은 TC-BROWSER-01 ⑥.
 */
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import {
  DESCRIBE_SCRIPT,
  FOCUS_SCRIPT,
  PAGE_SCRIPTS,
  READ_SCRIPT,
  SCREEN_SCRIPT,
  SETTLE_PROBE_SCRIPT,
  TARGET_SCRIPT,
  WATCH_SCRIPT,
  callScript,
  readExpression,
} from "../../../../src/adapters/tools/browser/page-scripts.js";
import { parseElementDescription, parseElementTarget, parseFocusCheck, parsePageSnapshot, parseScreenView } from "../../../../src/contracts/tools/browser.js";

describe("DESCRIBE_SCRIPT", () => {
  it("PM-29 설명 스크립트는 페이지를 바꾸는 호출을 하나도 담지 않는다", () => {
    for (const forbidden of [".focus(", ".click(", "scrollIntoView", "dispatchEvent", ".submit(", ".value ="]) {
      expect(DESCRIBE_SCRIPT, forbidden).not.toContain(forbidden);
    }
  });

  it("P0b 설명 스크립트는 누르면 뒤집히는 상태(T-2026) 말고는 요소 상태를 읽지 않는다 — 마우스만 닿아도 바뀌는 것이 행동 확인을 막지 않게", () => {
    for (const forbidden of ["aria-selected", "aria-expanded", "aria-current", "statesOf"]) {
      expect(DESCRIBE_SCRIPT, forbidden).not.toContain(forbidden);
    }
  });
});

type LinkedDocument = ReturnType<typeof parseHTML>["document"];

/** A checkbox's live `checked` value — the test tsconfig has no DOM lib, so the property is typed here. */
function setChecked(document: LinkedDocument, id: string, value: boolean): void {
  (document.getElementById(id) as unknown as { checked: boolean }).checked = value;
}

interface ReadElement {
  n: number;
  kind: string;
  label: string;
  states?: string[];
  current?: string;
  title?: string;
}

/** Runs the read script on `html`; `prepare` may change the live document first (e.g. a checkbox's property). */
function read(html: string, prepare?: (document: LinkedDocument) => void): { raw: unknown; elements: ReadElement[] } {
  const { document, window } = parseHTML(`<html><head><title>t</title></head><body>${html}</body></html>`);
  const proto = (window as unknown as { Element: { prototype: { getBoundingClientRect: () => unknown } } }).Element.prototype;
  proto.getBoundingClientRect = () => ({ width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10 });
  prepare?.(document);
  const context = vm.createContext({
    document,
    location: { href: "https://a.com/" },
    getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1" }),
  });
  const raw: unknown = vm.runInContext(callScript(READ_SCRIPT, { maxChars: 1000, maxElements: 150 }), context);
  return { raw, elements: (raw as { elements: ReadElement[] }).elements };
}

const one = (html: string, prepare?: (document: LinkedDocument) => void): ReadElement => {
  const { elements } = read(html, prepare);
  expect(elements).toHaveLength(1);
  return elements[0]!;
};

describe("READ_SCRIPT — 요소 상태 (T-1861)", () => {
  it("P0a 두 스크립트는 문법 오류 없이 읽힌다", () => {
    expect(() => new vm.Script(READ_SCRIPT)).not.toThrow();
    expect(() => new vm.Script(DESCRIBE_SCRIPT)).not.toThrow();
  });

  it("P1 aria-selected=false 는 싣지 않는다", () => {
    expect(one('<button aria-selected="false">A</button>').states).toBeUndefined();
  });

  it.each([
    ['aria-selected="true"', "selected"],
    ['aria-pressed="true"', "pressed"],
    ['aria-pressed="mixed"', "pressed-mixed"],
    ['aria-expanded="true"', "expanded"],
    ['aria-selected="TRUE"', "selected"],
  ])("P2 %s → %s", (attr, state) => {
    expect(one(`<button ${attr}>A</button>`).states).toEqual([state]);
  });

  it.each(['aria-expanded="false"', 'aria-pressed="false"', 'aria-checked="false"'])("P3 %s 는 싣지 않는다", (attr) => {
    expect(one(`<button ${attr}>A</button>`).states).toBeUndefined();
  });

  it("P4 체크박스는 지금 값(property)으로 읽는다 — 속성 없이 켠 것", () => {
    const el = one('<input type="checkbox" id="c" aria-label="동의">', (d) => setChecked(d, "c", true));
    expect(el.states).toEqual(["checked"]);
  });

  it("P5 처음 값(속성)이 켜짐이어도 지금 꺼졌으면 싣지 않는다", () => {
    const el = one('<input type="checkbox" id="c" checked aria-label="동의">', (d) => setChecked(d, "c", false));
    expect(el.states).toBeUndefined();
  });

  it.each([
    ['aria-checked="true"', "checked"],
    ['aria-checked="mixed"', "checked-mixed"],
  ])("P6 role=checkbox %s → %s", (attr, state) => {
    expect(one(`<div role="checkbox" ${attr}>모두</div>`).states).toEqual([state]);
  });

  it("P7 disabled 버튼은 disabled", () => {
    expect(one("<button disabled>B</button>").states).toEqual(["disabled"]);
  });

  it.each([
    ['aria-current="page"', "page"],
    ['aria-current="false"', undefined],
    ['aria-current=""', undefined],
  ])("P8 %s → current %s", (attr, current) => {
    expect(one(`<a href="/x" ${attr}>홈</a>`).current).toBe(current);
  });

  it("P9 title 글은 그대로 싣고, 빈 title 은 싣지 않는다 (켜진 탭·꺼진 탭 모양)", () => {
    const { elements } = read('<button title="선택됨"><span>CGV연남</span></button><button title=""><span>신촌아트레온</span></button>');
    expect(elements[0]).toMatchObject({ label: "CGV연남", title: "선택됨" });
    expect(elements[0]!.states).toBeUndefined();
    expect(elements[1]!.title).toBeUndefined();
  });

  it("P10 이름과 같은 title 은 싣지 않는다", () => {
    expect(one('<button title="검색">검색</button>').title).toBeUndefined();
    const empty = one('<button title="닫기"></button>');
    expect(empty.label).toBe("닫기");
    expect(empty.title).toBeUndefined();
  });

  it("P11 title 은 이름처럼 공백을 접고 100자에서 자른다", () => {
    const long = `가\n\n  나 ${"다".repeat(150)}`;
    const el = one(`<button title="${long}">A</button>`);
    expect(el.title).toBe(`가 나 ${"다".repeat(150)}`.slice(0, 100));
  });

  it("P12 클래스 이름·목록 밖 속성은 읽지 않는다", () => {
    expect(one('<button class="roundtab_tabTitleActive__x">A</button>').states).toBeUndefined();
    expect(one('<button aria-disabled="true">A</button>').states).toBeUndefined();
  });

  it("P13 상태가 섞인 결과도 경계 계약을 통과한다", () => {
    const { raw, elements } = read(
      '<button aria-selected="true" title="선택됨">A</button><button>B</button><a href="/x" aria-current="page">C</a><input type="radio" checked aria-label="R">',
    );
    expect(elements).toHaveLength(4);
    expect(parsePageSnapshot(raw).ok).toBe(true);
  });
});

/** One live document in one script context, so a read and a later describe share `__spongeElements`. */
function livePage(html: string) {
  const { document, window } = parseHTML(`<html><head><title>t</title></head><body>${html}</body></html>`);
  const proto = (window as unknown as { Element: { prototype: { getBoundingClientRect: () => unknown } } }).Element.prototype;
  proto.getBoundingClientRect = () => ({ width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10 });
  const context = vm.createContext({
    document,
    location: { href: "https://a.com/" },
    getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1" }),
  });
  return {
    document,
    read: (replaceList: boolean): unknown => vm.runInContext(readExpression({ maxChars: 1000, maxElements: 150, replaceList }), context),
    labelOf: (n: number): unknown => (vm.runInContext(callScript(DESCRIBE_SCRIPT, { n, typing: false }), context) as { label?: unknown }).label,
  };
}

describe("READ_SCRIPT — 번호 목록을 바꾸지 않는 읽기 (T-1864)", () => {
  function insertX(document: LinkedDocument): void {
    const x = document.createElement("button");
    x.textContent = "X";
    document.body.insertBefore(x, document.body.firstChild);
  }

  it("S1 replaceList:false 로 다시 읽어도 1번은 처음 읽은 요소다", () => {
    const page = livePage("<button>A</button><button>B</button>");
    page.read(true);
    insertX(page.document);
    page.read(false);
    expect(page.labelOf(1)).toBe("A");
  });

  it("S2 replaceList:true 로 다시 읽으면 1번은 새로 생긴 요소다", () => {
    const page = livePage("<button>A</button><button>B</button>");
    page.read(true);
    insertX(page.document);
    page.read(true);
    expect(page.labelOf(1)).toBe("X");
  });

  it("S3 모드는 읽은 결과를 바꾸지 않는다", () => {
    const page = livePage('<button aria-pressed="true">A</button><a href="https://a.com/x">L</a>본문');
    const keep = page.read(false);
    const replace = page.read(true);
    expect(keep).toEqual(replace);
    expect(parsePageSnapshot(keep).ok).toBe(true);
  });
});

/**
 * 누른 뒤 잠잠함의 두 고정 식 (T-1867 design §5 W0~W7). linkedom 문서 위에서 vm 으로 돌리되 MutationObserver 와
 * performance.now 는 손으로 기록을 넣고 시계를 미는 가짜다 — 실제 Chrome 의 관찰은 TC-BROWSER-01 ⑦.
 */
describe("WATCH_SCRIPT·SETTLE_PROBE_SCRIPT (T-1867)", () => {
  type Records = Array<{ target: unknown }>;
  class FakeObserver {
    static all: FakeObserver[] = [];
    target: unknown;
    options: Record<string, unknown> | undefined;
    disconnected = 0;
    constructor(readonly callback: (records: Records) => void) {
      FakeObserver.all.push(this);
    }
    observe(target: unknown, options: Record<string, unknown>): void {
      this.target = target;
      this.options = options;
    }
    disconnect(): void {
      this.disconnected += 1;
    }
  }

  function page() {
    FakeObserver.all = [];
    const { document } = parseHTML(`<html><head><title>t</title></head><body><p id="p">a</p></body></html>`);
    const clock = { now: 1000 };
    const context = vm.createContext({ document, MutationObserver: FakeObserver, performance: { now: () => clock.now } });
    const run = (expression: string): unknown => vm.runInContext(expression, context);
    const watch = () => run(callScript(WATCH_SCRIPT, {}));
    const probe = (stop = false) => run(callScript(SETTLE_PROBE_SCRIPT, { stop })) as { sinceStartMs: number; sinceLastMs: number; changes: number };
    const observer = (i: number) => FakeObserver.all[i]!;
    return { document, clock, watch, probe, observer, count: () => FakeObserver.all.length };
  }

  it("W0 두 식은 문법이 맞고 PAGE_SCRIPTS 에 있다", () => {
    for (const script of [WATCH_SCRIPT, SETTLE_PROBE_SCRIPT]) {
      expect(() => new vm.Script(callScript(script, {}))).not.toThrow();
      expect(PAGE_SCRIPTS).toContain(script);
    }
  });

  it("W1 관찰 시작은 { ok: true } — 문서 전체를 subtree·childList·attributes·characterData 로 본다", () => {
    const p = page();
    expect(p.watch()).toEqual({ ok: true });
    expect(p.observer(0).target).toBe(p.document.documentElement);
    expect(p.observer(0).options).toEqual({ subtree: true, childList: true, attributes: true, characterData: true });
  });

  it("W2 두 번 걸면 앞 관찰자를 끊고 새로 센다 — 살아 있는 관찰자는 하나", () => {
    const p = page();
    p.watch();
    p.observer(0).callback([{ target: p.document.getElementById("p") }]);
    p.watch();
    expect(p.count()).toBe(2);
    expect(p.observer(0).disconnected).toBe(1);
    expect(p.observer(1).disconnected).toBe(0);
    expect(p.probe().changes).toBe(0);
  });

  it("W3 <head> 안 변화는 세지 않고 마지막 변화 시각도 바꾸지 않는다", () => {
    const p = page();
    p.watch();
    p.clock.now += 100;
    p.observer(0).callback([{ target: p.document.head }, { target: p.document.querySelector("title") }]);
    p.clock.now += 100;
    p.observer(0).callback([{ target: p.document.getElementById("p") }]);
    p.clock.now += 50;
    expect(p.probe()).toEqual({ sinceStartMs: 250, sinceLastMs: 50, changes: 1 });
  });

  it("W4 변화가 없으면 마지막 변화 시각은 시작 시각이다", () => {
    const p = page();
    p.watch();
    p.clock.now += 500;
    expect(p.probe()).toEqual({ sinceStartMs: 500, sinceLastMs: 500, changes: 0 });
  });

  it("W5 40ms 에 변화, 300ms 에 물음 → 300·260·1", () => {
    const p = page();
    p.watch();
    p.clock.now += 40;
    p.observer(0).callback([{ target: p.document.body }]);
    p.clock.now += 260;
    expect(p.probe()).toEqual({ sinceStartMs: 300, sinceLastMs: 260, changes: 1 });
  });

  it("W6 stop 물음은 같은 세 숫자를 주고 관찰자를 끊는다", () => {
    const p = page();
    p.watch();
    p.clock.now += 120;
    expect(p.probe(true)).toEqual({ sinceStartMs: 120, sinceLastMs: 120, changes: 0 });
    expect(p.observer(0).disconnected).toBe(1);
  });

  it("W7 두 식은 페이지 타이머를 쓰지 않고 페이지를 바꾸는 호출도 없다", () => {
    const forbidden = ["setTimeout", "setInterval", "requestAnimationFrame", "await", "new Promise", ".focus(", ".click(", "scrollIntoView", "dispatchEvent", ".submit(", ".value ="];
    for (const script of [WATCH_SCRIPT, SETTLE_PROBE_SCRIPT]) {
      for (const word of forbidden) expect(script, word).not.toContain(word);
    }
  });
});

describe("누르기 감시 — 눌림이 닿았는지, 요소가 그대로인지 (T-1980)", () => {
  type Press = { arrived: boolean; same: boolean };
  interface Listener {
    kind: string;
    run: (event: unknown) => void;
    options: unknown;
  }
  class QuietObserver {
    observe(): void {}
    disconnect(): void {}
  }

  function page() {
    const { document } = parseHTML(
      `<html><body><button id="b" aria-expanded="false">Size</button><input id="c" type="checkbox"><p id="t">4 searches</p></body></html>`,
    );
    const listeners: Listener[] = [];
    const context = vm.createContext({
      document,
      MutationObserver: QuietObserver,
      performance: { now: () => 0 },
      addEventListener: (kind: string, run: Listener["run"], options: unknown) => void listeners.push({ kind, run, options }),
      removeEventListener: (kind: string, run: Listener["run"]) => {
        const at = listeners.findIndex((l) => l.kind === kind && l.run === run);
        if (at >= 0) listeners.splice(at, 1);
      },
      __spongeElements: [document.getElementById("b"), document.getElementById("c")],
    });
    const watch = (n?: number, by?: string) =>
      vm.runInContext(callScript(WATCH_SCRIPT, n === undefined ? {} : { n, ...(by === undefined ? {} : { by }) }), context);
    const ask = (stop = false) => (vm.runInContext(callScript(SETTLE_PROBE_SCRIPT, { stop }), context) as { press?: Press }).press;
    const fire = (kind: string, isTrusted = true) => {
      const event = { isTrusted, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
      for (const l of [...listeners]) if (l.kind === kind) l.run(event);
      return event;
    };
    return { el: (id: string) => document.getElementById(id)!, listeners, watch, ask, fire };
  }

  it("W1 이벤트가 없으면 닿지 않음 · 요소 번호 없이 걸면 눌림을 답하지 않고 듣지도 않는다", () => {
    const p = page();
    p.watch(1);
    expect(p.ask()).toEqual({ arrived: false, same: true });
    p.watch();
    expect(p.ask()).toBeUndefined();
    expect(p.listeners).toHaveLength(0);
  });

  it("W2 페이지가 스스로 만든 click 은 닿은 것으로 치지 않는다", () => {
    const p = page();
    p.watch(1);
    p.fire("click", false);
    expect(p.ask()?.arrived).toBe(false);
  });

  it.each(["pointerdown", "mousedown", "click"])("W3 진짜 %s 하나만 와도 닿음이다", (kind) => {
    const p = page();
    p.watch(1);
    p.fire(kind);
    expect(p.ask()?.arrived).toBe(true);
  });

  it("W4 요소보다 먼저 받는 자리(window 의 capture)에 건다", () => {
    const p = page();
    p.watch(1);
    expect(p.listeners.map((l) => l.kind)).toEqual(["pointerdown", "mousedown", "click"]);
    for (const l of p.listeners) expect(l.options).toMatchObject({ capture: true });
  });

  it("W5 선언 상태·글자·체크가 바뀌면 그대로가 아니다", () => {
    const changes: Array<[number, (p: ReturnType<typeof page>) => void]> = [
      [1, (p) => p.el("b").setAttribute("aria-expanded", "true")],
      [1, (p) => void (p.el("b").textContent = "Size: L")],
      [2, (p) => void ((p.el("c") as unknown as { checked: boolean }).checked = true)],
    ];
    for (const [n, change] of changes) {
      const p = page();
      p.watch(n);
      expect(p.ask()?.same).toBe(true);
      change(p);
      expect(p.ask()?.same).toBe(false);
    }
  });

  it("W6 다른 곳의 글만 바뀌면 그대로다", () => {
    const p = page();
    p.watch(1);
    p.el("t").textContent = "5 searches";
    expect(p.ask()?.same).toBe(true);
  });

  it("W7 요소가 문서에서 사라지면 그대로라고 하지 않는다", () => {
    const p = page();
    p.watch(1);
    p.el("b").remove();
    expect(p.ask()?.same).toBe(false);
  });

  it("W8 다시 걸면 앞 누르기의 도착이 남지 않고, 끝나면 리스너가 모두 떼어진다", () => {
    const p = page();
    p.watch(1);
    p.fire("click");
    p.watch(1);
    expect(p.listeners).toHaveLength(3);
    expect(p.ask(true)).toEqual({ arrived: false, same: true });
    expect(p.listeners).toHaveLength(0);
  });

  const KEYS = ["keydown", "keypress", "keyup", "submit"];
  const MOUSE = ["pointerdown", "mousedown", "click"];

  it.each(KEYS)("T-2006 W1 Enter 감시는 진짜 %s 하나만 와도 닿음이고, 페이지가 만든 것은 치지 않는다", (kind) => {
    const p = page();
    p.watch(1, "key");
    expect(p.ask()).toEqual({ arrived: false, same: true });
    p.fire(kind, false);
    expect(p.ask()?.arrived).toBe(false);
    const event = p.fire(kind);
    expect(p.ask()?.arrived).toBe(true);
    for (const stop of [event.preventDefault, event.stopPropagation, event.stopImmediatePropagation]) expect(stop).not.toHaveBeenCalled();
  });

  it("T-2006 W3·W4·W6 네 종류를 window 의 capture 에 걸고, 바꿔 걸면 나중 것만, 끝나면 하나도 남지 않는다", () => {
    const p = page();
    p.watch(1, "key");
    expect(p.listeners.map((l) => l.kind)).toEqual(KEYS);
    for (const l of p.listeners) expect(l.options).toMatchObject({ capture: true });
    p.fire("keydown");
    p.watch(1);
    expect(p.listeners.map((l) => l.kind)).toEqual(MOUSE);
    expect(p.ask()?.arrived).toBe(false);
    p.watch(1, "key");
    expect(p.listeners.map((l) => l.kind)).toEqual(KEYS);
    p.ask(true);
    expect(p.listeners).toHaveLength(0);
  });

  it.each([undefined, "mouse"])("T-2006 W5 누르기 감시(by %s)는 키 이벤트를 듣지 않는다", (by) => {
    const p = page();
    p.watch(1, by);
    for (const kind of KEYS) p.fire(kind);
    expect(p.ask()?.arrived).toBe(false);
    expect(p.listeners.map((l) => l.kind)).toEqual(MOUSE);
  });

  it("W9 이벤트를 막거나 끊지 않는다", () => {
    const p = page();
    p.watch(1);
    const event = p.fire("click");
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();
    expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
  });
});

/** A box the stubs hand out — the test tsconfig has no DOM lib. */
interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}
const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, width, height });

interface TargetPage {
  /** The element list the last read kept (ids, in order). */
  list: string[];
  /** Per id: the element's box and its line boxes (default: a 10px box alone). */
  boxes: Record<string, { rect: Box; lines?: Box[] }>;
  /** What is on top at a point: an id, or null when the point is outside the window. */
  hit: (x: number, y: number) => string | null;
}

/**
 * Runs the target script on `html` (T-1875). linkedom has no layout, so the boxes, the scroll and `elementFromPoint` are
 * the test's: `hit` decides what is on top at each point. Every point asked is kept in `asked`.
 */
function target(html: string, page: TargetPage, opts: { n: number; typing: boolean; at?: [number, number] }, prepare?: (document: LinkedDocument) => void) {
  const { document, window } = parseHTML(`<html><head><title>t</title></head><body>${html}</body></html>`);
  prepare?.(document);
  const moves: string[] = [];
  const proto = (window as unknown as { Element: { prototype: Record<string, unknown> } }).Element.prototype;
  const shape = (el: { id: string }) => page.boxes[el.id] ?? { rect: box(0, 0, 10, 10) };
  proto["getBoundingClientRect"] = function (this: { id: string }) {
    const r = shape(this).rect;
    return { ...r, right: r.left + r.width, bottom: r.top + r.height };
  };
  proto["getClientRects"] = function (this: { id: string }) {
    const s = shape(this);
    return s.lines ?? [s.rect];
  };
  proto["scrollIntoView"] = () => void moves.push("scrollIntoView");
  proto["focus"] = () => void moves.push("focus");
  const asked: Array<[number, number]> = [];
  (document as unknown as Record<string, unknown>)["elementFromPoint"] = (x: number, y: number) => {
    asked.push([x, y]);
    const id = page.hit(x, y);
    return id === null ? null : document.getElementById(id);
  };
  const context = vm.createContext({
    document,
    location: { href: "https://a.com/" },
    getSelection: () => ({ removeAllRanges: () => undefined, addRange: () => undefined }),
    __spongeElements: page.list.map((id) => document.getElementById(id)),
  });
  const raw: unknown = vm.runInContext(callScript(TARGET_SCRIPT, opts), context);
  return { raw, asked, moves, hitAt: (x: number, y: number) => page.hit(x, y), document };
}

const click = { n: 1, typing: false };
/** N (id `n`) itself or inside it, as `contains` reads it. */
const inside = (document: LinkedDocument, id: string | null): boolean =>
  id !== null && (document.getElementById("n") as unknown as { contains: (o: unknown) => boolean }).contains(document.getElementById(id));

describe("TARGET_SCRIPT — 덮인 요소 (T-1875)", () => {
  it("P0 스크립트는 문법 오류 없이 읽힌다", () => {
    expect(() => new vm.Script(TARGET_SCRIPT)).not.toThrow();
  });

  it("P1 가운데의 맨 위가 N 이면 사각형 가운데를 돌려준다", () => {
    const { raw } = target('<button id="n">예매</button>', { list: ["n"], boxes: { n: { rect: box(100, 200, 40, 20) } }, hit: () => "n" }, click);
    expect(raw).toEqual({ ok: true, x: 120, y: 210, kind: "button" });
  });

  it("P2 가운데의 맨 위가 N 의 자식이면 누른다", () => {
    const { raw } = target('<button id="n"><span id="s">예매</span></button>', { list: ["n"], boxes: { n: { rect: box(0, 0, 40, 20) } }, hit: () => "s" }, click);
    expect(raw).toMatchObject({ ok: true, x: 20, y: 10 });
  });

  it("P3 글 없는 배경 div 가 덮으면 covered — 이름은 태그이고 kindOf 의 clickable 이 아니다", () => {
    const { raw } = target('<button id="n">예매</button><div id="bg"></div>', { list: ["n"], boxes: {}, hit: () => "bg" }, click);
    expect(raw).toEqual({ ok: false, reason: "covered", by: { tag: "div", label: "" } });
    expect(JSON.stringify(raw)).not.toContain("clickable");
    expect(parseElementTarget(raw).ok).toBe(true);
  });

  it("P4 role=dialog 팝업이 덮으면 태그·role·이름을 준다", () => {
    const { raw } = target('<button id="n">예매</button><div id="pop" role="dialog">오늘은 그만 보기 닫기</div>', { list: ["n"], boxes: {}, hit: () => "pop" }, click);
    expect(raw).toEqual({ ok: false, reason: "covered", by: { tag: "div", role: "dialog", label: "오늘은 그만 보기 닫기" } });
  });

  it("P5 N 밖의 label for=N 이 덮어도 누르지 않는다 (D2)", () => {
    const { raw } = target('<input id="n" type="checkbox"><label id="l" for="n">동의</label>', { list: ["n"], boxes: {}, hit: () => "l" }, click);
    expect(raw).toMatchObject({ ok: false, reason: "covered", by: { tag: "label" } });
  });

  it("P5b 덮은 요소의 이름은 100자 이하이고 입력칸 값을 읽지 않는다", () => {
    const long = "가".repeat(150);
    const a = target(`<button id="n">예매</button><div id="pop">${long}</div>`, { list: ["n"], boxes: {}, hit: () => "pop" }, click);
    expect((a.raw as { by: { label: string } }).by.label.length).toBeLessThanOrEqual(100);
    const b = target('<button id="n">예매</button><input id="f" value="비밀값">', { list: ["n"], boxes: {}, hit: () => "f" }, click);
    expect(JSON.stringify(b.raw)).not.toContain("비밀값");
    expect(b.raw).toMatchObject({ ok: false, reason: "covered", by: { tag: "input" } });
  });

  it("P6 모든 점이 화면 밖(null)이면 덮임이 아니라 hidden", () => {
    const { raw } = target('<a id="n" href="/x">본문으로</a>', { list: ["n"], boxes: { n: { rect: box(0, 0, 40, 20) } }, hit: () => null }, click);
    expect(raw).toEqual({ ok: false, reason: "hidden" });
  });

  it("P7 가운데가 null 이어도 조각 점의 맨 위가 N 이면 그 점을 돌려준다", () => {
    const lines = [box(0, 0, 40, 10), box(0, 30, 20, 10)];
    const { raw } = target('<a id="n" href="/x">두 줄</a>', { list: ["n"], boxes: { n: { rect: box(0, 0, 40, 40), lines } }, hit: (_x, y) => (y === 20 ? null : "n") }, click);
    expect(raw).toMatchObject({ ok: true, x: 20, y: 5 });
  });

  it("P8 타이핑은 맨 위가 다른 요소여도 지금 결과 그대로다", () => {
    const { raw, asked } = target('<input id="n" type="search"><div id="bg"></div>', { list: ["n"], boxes: { n: { rect: box(0, 0, 40, 20) } }, hit: () => "bg" }, { n: 1, typing: true });
    expect(raw).toEqual({ ok: true, x: 20, y: 10, kind: "input:search" });
    expect(asked).toEqual([]);
  });

  it("P9 돌려준 좌표는 확인한 점이다 — 그 점의 맨 위는 N 이나 그 안쪽", () => {
    const cases: TargetPage[] = [
      { list: ["n"], boxes: { n: { rect: box(100, 200, 40, 20) } }, hit: () => "s" },
      { list: ["n"], boxes: { n: { rect: box(0, 0, 40, 40), lines: [box(0, 0, 40, 10), box(0, 30, 20, 10)] } }, hit: (_x, y) => (y === 20 ? "p" : "n") },
    ];
    for (const page of cases) {
      const run = target('<p id="p"><a id="n" href="/x"><span id="s">링크</span></a></p>', page, click);
      const point = run.raw as { ok: boolean; x: number; y: number };
      expect(point.ok).toBe(true);
      expect(inside(run.document, run.hitAt(point.x, point.y))).toBe(true);
      expect(run.asked.at(-1)).toEqual([point.x, point.y]);
    }
  });

  it("P10 두 줄 링크: 가운데의 맨 위가 조상 p 면 첫 조각 가운데를 돌려준다", () => {
    const lines = [box(300, 0, 100, 10), box(0, 30, 60, 10)];
    const { raw } = target('<p id="p">앞 글 <a id="n" href="/x">두 줄 링크</a> 뒤 글</p>', {
      list: ["n"],
      boxes: { n: { rect: box(0, 0, 400, 40), lines } },
      hit: (x, y) => (x === 200 && y === 20 ? "p" : "n"),
    }, click);
    expect(raw).toMatchObject({ ok: true, x: 350, y: 5 });
  });

  it("P11 1px 미만 조각은 후보가 아니다", () => {
    const lines = [box(0, 0, 0.5, 10), box(0, 30, 60, 10)];
    const { raw, asked } = target('<p id="p"><a id="n" href="/x">링크</a></p>', {
      list: ["n"],
      boxes: { n: { rect: box(0, 0, 60, 40), lines } },
      hit: (x, y) => (x === 30 && y === 20 ? "p" : "n"),
    }, click);
    expect(raw).toMatchObject({ ok: true, x: 30, y: 35 });
    expect(asked).not.toContainEqual([0.25, 5]);
  });

  it("P12 어느 점도 N 이 아니면 by 는 가운데 점의 맨 위 요소다", () => {
    const lines = [box(0, 0, 40, 10), box(0, 30, 20, 10)];
    const { raw } = target('<a id="n" href="/x">링크</a><div id="A">팝업 A</div><div id="B">팝업 B</div>', {
      list: ["n"],
      boxes: { n: { rect: box(0, 0, 40, 40), lines } },
      hit: (_x, y) => (y === 20 ? "A" : "B"),
    }, click);
    expect(raw).toMatchObject({ ok: false, reason: "covered", by: { tag: "div", label: "팝업 A" } });
  });

  it("P13 기존 사유는 지금 결과 그대로다", () => {
    const page = (list: string[]): TargetPage => ({ list, boxes: { z: { rect: box(0, 0, 0, 0) } }, hit: () => "n" });
    expect(target('<button id="n">x</button>', page([]), click).raw).toEqual({ ok: false, reason: "missing" });
    expect(target('<input id="n" type="password">', page(["n"]), click).raw).toEqual({ ok: false, reason: "secret" });
    expect(target('<button id="n">x</button>', page(["n"]), { n: 1, typing: true }).raw).toEqual({ ok: false, reason: "not-typable" });
    expect(target('<button id="z">x</button>', page(["z"]), click).raw).toEqual({ ok: false, reason: "hidden" });
  });
});

/** Frame tags: another document is shown in the element's box (T-1989). */
const FRAME_TAGS = ["iframe", "frame", "object", "embed", "fencedframe"];

describe("TARGET_SCRIPT — 누를 자리의 프레임 (T-1989)", () => {
  const boxes = { n: { rect: box(0, 0, 40, 20) } };

  it("F6 N 안의 프레임이 맨 위면 누를 점이 없고 사유는 frame 이다", () => {
    for (const tag of FRAME_TAGS) {
      const { raw } = target(`<a id="n" href="/x"><div><${tag} id="f"></${tag}></div></a>`, { list: ["n"], boxes, hit: () => "f" }, click);
      expect(raw, tag).toEqual({ ok: false, reason: "frame", by: { tag, label: "" } });
      expect(parseElementTarget(raw).ok, tag).toBe(true);
    }
  });

  it("F7 N 자신이 프레임이어도 누르지 않는다", () => {
    const { raw } = target('<iframe id="n" onclick="x()"></iframe>', { list: ["n"], boxes, hit: () => "n" }, click);
    expect(raw).toMatchObject({ ok: false, reason: "frame" });
  });

  it("F8 태그 이름이 소문자로 나오는 문서에서도 알아본다", () => {
    const page: TargetPage = { list: ["n"], boxes, hit: () => "f" };
    const { raw } = target('<a id="n" href="/x"><iframe id="f"></iframe></a>', page, click, (document) => {
      Object.defineProperty(document.getElementById("f"), "tagName", { value: "iframe" });
    });
    expect(raw).toMatchObject({ ok: false, reason: "frame" });
  });

  it("F9 가운데는 프레임이고 다른 점이 N 이면 그 점을 쓴다", () => {
    const page: TargetPage = { list: ["n"], boxes: { n: { rect: box(0, 0, 40, 40), lines: [box(0, 10, 40, 20), box(0, 30, 20, 10)] } }, hit: (_x, y) => (y === 20 ? "f" : "n") };
    expect(target('<a id="n" href="/x"><iframe id="f"></iframe>글</a>', page, click).raw).toMatchObject({ ok: true, x: 10, y: 35 });
  });

  it("F10 아이콘·그림 같은 보통 자식은 지금처럼 눌린다", () => {
    for (const tag of ["span", "img", "svg", "video", "canvas"]) {
      const { raw } = target(`<button id="n"><${tag} id="i"></${tag}></button>`, { list: ["n"], boxes, hit: () => "i" }, click);
      expect(raw, tag).toEqual({ ok: true, x: 20, y: 10, kind: "button" });
    }
  });

  it("F11 N 밖의 프레임이 덮으면 지금처럼 covered 다", () => {
    const { raw } = target('<a id="n" href="/x">글</a><iframe id="f"></iframe>', { list: ["n"], boxes, hit: () => "f" }, click);
    expect(raw).toEqual({ ok: false, reason: "covered", by: { tag: "iframe", label: "" } });
  });
});

describe("TARGET_SCRIPT — 버튼을 내리기 직전의 한 점 (T-1994)", () => {
  const boxes = { n: { rect: box(0, 0, 40, 20) } };
  const at: [number, number] = [7, 9];
  const recheck = { n: 1, typing: false, at };
  const BUTTON_N = '<button id="n"><svg id="i"></svg><span id="s"><b id="b">열기</b></span></button>';

  it("A1·A2 그 점의 맨 위가 N 이거나 N 안의 아이콘·글자면 통과하고 물은 점을 그대로 돌려준다", () => {
    for (const top of ["n", "i", "s", "b"]) {
      expect(target(BUTTON_N, { list: ["n"], boxes, hit: () => top }, recheck).raw, top).toEqual({ ok: true, x: 7, y: 9, kind: "button" });
    }
  });

  it("A3 label 로 감싼 칸과 칸을 감싼 label 은 제 자리에서 통과한다", () => {
    const field = target('<label>동의 <input id="n" type="checkbox"></label>', { list: ["n"], boxes, hit: () => "n" }, recheck);
    expect(field.raw).toMatchObject({ ok: true });
    const label = target('<label id="n" onclick="x()"><input id="c" type="checkbox"><span id="s">동의</span></label>', { list: ["n"], boxes, hit: () => "c" }, recheck);
    expect(label.raw).toMatchObject({ ok: true });
  });

  it("A4 맨 위가 N 밖이면 covered 이고 그 요소를 이름 댄다 — 조상과 이어진 label 도", () => {
    const html = '<p id="p"><button id="n">열기</button></p><button id="pay">결제</button><div id="bg"></div><label id="l" for="n">동의</label>';
    const cases: Array<[string, Record<string, unknown>]> = [
      ["pay", { tag: "button", label: "결제" }],
      ["bg", { tag: "div", label: "" }],
      ["p", { tag: "p" }],
      ["l", { tag: "label", label: "동의" }],
    ];
    for (const [top, by] of cases) {
      const { raw } = target(html, { list: ["n"], boxes, hit: () => top }, recheck);
      expect(raw, top).toMatchObject({ ok: false, reason: "covered", by });
      expect(parseElementTarget(raw).ok, top).toBe(true);
    }
  });

  it("A5 그 점만 덮였고 다른 점은 비었어도 옮겨 가지 않는다", () => {
    const page: TargetPage = { list: ["n"], boxes, hit: (x, y) => (x === 7 && y === 9 ? "bg" : "n") };
    expect(target('<button id="n">열기</button><div id="bg"></div>', page, recheck).raw).toMatchObject({ ok: false, reason: "covered" });
  });

  it("A6 스크롤도 포커스도 하지 않고 그 점 하나만 묻는다", () => {
    for (const top of ["n", "bg"]) {
      const { asked, moves } = target('<button id="n">열기</button><div id="bg"></div>', { list: ["n"], boxes, hit: () => top }, recheck);
      expect(moves, top).toEqual([]);
      expect(asked, top).toEqual([at]);
    }
    expect(target(BUTTON_N, { list: ["n"], boxes, hit: () => "n" }, click).moves).toEqual(["scrollIntoView"]);
  });

  it("A7 화면 밖이거나 번호가 없거나 N 이 문서에서 빠졌으면 통과하지 않는다", () => {
    const outside = target(BUTTON_N, { list: ["n"], boxes, hit: () => null }, recheck).raw;
    const unnumbered = target(BUTTON_N, { list: [], boxes, hit: () => "n" }, recheck).raw;
    const replaced = target('<button id="n">열기</button><button id="new">삭제</button>', { list: ["n"], boxes, hit: () => "new" }, recheck, (document) => {
      const n = document.getElementById("n")!;
      Object.defineProperty(n, "isConnected", { value: false });
    }).raw;
    for (const raw of [outside, unnumbered, replaced]) {
      expect(raw).toMatchObject({ ok: false });
      expect(parseElementTarget(raw).ok).toBe(true);
    }
  });

  it("A8 좌표 0 은 '없음'이 아니다", () => {
    const { raw, asked } = target(BUTTON_N, { list: ["n"], boxes, hit: () => "n" }, { ...recheck, at: [0, 0] });
    expect(raw).toMatchObject({ ok: true, x: 0, y: 0 });
    expect(asked).toEqual([[0, 0]]);
  });
});

describe("DESCRIBE_SCRIPT — 보이든 안 보이든 요소가 담은 내용 (T-1994)", () => {
  /** `shown` stands in for `innerText`: linkedom has no layout, so what shows is the test's. */
  function describeN(html: string, shown?: string, prepare?: (document: LinkedDocument) => void) {
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    prepare?.(document);
    const n = document.getElementById("n")!;
    if (shown !== undefined) Object.defineProperty(n, "innerText", { value: shown });
    const raw: unknown = vm.runInContext(callScript(DESCRIBE_SCRIPT, { n: 1, typing: false }), vm.createContext({ document, location: { href: "https://a.com/" }, __spongeElements: [n] }));
    const parsed = parseElementDescription(JSON.parse(JSON.stringify(raw)));
    if (!parsed.ok) throw new Error("the describe script answered an unexpected shape");
    return parsed.value as { ok: boolean; label?: string; content?: string };
  }
  const MENU = '<div id="n" role="menuitem">메뉴<ul><li>하나</li></ul></div>';

  it("N1 안에 있던 글이 보이게 되기만 하면 글은 달라도 내용은 같다", () => {
    const before = describeN(MENU, "메뉴");
    const after = describeN(MENU, "메뉴 하나");
    expect(after.label).not.toBe(before.label);
    expect(before.content).toBeDefined();
    expect(after.content).toBe(before.content);
  });

  it("N2·N3 안쪽 글이나 이름표가 되는 속성이 바뀌면 보이는 글과 상관없이 내용이 다르다", () => {
    const before = describeN('<button id="n" aria-label="가" title="나"><img alt="다"><i>숨음</i>열기</button>', "열기");
    for (const html of [
      '<button id="n" aria-label="가" title="나"><img alt="다"><i>숨음</i>결제</button>',
      '<button id="n" aria-label="가" title="나"><img alt="다"><i>숨음</i>열기 및 결제</button>',
      '<button id="n" aria-label="가" title="나"><img alt="다"><i>바뀜</i>열기</button>',
      '<button id="n" aria-label="결제" title="나"><img alt="다"><i>숨음</i>열기</button>',
      '<button id="n" aria-label="가" title="결제"><img alt="다"><i>숨음</i>열기</button>',
      '<button id="n" aria-label="가" title="나"><img alt="결제"><i>숨음</i>열기</button>',
    ]) {
      expect(describeN(html, "열기").content, html).not.toBe(before.content);
    }
  });

  it("N4 누르기 입력칸의 value 와 이어진 label 의 글이 바뀌면 이름표도 내용도 다르다", () => {
    for (const type of ["submit", "button"]) {
      const before = describeN(`<input id="n" type="${type}" value="열기">`);
      const after = describeN(`<input id="n" type="${type}" value="결제">`);
      expect([before.label, after.label], type).toEqual(["열기", "결제"]);
      expect(after.content, type).not.toBe(before.content);
    }
    const labelled = (text: string) =>
      describeN('<input id="n" type="checkbox">', undefined, (document) => {
        Object.defineProperty(document.getElementById("n"), "labels", { value: [{ innerText: text, textContent: text }] });
      });
    expect(labelled("동의").label).toBe("동의");
    expect(labelled("결제 동의").content).not.toBe(labelled("동의").content);
  });

  it("N5 입력칸의 값은 싣지 않는다 — 요소 자신이든 안에 들었든", () => {
    for (const html of [
      '<input id="n" type="password" value="비밀값">',
      '<input id="n" type="text" value="비밀값">',
      '<textarea id="n">비밀값</textarea>',
      '<label id="n">이름 <input type="text" value="비밀값"><input type="password" value="비밀값"></label>',
    ]) {
      expect(describeN(html, "").content ?? "", html).not.toContain("비밀값");
    }
  });

  it("N6 너무 긴 내용은 자르지 않고 뺀다", () => {
    expect(describeN(`<button id="n">${"가".repeat(19_000)}</button>`, "열기").content).toContain("가".repeat(19_000));
    expect(describeN(`<button id="n">${"가".repeat(20_001)}</button>`, "열기").content).toBeUndefined();
  });

  it("N7 내용은 선택 칸이고 글자가 아니면 거절한다", () => {
    const base = { ok: true, tag: "button", kind: "button", label: "열기", pageUrl: "https://a.com/" };
    expect(parseElementDescription(base).ok).toBe(true);
    expect(parseElementDescription({ ...base, content: "열기" }).ok).toBe(true);
    expect(parseElementDescription({ ...base, content: 3 }).ok).toBe(false);
  });
});

describe("포커스가 앉은 곳 (T-1989)", () => {
  type Focus = Record<string, unknown>;
  const el = (tagName: string, more: Focus = {}): Focus => ({ tagName, tabIndex: -1, isContentEditable: false, hasAttribute: () => false, getAttribute: () => null, innerText: "", ...more });
  const open = (inner: Focus): Focus => el("X-BOX", { shadowRoot: { activeElement: inner } });

  /** Both checks on the same focus: the typing branch of the target script, and the script asked right before Enter. */
  function check(html: string, active: (n: unknown, document: LinkedDocument) => unknown): unknown[] {
    const page: TargetPage = { list: ["n"], boxes: { n: { rect: box(0, 0, 40, 20) } }, hit: () => "n" };
    const place = (document: LinkedDocument) => {
      Object.defineProperty(document, "activeElement", { value: active(document.getElementById("n"), document) });
    };
    const typed = target(html, page, { n: 1, typing: true }, place).raw;
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    place(document);
    const asked: unknown = vm.runInContext(callScript(FOCUS_SCRIPT, { n: 1 }), vm.createContext({ document, __spongeElements: [document.getElementById("n")] }));
    expect(parseFocusCheck(asked).ok).toBe(true);
    return [typed, asked];
  }
  const INPUT = '<input id="n">';

  it("F22 N·다른 입력칸·버튼·본문·편집 칸·열린 shadow 안 입력칸은 통과한다", () => {
    const cases: Array<[string, string, (n: unknown, document: LinkedDocument) => unknown]> = [
      ["N", INPUT, (n) => n],
      ["다른 입력칸", INPUT, () => el("INPUT", { tabIndex: 0 })],
      ["버튼", INPUT, () => el("BUTTON", { tabIndex: 0 })],
      ["본문", INPUT, (_n, document) => document.body],
      ["편집 칸", INPUT, () => el("DIV", { isContentEditable: true })],
      ["열린 shadow 안 입력칸", INPUT, () => open(el("INPUT", { tabIndex: 0 }))],
      ["tabindex=-1 을 단 요소", INPUT, () => el("DIV", { hasAttribute: () => true })],
    ];
    for (const [name, html, active] of cases) {
      const [typed, asked] = check(html, active);
      expect(typed, name).toMatchObject({ ok: true });
      expect(asked, name).toEqual({ ok: true });
    }
  });

  it("F24 프레임·열린 shadow 안 프레임·안을 볼 수 없는 호스트면 거절한다", () => {
    const cases: Array<[string, Focus, string]> = [
      ...FRAME_TAGS.map((tag): [string, Focus, string] => [tag, el(tag.toUpperCase(), { tabIndex: 0 }), tag]),
      ["열린 shadow 안 프레임", open(el("IFRAME", { tabIndex: 0 })), "iframe"],
      ["안을 볼 수 없는 호스트", el("X-BOX"), "x-box"],
    ];
    for (const [name, active, tag] of cases) {
      for (const raw of check(INPUT, () => active)) expect(raw, name).toEqual({ ok: false, reason: "frame", by: { tag, label: "" } });
    }
  });

  it("F24b 포커스를 묻는 스크립트는 페이지를 바꾸지 않고 목록에 있다", () => {
    expect(PAGE_SCRIPTS).toContain(FOCUS_SCRIPT);
    for (const forbidden of [".focus(", ".click(", "scrollIntoView", "dispatchEvent", ".submit(", ".value ="]) {
      expect(FOCUS_SCRIPT, forbidden).not.toContain(forbidden);
    }
  });
});

describe("포커스를 쥔 칸 — 로그인한 창의 치기 (T-2003)", () => {
  type Live = Record<string, unknown> & { outerHTML: string };
  /** linkedom knows neither the focus, `tabIndex`, `isContentEditable` nor the selection, so the test says them. */
  interface Scene {
    /** The element with the focus, or null. Default: `#n`. */
    active?: (document: LinkedDocument) => unknown;
    /** Ids of the last read's list. Default: `n`. */
    list?: string[];
    /** Where the selection stands; absent: none. */
    selected?: (document: LinkedDocument) => unknown;
    labels?: Record<string, string>;
    prepare?: (document: LinkedDocument) => void;
  }
  function scene(html: string, over: Scene = {}) {
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    for (const el of document.querySelectorAll("[contenteditable]") as unknown as object[]) Object.defineProperty(el, "isContentEditable", { value: true });
    for (const el of document.querySelectorAll("input, textarea, button") as unknown as object[]) Object.defineProperty(el, "tabIndex", { value: 0 });
    for (const [id, label] of Object.entries(over.labels ?? {})) {
      Object.defineProperty(document.getElementById(id), "labels", { value: [document.getElementById(label)] });
    }
    const list = (over.list ?? ["n"]).map((id) => document.getElementById(id));
    over.prepare?.(document);
    Object.defineProperty(document, "activeElement", { value: over.active ? over.active(document) : list[0] });
    const at = over.selected?.(document);
    const getSelection = () => ({ rangeCount: at ? 1 : 0, anchorNode: at ?? null, focusNode: at ?? null });
    const context = vm.createContext({ document, location: { href: "https://a.com/" }, getSelection, __spongeElements: list });
    const ask = (script: string, arg: Record<string, unknown>): unknown => JSON.parse(JSON.stringify(vm.runInContext(callScript(script, arg), context)));
    const focus = () => {
      const parsed = parseFocusCheck(ask(FOCUS_SCRIPT, { n: 1, field: true }));
      if (!parsed.ok) throw new Error("the focus script answered an unexpected shape");
      return parsed.value;
    };
    const holder = () => {
      const value = focus();
      if (!value.ok || value.holder === undefined) throw new Error("no holder");
      return value.holder;
    };
    const described = () => ask(DESCRIBE_SCRIPT, { n: 1, typing: true }) as { fieldName?: string };
    return { document: document as unknown as { body: Live }, context, focus, holder, described };
  }
  const byId = (id: string) => (document: LinkedDocument) => document.getElementById(id);
  /** Takes `#n` out of the document, as a page that draws the field anew does. */
  const removeN = (document: LinkedDocument) => {
    const n = document.getElementById("n")!;
    n.remove();
    Object.defineProperty(n, "isConnected", { value: false });
  };

  it("T3-01·T3-02 field 없이는 쥔 칸을 답하지 않고, field 를 줘도 프레임은 프레임이다", () => {
    const plain = scene('<input id="n"><input id="o">', { active: byId("o") });
    expect(vm.runInContext(callScript(FOCUS_SCRIPT, { n: 1 }), plain.context)).toEqual({ ok: true });
    expect(scene('<input id="n"><iframe id="f"></iframe>', { active: byId("f") }).focus()).toEqual({ ok: false, reason: "frame", by: { tag: "iframe", label: "" } });
    const closed = scene('<input id="n"><x-box id="h"></x-box>', { active: byId("h"), prepare: (d) => Object.defineProperty(d.getElementById("h"), "tabIndex", { value: -1 }) });
    expect(closed.focus()).toMatchObject({ ok: false, reason: "frame", by: { tag: "x-box" } });
  });

  it("T3-03 PM-29 칸에 든 글자는 설명의 칸 이름에도 포커스 답에도 싣지 않는다", () => {
    const secret = "비밀-0000";
    const fields = [
      `<input id="n" value="${secret}">`,
      `<textarea id="n">${secret}</textarea>`,
      `<div id="n" contenteditable="true"><p>${secret}</p></div>`,
    ];
    for (const html of fields) {
      const own = scene(`<label id="l">메모 ${html}</label>`, { labels: { n: "l" } });
      expect(own.holder().name, html).toBe("메모");
      expect(JSON.stringify([own.described().fieldName, own.holder()]), html).not.toContain(secret);
      const other = scene(`<input id="first"><div id="w" tabindex="-1">둘레 ${html}</div>`, { list: ["first"], active: byId("n") });
      expect(JSON.stringify(other.holder()), html).not.toContain(secret);
      const around = scene(`<input id="first"><div id="w" tabindex="-1">둘레 ${html}</div>`, { list: ["first"], active: byId("w") });
      expect(around.holder().by.label, html).toBe("둘레");
    }
  });

  it("T3-04 PM-29 쥔 칸을 묻는 것은 페이지도 요소 목록도 바꾸지 않는다", () => {
    const t = scene('<input id="n" aria-label="검색">');
    const list = [...(t.context["__spongeElements"] as unknown[])];
    const before = t.document.body.outerHTML;
    t.holder();
    expect(t.document.body.outerHTML).toBe(before);
    expect(t.context["__spongeElements"]).toEqual(list);
    for (const forbidden of ["setAttribute", "addRange", "removeAllRanges", "cloneNode", ".focus(", "scroll"]) expect(FOCUS_SCRIPT, forbidden).not.toContain(forbidden);
  });

  it("T3-05 칸 이름은 다섯 출처 모두 설명과 포커스 답이 같고, 글을 쳐도 같다", () => {
    const long = `긴   이름 ${"가".repeat(200)}`;
    const sources: Array<[string, Scene]> = [
      [`aria-label="${long}"`, {}],
      [`placeholder="${long}"`, {}],
      [`title="${long}"`, {}],
      [`alt="${long}"`, {}],
      ["", { labels: { n: "l" } }],
    ];
    for (const [attribute, over] of sources) {
      for (const field of [`<input id="n" ${attribute}>`, `<textarea id="n" ${attribute}></textarea>`, `<div id="n" contenteditable="true" ${attribute}></div>`]) {
        const t = scene(`<span id="l">${long}</span>${field}`, over);
        const name = t.described().fieldName;
        expect(name, field).toMatch(/^긴 이름 가+$/);
        expect(t.holder().name, field).toBe(name);
        (t.context["document"] as LinkedDocument).getElementById("n")!.textContent = "친 글";
        expect(t.holder().name, field).toBe(name);
        expect(t.described().fieldName, field).toBe(name);
      }
    }
  });

  it("T3-06 고른 칸이 쥐고 있으면 chosen — 열린 shadow 안의 칸도", () => {
    expect(scene('<input id="n" type="search" role="ComboBox" aria-label="검색">').holder()).toMatchObject({ place: "chosen", tag: "input", inputType: "search", role: "combobox", name: "검색" });
    const shadow = scene('<x-box id="h"></x-box><input id="n">', {
      active: (document) => {
        const host = document.getElementById("h")!;
        Object.defineProperty(host, "shadowRoot", { value: { activeElement: document.getElementById("n") } });
        return host;
      },
    });
    expect(shadow.holder().place).toBe("chosen");
  });

  it("T3-07 다른 편집 칸 안에 든 편집 칸은 선택이 그 안에 있으면 chosen 이고 사실은 고른 칸의 것이다", () => {
    const html = '<div id="outer" contenteditable="true" aria-label="문서"><p id="before">앞</p><p id="n" contenteditable="true" aria-label="문단"><b id="b">둘</b></p></div>';
    expect(scene(html, { active: byId("outer"), selected: byId("b") }).holder()).toMatchObject({ place: "chosen", tag: "p", name: "문단" });
    // T3-09 ⑥
    expect(scene(html, { active: byId("outer"), selected: byId("before") }).holder().place).toBe("elsewhere");
    expect(scene(html, { active: byId("outer") }).holder().place).toBe("elsewhere");
  });

  it("T3-08 고른 칸이 빠지고 목록에 없던 칸이 쥐었으면 redrawn — 목록을 유지하는 읽기가 사이에 있어도", () => {
    const t = scene('<input id="n" aria-label="검색"><input id="new" aria-label="검색">', { active: byId("new"), prepare: removeN });
    expect(t.holder()).toMatchObject({ place: "redrawn", tag: "input", name: "검색" });
    Object.assign(t.context, { getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1" }) });
    vm.runInContext("document.querySelectorAll('*').forEach(function (e) { e.getBoundingClientRect = function () { return { width: 9, height: 9 }; }; })", t.context);
    vm.runInContext(readExpression({ maxChars: 100, maxElements: 10, replaceList: false }), t.context);
    expect(t.holder().place).toBe("redrawn");
  });

  it("T3-09 PM-29 그 밖은 모두 elsewhere 이고 무엇이 쥐었는지 말한다", () => {
    const page = '<input id="n" aria-label="검색"><input id="o" aria-label="검색"><button id="pay">결제</button>';
    const cases: Array<[string, string, Scene, Record<string, unknown>]> = [
      ["다른 칸", page, { active: byId("o") }, { tag: "input", label: "검색" }],
      ["버튼", page, { active: byId("pay") }, { tag: "button", label: "결제" }],
      ["본문", page, { active: (d) => d.body }, { tag: "body", label: "" }],
      ["없음", page, { active: () => null }, { tag: "body", label: "" }],
      ["칸 안의 컨트롤", '<div id="n" contenteditable="true">글<button id="x">지우기</button></div>', { active: byId("x") }, { tag: "button", label: "지우기" }],
      ["빠졌고 목록에 있던 칸", page, { list: ["n", "o"], active: byId("o"), prepare: removeN }, { tag: "input" }],
      ["빠졌고 새 버튼", page, { active: byId("pay"), prepare: removeN }, { tag: "button" }],
      ["빠졌고 본문", page, { active: (d) => d.body, prepare: removeN }, { tag: "body" }],
    ];
    for (const [name, html, over, by] of cases) expect(scene(html, over).holder(), name).toMatchObject({ place: "elsewhere", by });
  });
});

describe("TARGET_SCRIPT — 부드러운 스크롤 (T-2005)", () => {
  it("T5-01·T5-02 자리를 재기 전에 즉시 옮긴다 — CSS 가 부드럽게 하라고 해도 잰 자리가 화면 안이다", () => {
    const asked: unknown[] = [];
    let top = 6_000;
    const { raw } = target('<button id="n">아래</button>', {
      list: ["n"],
      boxes: { n: { get rect() { return box(0, top, 40, 20); } } },
      hit: (_x, y) => (y < 800 ? "n" : null),
    }, click, (document) => {
      Object.defineProperty(document.getElementById("n"), "scrollIntoView", {
        value: (how: { behavior?: string }) => {
          asked.push(how);
          if (how.behavior === "instant") top = 400;
        },
      });
    });
    expect(JSON.parse(JSON.stringify(asked))).toEqual([{ block: "center", inline: "center", behavior: "instant" }]);
    expect(raw).toEqual({ ok: true, x: 20, y: 410, kind: "button" });
  });
});

interface FakeBox {
  top: number;
  bottom: number;
  position?: string;
  parentElement?: FakeBox | null;
}
interface FakeImage {
  complete: boolean;
  top: number;
  bottom: number;
}

/** Runs the screen script on a made-up page 1000 px wide and tall, 5000 px long. `boxes` are hit top first. */
function screen(opts: { to?: number }, over: { boxes?: FakeBox[]; images?: FakeImage[]; smooth?: boolean } = {}) {
  const scrolls: unknown[] = [];
  const rect = (box: { top: number; bottom: number }) => ({ left: 0, right: 1000, width: 1000, height: box.bottom - box.top, ...box });
  const window = {
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1000,
    innerHeight: 1000,
    scrollTo: (to: { top: number; behavior?: string }) => {
      scrolls.push(to);
      // A smooth page has not moved yet when the position is read right after.
      if (to.behavior === "instant") window.scrollY = Math.min(4000, Math.max(0, to.top));
    },
  };
  const boxes = (over.boxes ?? []).map((box) => ({ ...box, parentElement: box.parentElement ?? null, getBoundingClientRect: () => rect(box) }));
  const raw: unknown = vm.runInContext(
    callScript(SCREEN_SCRIPT, { ...opts }),
    vm.createContext({
      window,
      document: {
        documentElement: { scrollHeight: 5000 },
        images: (over.images ?? []).map((image) => ({ ...image, getBoundingClientRect: () => rect(image) })),
        elementFromPoint: (_x: number, y: number) => boxes.find((box) => box.top <= y && y < box.bottom) ?? null,
      },
      getComputedStyle: (box: FakeBox) => ({ position: box.position ?? "static" }),
    }),
  );
  const parsed = parseScreenView(JSON.parse(JSON.stringify(raw)));
  if (!parsed.ok) throw new Error("the screen script answered an unexpected shape");
  return { view: parsed.value, scrolls, scrollY: window.scrollY };
}

describe("SCREEN_SCRIPT — 여러 화면 찍기의 측정 (T-1979)", () => {
  it("P0 문법 오류가 없고 목록에 있으며 기다리지 않는다", () => {
    expect(() => new vm.Script(SCREEN_SCRIPT)).not.toThrow();
    expect(PAGE_SCRIPTS).toContain(SCREEN_SCRIPT);
    for (const waits of ["setTimeout", "requestAnimationFrame", "await", "new Promise"]) expect(SCREEN_SCRIPT, waits).not.toContain(waits);
  });

  it("PM-27 X1 여러 화면의 측정 답에는 숫자 일곱 칸뿐이다", () => {
    for (const forbidden of ["cookie", "localStorage", "sessionStorage", "indexedDB"]) expect(SCREEN_SCRIPT, forbidden).not.toContain(forbidden);
    expect(Object.keys(screen({}).view).sort()).toEqual(["bottom", "max", "page", "pending", "top", "view", "y"]);
  });

  it("PM-29 X4 화면 측정 스크립트는 스크롤 말고 페이지를 바꾸지 않는다", () => {
    for (const forbidden of [".focus(", ".click(", "dispatchEvent", ".submit(", ".value =", "scrollIntoView", ".style", "setAttribute", "classList"]) {
      expect(SCREEN_SCRIPT, forbidden).not.toContain(forbidden);
    }
  });

  it("P1 즉시 옮기고 실제로 선 위치를 답한다", () => {
    const { view, scrollY } = screen({ to: 900 });
    expect(view.y).toBe(900);
    expect(scrollY).toBe(900);
  });

  it("P2 to 가 없으면 스크롤하지 않는다", () => {
    const { view, scrolls } = screen({});
    expect(scrolls).toEqual([]);
    expect(view).toEqual({ y: 0, max: 4000, view: 1000, page: 5000, top: 0, bottom: 0, pending: 0 });
  });

  it("P3 넘친 위치를 주면 실제로 선 바닥을 답한다", () => {
    expect(screen({ to: 9000 }).view.y).toBe(4000);
  });

  it("P4 위·아래 고정 막대의 높이만 센다 — 큰 고정 요소·고정 아닌 머리줄은 0", () => {
    const at = (boxes: FakeBox[]) => {
      const { top, bottom } = screen({}, { boxes }).view;
      return { top, bottom };
    };
    expect(at([{ top: 0, bottom: 100, position: "fixed" }])).toEqual({ top: 100, bottom: 0 });
    expect(at([{ top: 920, bottom: 1000, position: "fixed" }])).toEqual({ top: 0, bottom: 80 });
    expect(at([{ top: 0, bottom: 410, position: "fixed" }])).toEqual({ top: 0, bottom: 0 });
    expect(at([{ top: 0, bottom: 100 }])).toEqual({ top: 0, bottom: 0 });
    expect(at([{ top: 0, bottom: 60, position: "fixed" }, { top: 60, bottom: 100, position: "fixed" }])).toEqual({ top: 100, bottom: 0 });
  });

  it("P4s 화면 위에 붙은 sticky 머리줄도 막대로 센다", () => {
    expect(screen({}, { boxes: [{ top: 0, bottom: 100, position: "sticky" }] }).view.top).toBe(100);
  });

  it("P5 보이는 이미지 가운데 받는 중인 것만 센다", () => {
    const images = [
      { complete: false, top: 100, bottom: 200 },
      { complete: true, top: 100, bottom: 200 },
      { complete: false, top: 1200, bottom: 1300 },
    ];
    expect(screen({}, { images }).view.pending).toBe(1);
  });
});

describe("읽기 스크립트의 문서 상태 (T-2007)", () => {
  const statusOf = (performance?: unknown): unknown => {
    const { document, window } = parseHTML("<html><head><title>t</title></head><body>x</body></html>");
    const raw: unknown = vm.runInNewContext(readExpression({ maxChars: 100, maxElements: 10, replaceList: false }), {
      document,
      window,
      location: { href: "https://a.com/" },
      ...(performance !== undefined ? { performance } : {}),
    });
    const parsed = parsePageSnapshot(JSON.parse(JSON.stringify(raw)));
    if (!parsed.ok) throw new Error("the read did not fit the contract");
    return "status" in parsed.value ? parsed.value.status : "absent";
  };
  const entries = (navigation: unknown[], resource: unknown[] = []) => ({
    getEntriesByType: (type: string) => (type === "navigation" ? navigation : type === "resource" ? resource : []),
  });

  it("N1 프레임·이미지의 403 이 아니라 맨 위 문서의 상태다", () => {
    expect(statusOf(entries([{ responseStatus: 200 }], [{ responseStatus: 403 }]))).toBe(200);
  });

  it.each([403, 429, 401])("N2 맨 위 문서의 %i 를 돌려준다", (status) => {
    expect(statusOf(entries([{ responseStatus: status }], [{ responseStatus: 200 }]))).toBe(status);
  });

  it("본문을 잘라 주어도 전체 길이를 앞뒤 공백 없이 알린다", () => {
    const { document } = parseHTML("<html><head><title>t</title></head><body></body></html>");
    Object.defineProperty(document.body, "innerText", { value: `\n  ${"가".repeat(300)}  ` });
    const raw: unknown = vm.runInNewContext(readExpression({ maxChars: 100, maxElements: 10, replaceList: false }), { document, location: { href: "https://a.com/" } });
    expect(raw).toMatchObject({ textLength: 300 });
    expect((raw as { text: string }).text).toHaveLength(101);
  });

  it("N3 상태를 알 수 없으면 칸이 없고 읽기는 된다", () => {
    for (const performance of [undefined, entries([]), entries([{}]), entries([{ responseStatus: 0 }])]) expect(statusOf(performance)).toBe("absent");
  });
});
