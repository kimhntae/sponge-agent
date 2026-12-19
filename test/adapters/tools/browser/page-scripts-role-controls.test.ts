/**
 * 사이트가 직접 만든 선택 상자·라디오·스위치(`role=combobox|radio|switch`)의 요소 목록 (T-2021 design §5 E·N·S·D·L·C·V).
 * linkedom 에는 레이아웃이 없어 크기와 맨 위 요소는 테스트가 정한다. 실제 Chrome 의 크기는 TC-BROWSER-01 ⑪.
 */
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { DESCRIBE_SCRIPT, FOCUS_SCRIPT, READ_SCRIPT, TARGET_SCRIPT, callScript } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { parseElementDescription, parsePageSnapshot } from "../../../../src/contracts/tools/browser.js";

const ROLES = ["combobox", "radio", "switch"] as const;

/** 크기: `data-size="1x1"`(숨은 원본) 이 없으면 100×40. `hit`·`active` 는 맨 위 요소·포커스를 쥔 요소의 id. */
function page(html: string, over: { hit?: string; active?: string; live?: Record<string, Record<string, unknown>> } = {}) {
  const { document } = parseHTML(`<html><head><title>t</title></head><body>${html}</body></html>`);
  const byId = (id: string) => document.getElementById(id) as unknown as Record<string, unknown> & { textContent: string };
  for (const raw of [document.documentElement, ...(document.querySelectorAll("*") as unknown as unknown[])]) {
    const el = raw as Record<string, unknown> & { getAttribute(name: string): string | null };
    const [width, height] = (el.getAttribute("data-size") ?? "100x40").split("x").map(Number) as [number, number];
    el["getBoundingClientRect"] = () => ({ left: 0, top: 0, width, height, right: width, bottom: height });
    el["getClientRects"] = () => [];
    el["scrollIntoView"] = () => undefined;
    const editable = el.getAttribute("contenteditable");
    Object.defineProperty(el, "isContentEditable", { value: editable === "" || editable === "true" });
  }
  for (const [id, values] of Object.entries(over.live ?? {})) for (const [name, value] of Object.entries(values)) Object.defineProperty(byId(id), name, { value });
  Object.defineProperty(document, "activeElement", { value: over.active === undefined ? document.body : byId(over.active) });
  Object.defineProperty(document, "elementFromPoint", { value: () => (over.hit === undefined ? null : byId(over.hit)) });
  const context = vm.createContext({
    document, location: { href: "https://a.com/p" }, getSelection: () => null,
    getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1", cursor: "auto" }),
  });
  const ask = (script: string, arg: Record<string, unknown>): unknown => JSON.parse(JSON.stringify(vm.runInContext(callScript(script, arg), context)));
  const read = (maxElements = 150) => {
    const parsed = parsePageSnapshot(ask(READ_SCRIPT, { maxChars: 1000, maxElements, replaceList: true }));
    if (!parsed.ok) throw new Error("unexpected read");
    return parsed.value;
  };
  /** 요소 N 의 설명 — 목록을 읽은 뒤에 부른다. */
  const describeElement = (n = 1) => {
    const parsed = parseElementDescription(ask(DESCRIBE_SCRIPT, { n, typing: false }));
    if (!parsed.ok || !parsed.value.ok) throw new Error("unexpected description");
    return parsed.value;
  };
  const listed = () => (vm.runInContext("__spongeElements", context) as Array<{ id: string }>).map((el) => el.id);
  return { read, ask, describeElement, byId, listed };
}
const lines = (html: string, live?: Record<string, Record<string, unknown>>) => page(html, live ? { live } : {}).read().elements.map((e) => `${e.kind} ${e.label}`);
const only = (html: string, live?: Record<string, Record<string, unknown>>) => {
  const { elements } = page(html, live ? { live } : {}).read();
  expect(elements).toHaveLength(1);
  return elements[0]!;
};

describe("직접 만든 선택 상자·라디오·스위치는 번호를 받는다 (T-2021)", () => {
  it.each([
    ['<div role="combobox" tabindex="0">사과</div>', "combobox 사과"],
    ['<div role="radio" tabindex="0">작게</div>', "radio 작게"],
    ['<span role="switch" tabindex="0">알림</span>', "switch 알림"],
  ])("E1 %s", (html, line) => {
    expect(lines(html)).toEqual([line]);
  });

  it("E2 정하지 않은 role 과 role 없는 칸은 나오지 않는다", () => {
    for (const role of ["slider", "spinbutton", "treeitem", "menuitemradio"]) expect(lines(`<div role="${role}" tabindex="0">a</div>`), role).toEqual([]);
    expect(lines('<div tabindex="0">a</div>')).toEqual([]);
  });

  it("펼친 목록의 선택지는 번호와 고름 표시를 받는다", () => {
    const { elements } = page('<div role="combobox" aria-expanded="true">사과</div><div role="listbox"><div role="option" aria-selected="true">사과</div><div role="option">배</div></div>').read();
    expect(elements.map((e) => [e.n, e.kind, e.label, e.states])).toEqual([[1, "combobox", "사과", ["expanded"]], [2, "option", "사과", ["selected"]], [3, "option", "배", undefined]]);
  });
});

describe("이름과 지금 값 (T-2021)", () => {
  it.each([
    ["N1 aria-label", '<div role="combobox" aria-label="과일">사과</div>', "과일: 사과"],
    ["N2 aria-labelledby", '<p id="f">과일</p><div role="combobox" aria-labelledby="f">사과</div>', "과일: 사과"],
    ["N3 자기 자신도 가리킴", '<p id="f">과일</p><div id="c" role="combobox" aria-labelledby="f c">사과</div>', "과일: 사과"],
    ["N3b 이름표가 콜론으로 끝남", '<p id="f">과일:</p><div role="combobox" aria-labelledby="f">사과</div>', "과일: 사과"],
    ["N4 이름과 글이 같음", '<div role="radio" aria-label="작게">작게</div>', "작게"],
    ["N4 글이 없음", '<div role="switch" aria-label="알림"></div>', "알림"],
    ["N4b 보이지 않는 글자뿐인 값(MUI 의 빈 선택 상자)", '<div role="combobox" aria-label="나이"><span>\u200b</span></div>', "나이"],
    ["N5 감싼 label", '<label><span role="switch"></span> 알림 받기</label>', "알림 받기"],
    ["N5 없는 id", '<div role="radio" aria-labelledby="none" title="작게"></div>', "작게"],
  ])("%s", (_name, html, label) => {
    expect(only(html).label).toBe(label);
  });

  it("PM-29 N6 긴 이름이 값을 밀어내지 않는다 — 위험 낱말이 이름표에 남는다", () => {
    expect(only(`<div role="combobox" aria-label="${"가".repeat(150)}">결제하기</div>`).label).toBe(`${"가".repeat(100)}: 결제하기`);
  });

  it("PM-29 T-2036 이름을 100자에서 자르면 잘랐다고 알리고, 안 자르면 알리지 않는다", () => {
    const described = (name: string) => {
      const t = page(`<div role="combobox" aria-label="${name}">사과</div>`);
      t.read();
      return t.describeElement();
    };
    expect(described("가".repeat(101)).labelCut).toBe(true);
    expect(described("가".repeat(100))).not.toHaveProperty("labelCut");
  });

  it("N5b 이름표의 글은 화면에 보이는 대로 읽는다 — 줄이 나뉘면 띄운다", () => {
    const t = page('<div id="f"><p>알림</p><p>모든 기기</p></div><div role="switch" aria-labelledby="f"></div>', { live: { f: { innerText: "알림\n모든 기기" } } });
    expect(t.read().elements[0]!.label).toBe("알림 모든 기기");
    const around = page('<label id="f"><p>알림</p><p>모든 기기</p><span role="switch"></span><input type="checkbox" data-size="1x1"></label>', { live: { f: { innerText: "알림\n모든 기기" } } });
    expect(around.read().elements.map((e) => e.label)).toEqual(["알림 모든 기기"]);
  });

  it.each(["<button LB>저장</button>", '<div role="button" LB>저장</div>', '<div role="tab" LB>저장</div>', '<button LB></button>', '<input LB placeholder="찾기">', "<select LB><option>하나</option></select>", "<textarea LB></textarea>", '<input role="combobox" LB placeholder="찾기">'])(
    "PM-29 N7 그 밖의 요소는 aria-labelledby 가 있어도 이름·내용이 그대로다: %s",
    (html) => {
      const of = (attr: string) => {
        const t = page(`<p id="f">다른 이름</p>${html.replace("LB", attr)}`);
        const label = t.read().elements[0]!.label;
        return [label, t.describeElement().label, t.describeElement().content];
      };
      expect(of('aria-labelledby="f"')).toEqual(of(""));
    },
  );

  it("N8 칸에 든 값은 이름에도 내용에도 없다 — 이름을 주는 요소 안의 칸도", () => {
    const t = page('<div id="f">과일<input type="password" value="비밀"><textarea>비밀</textarea></div><div role="combobox" aria-labelledby="f">사과</div>');
    const n = t.read().elements.findIndex((e) => e.kind === "combobox") + 1;
    const described = t.describeElement(n);
    expect(described.label).toBe("과일: 사과");
    expect(JSON.stringify(described)).not.toContain("비밀");
  });
});

describe("켜짐·꺼짐 (T-2021)", () => {
  it.each([
    ["S1 꺼짐", '<div role="switch" aria-checked="false">a</div>', ["unchecked"]],
    ["S1 켜짐", '<div role="switch" aria-checked="true">a</div>', ["checked"]],
    ["S1 버튼", '<button role="switch" aria-checked="false">a</button>', ["unchecked"]],
    ["S2 선언 없음", '<div role="switch">a</div>', undefined],
    ["S4 라디오", '<div role="radio" aria-checked="false">a</div>', undefined],
    ["S4 체크박스", '<div role="checkbox" aria-checked="false">a</div>', undefined],
    ["S4 버튼", '<button aria-checked="false">a</button>', undefined],
    ["S4 원래 라디오", '<input type="radio">', undefined],
    ["S4 원래 체크박스", '<input type="checkbox">', undefined],
  ])("%s", (_name, html, states) => {
    expect(only(html).states).toEqual(states);
  });

  it.each(ROLES)("aria-disabled 인 %s 는 disabled — 숨은 원본을 빼도 쓸 수 없다는 표시가 남는다", (role) => {
    const native = role === "combobox" ? "select" : `input type="${role === "radio" ? "radio" : "checkbox"}"`;
    expect(only(`<span role="${role}" aria-disabled="true">a</span><${native} disabled data-size="1x1">`).states).toEqual(["disabled"]);
    expect(only(`<span role="${role}" aria-disabled="false">a</span>`).states).toBeUndefined();
  });

  it("S3 원래 체크박스로 만든 스위치는 지금 값으로 읽는다", () => {
    expect(only('<input id="s" type="checkbox" role="switch" checked>', { s: { checked: false } }).states).toEqual(["unchecked"]);
    expect(only('<input id="s" type="checkbox" role="switch">', { s: { checked: true } }).states).toEqual(["checked"]);
  });
});

const HIDDEN = 'data-size="1x1"';
describe("같은 것이 두 번 나오지 않는다 (T-2021)", () => {
  it.each([
    ["D1 combobox 가 보이는 input 을 감쌈", '<div role="combobox"><input placeholder="찾기"></div>', ["input:text 찾기"]],
    ["D1b combobox 가 편집 칸을 감쌈", '<div role="combobox"><div contenteditable="true">글</div></div>', ["editable 글"]],
    ["D1c 읽기 전용이어도 보이는 input 이면 남음", '<div role="combobox"><input readonly placeholder="고르기"></div>', ["input:text 고르기"]],
    ["D2 combobox 가 보이는 select 를 감쌈", '<div role="combobox"><select aria-label="과일"></select></div>', ["select 과일"]],
    ["D3 옆의 숨은 select", `<button role="combobox">사과</button><select ${HIDDEN}></select>`, ["button 사과"]],
    ["D3 옆의 aria-hidden input", `<div role="combobox">사과</div><input aria-hidden="true" ${HIDDEN}>`, ["combobox 사과"]],
    ["D3 옆의 tabindex=-1 input", `<div role="combobox">사과</div><input tabindex="-1" ${HIDDEN}>`, ["combobox 사과"]],
    ["D3 안의 tabindex=-1 input", `<div role="combobox">사과<input tabindex="-1" ${HIDDEN}></div>`, ["combobox 사과"]],
    ["D4 radio 안", `<div role="radio">작게<input type="radio" ${HIDDEN}></div>`, ["radio 작게"]],
    ["D4 radio 옆", `<input type="radio" ${HIDDEN}><div role="radio">작게</div>`, ["radio 작게"]],
    ["D4 switch 안", `<div role="switch">알림<input type="checkbox" ${HIDDEN}></div>`, ["switch 알림"]],
    ["D4 switch 옆", `<span role="switch">알림</span><input type="checkbox" ${HIDDEN}>`, ["switch 알림"]],
    ["D5 radio 안의 보이는 원본", '<div role="radio"><input type="radio" aria-label="작게"></div>', ["input:radio 작게"]],
    ["D5 switch 안의 보이는 원본", '<div role="switch"><input type="checkbox" aria-label="알림"></div>', ["input:checkbox 알림"]],
    ["D7 폭 2px 의 검색 칸", '<div role="combobox"><input data-size="2x20" placeholder="찾기"></div>', ["input:text 찾기"]],
  ])("%s", (_name, html, expected) => {
    // linkedom 은 input 의 글을 만들지 않는다 — 이름은 속성으로만.
    expect(lines(html)).toEqual(expected);
  });

  it("D3 옆의 읽기 전용 input", () => {
    expect(lines(`<div role="combobox">사과</div><input id="i" readonly ${HIDDEN}>`, { i: { readOnly: true } })).toEqual(["combobox 사과"]);
  });

  it("D6 사본이 옆에 없는 숨은 칸은 지금처럼 나온다", () => {
    expect(lines(`<p><input ${HIDDEN} aria-hidden="true"></p><p><select ${HIDDEN}></select></p><p><input type="radio" ${HIDDEN}></p><p><span role="radio">a</span></p>`)).toHaveLength(4);
  });

  it("D8 종류가 어긋나면 둘 다 나온다", () => {
    expect(lines(`<div role="radio">a</div><input type="checkbox" ${HIDDEN}>`)).toHaveLength(2);
    expect(lines(`<div role="switch">a</div><input type="radio" ${HIDDEN}>`)).toHaveLength(2);
    expect(lines(`<div role="combobox">a</div><input ${HIDDEN}>`)).toHaveLength(2);
  });

  it("D9 숨은 원본이 옆으로 이어진 라디오 셋은 셋이고, 번호는 그 순서의 사본을 가리킨다", () => {
    const t = page([1, 2, 3].map((i) => `<input type="radio" ${HIDDEN}><div role="radio" id="r${String(i)}">${String(i)}</div>`).join(""));
    expect(t.read().elements.map((e) => e.label)).toEqual(["1", "2", "3"]);
    expect(t.listed()).toEqual(["r1", "r2", "r3"]);
  });
});

describe("목록의 한도 (T-2021)", () => {
  const radios = (count: number) => Array.from({ length: count }, (_, i) => `<div role="radio">${String(i)}<input type="radio" ${HIDDEN}></div>`).join("");

  it("L1 숨은 원본은 한도를 쓰지 않는다", () => {
    const { elements, more } = page(`${radios(149)}<button>끝</button>`).read();
    expect([elements.length, elements.at(-1)?.label, more]).toEqual([150, "끝", 0]);
  });

  it("L2 한도를 넘은 수를 말한다", () => {
    const { elements, more } = page(radios(151)).read();
    expect([elements.length, more]).toEqual([150, 1]);
  });
});

describe("승인 뒤에 이름이 바뀐 것을 알아본다 (T-2021)", () => {
  it("PM-29 C1 밖에서 온 이름만 바뀌어도 이름표와 내용이 모두 달라진다", () => {
    const t = page('<p id="f">과일</p><div role="combobox" aria-labelledby="f">사과</div>');
    t.read();
    const before = t.describeElement();
    t.byId("f").textContent = "결제";
    const after = t.describeElement();
    expect([before.label, after.label]).toEqual(["과일: 사과", "결제: 사과"]);
    expect(after.content).not.toBe(before.content);
  });

  it.each(["switch", "radio"])("PM-29 C2 감싼 label 의 글이 바뀌어도 같다: %s", (role) => {
    const t = page(`<label><span role="${role}"></span><b id="w">알림</b></label>`);
    t.read();
    const before = t.describeElement();
    t.byId("w").textContent = "결제";
    const after = t.describeElement();
    expect([before.label, after.label]).toEqual(["알림", "결제"]);
    expect(after.content).not.toBe(before.content);
  });

  it("C3 안에 있던 글이 드러나기만 하면 내용은 같다", () => {
    const t = page('<p id="f">과일</p><div id="c" role="combobox" aria-labelledby="f">사과<i>배</i></div>');
    t.read();
    const shown: { text: string } = { text: "사과" };
    Object.defineProperty(t.byId("c"), "innerText", { get: () => shown.text });
    const before = t.describeElement();
    shown.text = "사과배";
    const after = t.describeElement();
    expect(after.label).not.toBe(before.label);
    expect(after.content).toBe(before.content);
  });
});

describe("누르기 전 확인은 새 role 에도 걸린다 (T-2021)", () => {
  it.each(ROLES)("PM-29 V1 %s: 다른 요소가 덮으면 covered, 자기 자식이면 누른다", (role) => {
    const html = `<div role="${role}"><i id="in">a</i></div><div id="over">b</div>`;
    const press = (hit: string) => {
      const t = page(html, { hit });
      t.read();
      return t.ask(TARGET_SCRIPT, { n: 1, typing: false });
    };
    expect(press("over")).toMatchObject({ ok: false, reason: "covered", by: { tag: "div" } });
    expect(press("in")).toMatchObject({ ok: true });
  });

  it.each(ROLES)("PM-29 V2 %s: 안의 프레임이 맨 위거나 포커스를 쥐면 거절한다", (role) => {
    const t = page(`<div role="${role}">a<iframe id="f"></iframe></div>`, { hit: "f", active: "f" });
    t.read();
    expect(t.ask(TARGET_SCRIPT, { n: 1, typing: false })).toMatchObject({ ok: false, reason: "frame" });
    expect(t.ask(FOCUS_SCRIPT, { n: 1 })).toMatchObject({ ok: false, reason: "frame" });
  });
});
