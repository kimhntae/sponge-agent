/**
 * 프레임을 잇는 고정 스크립트와 글자 칸처럼 보이는 요소의 페이지 안 규칙 (T-1983 design §5 C·R·T). linkedom 에는 레이아웃이
 * 없어 자리·포커스·계산된 스타일은 테스트가 말한다. 실제 Chrome 의 자리·포커스는 TC-PM-29-2.
 */
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import {
  DESCRIBE_SCRIPT, FOCUS_SCRIPT, FRAME_STEP_SCRIPT, INSIDE_SCRIPT, OTHER_FRAMES_SCRIPT, OWNER_SCRIPT, PLACE_SCRIPT, READ_SCRIPT, TARGET_SCRIPT, callScript,
} from "../../../../src/adapters/tools/browser/page-scripts.js";
import { parseFocusCheck, parseFrameStep, parseOtherFrames, parsePageSnapshot } from "../../../../src/contracts/tools/browser.js";

type Live = Record<string, unknown>;
type Box = readonly [left: number, top: number, width: number, height: number];
interface Scene {
  boxes?: Record<string, Box>;
  styles?: Record<string, Record<string, string>>;
  active?: string;
  list?: string[];
  hit?: string;
  context?: Record<string, unknown>;
}

/** `styles` 는 id 별 계산된 스타일. `cursor` 는 실제처럼 자식에게 물려준다. */
function scene(html: string, over: Scene = {}) {
  const { document } = parseHTML(`<html><head><title>t</title></head><body>${html}</body></html>`);
  const live = (el: unknown) => el as Live & { id: string; tagName: string; parentElement: unknown; getAttribute(name: string): string | null };
  const all = [document.documentElement, ...(document.querySelectorAll("*") as unknown as unknown[])];
  for (const raw of all) {
    const el = live(raw);
    const [left, top, width, height] = over.boxes?.[el.id] ?? [0, 0, 100, 40];
    el["getBoundingClientRect"] = () => ({ left, top, width, height, right: left + width, bottom: top + height });
    const editable = el.getAttribute("contenteditable")?.toLowerCase();
    Object.defineProperty(el, "isContentEditable", { value: editable === "" || editable === "true" || editable === "plaintext-only" });
    if (["IFRAME", "INPUT", "BUTTON"].includes(el.tagName)) Object.defineProperty(el, "tabIndex", { value: 0 });
  }
  const styleOf = (raw: unknown): Record<string, string> => {
    let cursor: string | undefined;
    for (let at = raw; at && cursor === undefined; at = live(at).parentElement) cursor = over.styles?.[live(at).id]?.["cursor"];
    return { visibility: "visible", display: "block", opacity: "1", paddingLeft: "0px", paddingTop: "0px", overflowY: "visible", ...over.styles?.[live(raw).id], cursor: cursor ?? "auto" };
  };
  const byId = (id: string) => document.getElementById(id) as unknown;
  Object.defineProperty(document, "activeElement", { value: over.active === undefined ? document.body : byId(over.active) });
  Object.defineProperty(document, "elementFromPoint", { value: () => (over.hit === undefined ? null : byId(over.hit)) });
  const context = vm.createContext({
    document, URL, getComputedStyle: styleOf, location: { href: "https://a.com/p" }, origin: "https://a.com", getSelection: () => null,
    __spongeElements: (over.list ?? []).map(byId), ...over.context,
  });
  const ask = (script: string, arg: Record<string, unknown> = {}): unknown => JSON.parse(JSON.stringify(vm.runInContext(callScript(script, arg), context)));
  const on = (script: string, id: string, arg: Record<string, unknown>): unknown => {
    context["__el"] = byId(id);
    return vm.runInContext(`(${script}).call(__el, ${JSON.stringify(arg)})`, context);
  };
  const read = (maxElements = 150) => {
    const parsed = parsePageSnapshot(ask(READ_SCRIPT, { maxChars: 1000, maxElements, replaceList: true }));
    if (!parsed.ok) throw new Error("unexpected read");
    return parsed.value;
  };
  const focus = (arg: Record<string, unknown>) => {
    const parsed = parseFocusCheck(ask(FOCUS_SCRIPT, arg));
    if (!parsed.ok) throw new Error("unexpected focus");
    return parsed.value;
  };
  return { ask, on, read, focus, byId, context };
}
const TEXT = { cursor: "text" };

describe("프레임 요소", () => {
  it("C-03 프레임이 없는 문서의 읽기에는 프레임 칸이 없다", () => {
    expect(scene("<button>b</button>").read()).not.toHaveProperty("frames");
  });

  it("R-09 8×8 이상인 보이는 프레임만 센다", () => {
    const at = (box: Box, style: Record<string, string> = {}) => scene('<iframe id="f"></iframe>', { boxes: { f: box }, styles: { f: style } }).read().frames;
    expect(at([0, 0, 8, 8])).toBe(1);
    expect(at([0, 0, 7, 8])).toBeUndefined();
    expect(at([-500, 0, 100, 40])).toBeUndefined();
    const hidden: Array<Record<string, string>> = [{ display: "none" }, { visibility: "hidden" }, { opacity: "0" }];
    for (const style of hidden) expect(at([0, 0, 300, 200], style)).toBeUndefined();
  });

  it("PM-27 C-04 알리는 것은 src 의 호스트뿐이다 — 토큰·로그인 정보·이름·제목은 나오지 않는다", () => {
    const t = scene(
      '<iframe id="a" src="https://u:p@h.example/p?token=S" name="이름표" title="제목글"></iframe><iframe id="b" src="data:text/html,x"></iframe><iframe id="c"></iframe><iframe id="d" srcdoc="x" src="https://k.example/"></iframe>',
    );
    for (const id of ["a", "b", "c", "d"]) {
      const el = t.byId(id) as { getAttribute(name: string): string | null } & Live;
      Object.defineProperty(el, "src", { value: el.getAttribute("src") ?? "" });
      Object.defineProperty(el, "srcdoc", { value: el.getAttribute("srcdoc") ?? "" });
    }
    const hosts = t.ask(OTHER_FRAMES_SCRIPT, { ids: [] });
    expect(parseOtherFrames(hosts)).toEqual({ ok: true, value: ["h.example", "", "", ""] });
    const whole = JSON.stringify([hosts, t.read(), t.focus({ frame: "x" })]);
    for (const word of ["token", "u:p", "이름표", "제목글"]) expect(whole).not.toContain(word);
  });

  it("R-10 들여다본 프레임은 다시 세지 않는다", () => {
    const t = scene('<iframe id="a"></iframe><iframe id="b"></iframe>');
    expect(t.on(OWNER_SCRIPT, "a", { id: "A", pass: "1" })).toEqual({ shown: true, reachable: true });
    expect(t.ask(OTHER_FRAMES_SCRIPT, { ids: ["A"] })).toHaveLength(1);
    // 같은 요소가 지금은 다른 프로세스의 페이지를 보인다.
    expect(t.ask(OTHER_FRAMES_SCRIPT, { ids: [] })).toHaveLength(2);
  });

  it("R-05 문서의 자리는 주소와 출처다", () => {
    expect(scene("").ask(PLACE_SCRIPT)).toEqual({ url: "https://a.com/p", origin: "https://a.com" });
  });
});

describe("프레임 밖으로 옮긴 점", () => {
  const framed = (over: Scene = {}, size: Live = {}) => {
    const t = scene('<iframe id="f"></iframe><div id="cover">쿠키</div><iframe id="other"></iframe>', { boxes: { f: [100, 200, 400, 300] }, hit: "f", styles: { f: { paddingLeft: "7px", paddingTop: "3px" } }, ...over });
    Object.assign(t.byId("f") as Live, { offsetWidth: 400, offsetHeight: 300, clientLeft: 5, clientTop: 5, ...size });
    t.on(OWNER_SCRIPT, "f", { id: "F", pass: "1" });
    return (arg: Record<string, unknown>) => {
      const parsed = parseFrameStep(t.ask(FRAME_STEP_SCRIPT, { id: "F", ...arg }));
      if (!parsed.ok) throw new Error("unexpected step");
      return parsed.value;
    };
  };

  it("P-01 테두리·안쪽 여백·보이는 배율을 더한다", () => {
    expect(framed()({ at: [10, 20] })).toEqual({ ok: true, x: 122, y: 228 });
    expect(framed({}, { offsetWidth: 800, offsetHeight: 600 })({ at: [10, 20] })).toEqual({ ok: true, x: 111, y: 214 });
  });

  it("P-02·P-03 그 자리 맨 위가 프레임이 아니면 무엇인지 말한다", () => {
    expect(framed({ hit: "cover" })({ at: [1, 1] })).toMatchObject({ ok: false, reason: "covered", by: { tag: "div" } });
    expect(framed({ hit: "other" })({ at: [1, 1] })).toMatchObject({ ok: false, reason: "frame" });
  });

  it("P-05 1px 까지는 같은 자리이고 넘으면 움직인 것이다", () => {
    expect(framed()({ at: [10, 20], to: [121, 229] })).toEqual({ ok: true, x: 121, y: 229 });
    expect(framed()({ at: [10, 20], to: [120.5, 228] })).toEqual({ ok: false, reason: "moved" });
  });

  it("P-06 등록되지 않았거나 크기가 없으면 거절한다", () => {
    expect(framed()({ id: "X", at: [1, 1] })).toEqual({ ok: false, reason: "missing" });
    expect(framed({ boxes: { f: [0, 0, 0, 0] } })({ at: [1, 1] })).toEqual({ ok: false, reason: "hidden" });
  });

  it("P-04 노드가 N 이거나 N 안이면 참, 밖이면 거짓이다", () => {
    const t = scene('<button id="n"><span id="in">글</span></button><button id="out">밖</button>', { list: ["n"] });
    expect(["n", "in", "out"].map((id) => t.on(INSIDE_SCRIPT, id, { n: 1 }))).toEqual([true, true, false]);
    expect(t.on(INSIDE_SCRIPT, "n", { n: 2 })).toBe(false);
  });
});

describe("글자 칸처럼 보이는 요소", () => {
  const kinds = (html: string, styles: Scene["styles"] = {}) => scene(html, { styles }).read().elements.map((e) => `${e.kind} ${e.label}`);

  it("R-13 편집 칸은 값의 모양과 관계없이 나오고 false 는 나오지 않는다", () => {
    for (const value of ["plaintext-only", "TRUE", "true", ""]) expect(kinds(`<div contenteditable="${value}" aria-label="칸"></div>`), value).toEqual(["editable 칸"]);
    expect(kinds('<div contenteditable="false">글</div>')).toEqual([]);
  });

  it("T-13 role 과 글자 커서만 본다 — 안쪽 덩이만, 편집 칸·버튼·링크 안은 빼고, 클래스 이름은 보지 않는다", () => {
    expect(kinds('<div role="textbox" aria-label="제목"></div><span role="searchbox" aria-label="찾기"></span>')).toEqual(["textbox 제목", "searchbox 찾기"]);
    expect(kinds('<div id="o"><p id="a" aria-label="제목"></p><p id="b" aria-label="본문"></p></div>', { o: TEXT })).toEqual(["textbox 제목", "textbox 본문"]);
    expect(kinds('<button id="o" aria-label="단추"><div>글</div></button><a href="/x" id="l" aria-label="링크"><p>글</p></a>', { o: TEXT, l: TEXT })).toEqual(["button 단추", "link 링크"]);
    expect(kinds('<div id="o"><input aria-label="칸"></div>', { o: TEXT })).toEqual(["input:text 칸"]);
    expect(kinds('<div class="editor textbox">글</div>')).toEqual([]);
  });

  it("L-06 문서 하나에 20개까지 나온다", () => {
    const html = Array.from({ length: 21 }, () => '<div role="textbox">글</div>').join("");
    const read = scene(html).read();
    expect([read.elements.length, read.more]).toEqual([20, 0]);
  });

  it("PM-29 T-05 치려면 눌러야 한다고 답하고, 설명의 role 은 textbox 다", () => {
    const t = scene('<div id="n" aria-label="본문">글</div>', { styles: { n: TEXT }, list: ["n"], hit: "n" });
    const el = t.byId("n") as Live;
    el["scrollIntoView"] = () => undefined;
    el["getClientRects"] = () => [];
    expect(t.ask(TARGET_SCRIPT, { n: 1, typing: true })).toMatchObject({ ok: true, x: 50, y: 20, press: true });
    expect(t.ask(TARGET_SCRIPT, { n: 1, typing: false })).not.toHaveProperty("press");
    expect(t.ask(DESCRIBE_SCRIPT, { n: 1, typing: true })).toMatchObject({ ok: true, role: "textbox", kind: "textbox" });
  });
});

describe("누른 뒤 포커스를 받은 칸", () => {
  const N: Box = [0, 100, 500, 200];
  const HIDDEN: Box = [-9999, 0, 100, 20];
  const pressed = (html: string, active: string | undefined, boxes: Record<string, Box> = {}) =>
    scene(html, { list: ["n"], boxes: { n: N, ...boxes }, ...(active === undefined ? {} : { active }) }).focus({ n: 1, pressed: true });
  const place = (...args: Parameters<typeof pressed>) => {
    const value = pressed(...args);
    return value.ok ? value.holder?.place : value.reason;
  };

  it("PM-29 T-05 N 을 품은 칸·N 안의 칸·N 자리 안의 칸·보이지 않는 칸은 받은 칸이다", () => {
    expect(place('<div id="w" contenteditable="true"><p id="n">글</p></div>', "w")).toBe("receiver");
    expect(place('<div id="n"><textarea id="i"></textarea></div>', "i", { i: [600, 600, 100, 40] })).toBe("receiver");
    expect(place('<div id="n">글</div><textarea id="i"></textarea>', "i", { i: [10, 110, 100, 40] })).toBe("receiver");
    expect(place('<div id="n">글</div><textarea id="i"></textarea>', "i", { i: HIDDEN })).toBe("receiver");
    expect(place('<div id="n">글</div><textarea id="i"></textarea>', "i", { i: [600, 600, 2, 2] })).toBe("receiver");
  });

  it("PM-29 T-06 보이는 다른 칸·버튼·포커스 없음은 아니다", () => {
    expect(place('<div id="n">글</div><input id="i">', "i", { i: [0, 400, 100, 40] })).toBe("elsewhere");
    expect(place('<div id="n">글</div><button id="i">발행</button>', "i", { i: HIDDEN })).toBe("elsewhere");
    expect(place('<div id="n">글</div>', undefined)).toBe("elsewhere");
  });

  it("PM-27 T-08·T-09 비밀번호·파일 칸은 어디에 있든 아니다", () => {
    for (const type of ["password", "file"]) {
      for (const box of [HIDDEN, [10, 110, 100, 40] as const, [0, 400, 100, 40] as const]) expect(place(`<div id="n">글</div><input id="i" type="${type}">`, "i", { i: box })).toBe("elsewhere");
    }
    const inside = scene('<input id="i" type="password">', { active: "i" }).focus({ receiver: true });
    expect(inside).toMatchObject({ ok: true, holder: { place: "elsewhere" } });
  });

  it("PM-29 T-05·T-06 숨은 프레임은 그 안을 물을 수 있고, 보이는 프레임과 모르는 프레임은 프레임이다", () => {
    const ask = (box: Box, known: boolean) => {
      const t = scene('<div id="n">글</div><iframe id="f"></iframe>', { list: ["n"], boxes: { n: N, f: box }, active: "f" });
      if (known) t.on(OWNER_SCRIPT, "f", { id: "H", pass: "1" });
      return t.focus({ n: 1, pressed: true });
    };
    expect(ask(HIDDEN, true)).toEqual({ ok: true, into: "H" });
    expect(ask(HIDDEN, false)).toMatchObject({ ok: false, reason: "frame" });
    expect(ask([0, 400, 300, 200], true)).toMatchObject({ ok: false, reason: "frame" });
  });

  it("PM-29 T-02 바깥 문서는 포커스가 그 프레임에 있을 때만 그렇다고 한다", () => {
    const ask = (active: string | undefined) => {
      const t = scene('<iframe id="f"></iframe><iframe id="g"></iframe><input id="i" aria-label="바깥">', active === undefined ? {} : { active });
      t.on(OWNER_SCRIPT, "f", { id: "F", pass: "1" });
      return t.focus({ frame: "F" });
    };
    expect(ask("f")).toEqual({ ok: true });
    expect(ask("g")).toMatchObject({ ok: false, reason: "frame" });
    expect(ask("i")).toEqual({ ok: false, reason: "left", by: { tag: "input", label: "바깥" } });
    expect(ask(undefined)).toMatchObject({ ok: false, reason: "left", by: { tag: "body" } });
  });
});
