/**
 * 승인한 스위치를 페이지가 먼저 뒤집으면 누르지 않는다 (T-2026 D6, spec PM-29). 누르면 뒤집히는 요소는 그 사이 상태가 바뀌면
 * 같은 누르기가 반대 일을 한다. 위는 페이지 안의 설명 스크립트, 아래는 가짜 CDP 로 본 승인·누르기 전체 흐름이다.
 */
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { DESCRIBE_SCRIPT, READ_SCRIPT, TARGET_SCRIPT, callScript } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { parseElementDescription } from "../../../../src/contracts/tools/browser.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { fakeFleetDeps, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { framePageTools } from "../../../helpers/fake-frame-page.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

type Live = Record<string, unknown> & { setAttribute(name: string, value: string): void; removeAttribute(name: string): void };

/** `#t` 를 설명 스크립트로 읽는다. 원래 칸의 `checked` 는 페이지처럼 property 로 바꾼다. */
function described(html: string) {
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  const byId = (id: string) => document.getElementById(id) as unknown as Live;
  const context = vm.createContext({ document, location: { href: "https://a.com/p" }, getComputedStyle: () => ({ cursor: "auto", display: "block" }), __spongeElements: [byId("t")] });
  const ask = (typing = false) => {
    const parsed = parseElementDescription(JSON.parse(JSON.stringify(vm.runInContext(callScript(DESCRIBE_SCRIPT, { n: 1, typing }), context))));
    if (!parsed.ok || !parsed.value.ok) throw new Error("unexpected description");
    return parsed.value;
  };
  return { ask, byId, check: (id: string, checked: boolean) => void Object.defineProperty(byId(id), "checked", { value: checked, configurable: true }) };
}

describe("설명은 누르면 뒤집히는 상태를 담는다 (T-2026)", () => {
  it.each(["checkbox", "radio"])("PM-29 원래 %s 의 지금 값 — 처음 값(속성)이 아니라 property, 섞임 포함", (type) => {
    const t = described(`<input id="t" type="${type}" aria-label="a">`);
    t.check("t", false);
    expect(t.ask().toggles).toEqual(["unchecked"]);
    t.check("t", true);
    expect(t.ask().toggles).toEqual(["checked"]);
    Object.defineProperty(t.byId("t"), "indeterminate", { value: true });
    expect(t.ask().toggles).toEqual(["checked-mixed"]);
  });

  it.each([
    ["aria-checked", '<div id="t" role="switch"', ["checked", "unchecked", "checked-mixed"]],
    ["aria-checked", '<div id="t" role="checkbox"', ["checked", "unchecked", "checked-mixed"]],
    ["aria-pressed", '<button id="t"', ["pressed", "unpressed", "pressed-mixed"]],
  ])("PM-29 %s 의 켜짐·꺼짐·섞임: %s>", (attr, open, words) => {
    const t = described(`${open}>a</${open.startsWith("<div") ? "div" : "button"}>`);
    expect(t.ask().toggles).toBeUndefined();
    for (const [i, value] of ["true", "false", "mixed"].entries()) {
      t.byId("t").setAttribute(attr, value);
      expect(t.ask().toggles).toEqual([words[i]]);
    }
  });

  it("PM-29 원래 칸과 aria-checked 가 다르게 말하면 둘 다 담겨, 어느 쪽만 뒤집어도 달라진다", () => {
    const t = described('<input id="t" type="checkbox" aria-checked="true">');
    t.check("t", false);
    expect(t.ask().toggles).toEqual(["unchecked", "checked"]);
    t.check("t", true);
    expect(t.ask().toggles).toEqual(["checked", "checked"]);
    t.byId("t").setAttribute("aria-checked", "false");
    expect(t.ask().toggles).toEqual(["checked", "unchecked"]);
  });

  it.each([
    ["안에 품음", '<div id="t" role="checkbox" aria-checked="false">a<input id="i" type="checkbox"></div>'],
    ["바로 옆", '<span id="t" role="switch" aria-checked="false">a</span><input id="i" type="checkbox">'],
    ["옵션 안", '<div id="t" role="option" aria-checked="false">a<b><input id="i" type="checkbox"></b></div>'],
    ["번호를 받은 label", '<label id="t" onclick="" aria-checked="false">a<input id="i" type="checkbox"></label>'],
  ])("PM-29 사본의 aria-checked 는 그대로 두고 원래 칸만 뒤집어도 달라진다: %s", (_name, html) => {
    const t = described(html);
    t.check("i", false);
    const before = t.ask().toggles;
    t.check("i", true);
    expect(before).toEqual(["unchecked", "unchecked"]);
    expect(t.ask().toggles).toEqual(["unchecked", "checked"]);
  });

  it("PM-29 떨어진 label 이 가리키는 칸과, label 이 감싼 사본의 칸도 담는다", () => {
    const apart = described('<label id="t" onclick="">a</label><p><input id="i" type="checkbox"></p>');
    Object.defineProperty(apart.byId("t"), "control", { value: apart.byId("i") });
    apart.check("i", true);
    expect(apart.ask().toggles).toEqual(["checked"]);
    const around = described('<label id="l"><b><span id="t" role="switch">a</span></b><p><input id="i" type="checkbox"></p></label>');
    Object.defineProperty(around.byId("l"), "control", { value: around.byId("i") });
    around.check("i", true);
    expect(around.ask().toggles).toEqual(["checked"]);
  });

  it("누르면 뒤집히지 않는 요소와 글자 칸, 고름·펼침에는 없다", () => {
    for (const html of ['<button id="t">a</button>', '<a id="t" href="/x">a</a>', '<div id="t" role="option" aria-selected="true">a</div>', '<button id="t" aria-expanded="true">a</button>']) {
      expect(described(html).ask().toggles, html).toBeUndefined();
    }
    expect(described('<input id="t" type="text" aria-pressed="true">').ask(true).toggles).toBeUndefined();
  });
});

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");
const URL_P = "https://a.com/p";
const SWITCH = { ok: true, tag: "input", kind: "input:checkbox", inputType: "checkbox", role: "switch", label: "알림 받기", pageUrl: URL_P, content: "알림 받기", toggles: ["unchecked"] };
const flipped = (before: string, now: string, n = 1) => COPY.elementFlipped.split("{{n}}").join(String(n)).replace("{{before}}", before).replace("{{now}}", now);

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-flipped-");
});
afterEach(() => cleanupDir(home));

type When = "asking" | "before-mouse" | "mouse";
/** `when` 에 페이지가 요소를 `next` 로 바꾼다: 승인 창이 떠 있는 동안 · 답한 뒤 마우스가 가기 전(첫 대조 다음) · 마우스가 닿을 때. */
function setup(element: Record<string, unknown>, next: Record<string, unknown>, when: When, scope?: "session") {
  const asked: ApprovalRequest[] = [];
  const state = { element };
  let turned = false;
  const turn = () => {
    if (!turned) state.element = next;
    turned = true;
  };
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
    let world = 100;
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_P } } }));
    cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
    cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
    cdp.handlers.set("DOM.describeNode", async () => ({ node: { nodeName: "INPUT" } }));
    cdp.handlers.set("Input.dispatchMouseEvent", async (params) => {
      if (params["type"] === "mouseMoved" && when === "mouse") turn();
      return {};
    });
    cdp.handlers.set("Runtime.evaluate", async (params) => {
      const expression = String(params["expression"]);
      const settle = quietSettleAnswer(expression);
      if (settle !== undefined) return settle;
      if (expression.startsWith(READ_SCRIPT)) {
        return { result: { value: { title: "A", url: URL_P, text: "x", elements: [{ n: 1, kind: "input:checkbox", label: "알림 받기" }], more: 0 } } };
      }
      if (expression.startsWith(DESCRIBE_SCRIPT)) return { result: { value: state.element } };
      if (expression.startsWith(TARGET_SCRIPT)) {
        if (when === "before-mouse") turn();
        return { result: { value: { ok: true, x: 10, y: 20, kind: "input:checkbox" } } };
      }
      return { result: {} };
    });
  });
  const registry = toolRegistryForTest(
    createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: [{ site: "a.com", domain: false, window: "logged-in" }, { site: "a.com", domain: false, window: "anonymous" }] }), add: () => ({ ok: true }) },
      ...(scope ? { pressScopes: { pressAllowed: () => true, addPress: () => undefined } } : {}),
      sessionKey: KEY,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async (request) => {
        asked.push(request);
        if (when === "asking") turn();
        return "once";
      },
      homeDir: home,
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
    }),
  );
  return {
    asked,
    presses: () => fake.launched[0]!.cdp.sent.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params["type"] === "mousePressed").length,
    open: (window: "logged-in" | "anonymous" = "logged-in") => registry.executeTool("browser_open", { url: URL_P, window }),
    click: (): Promise<string> => registry.executeTool("browser_click", { element: 1 }).then(String, String),
  };
}

describe("browser_click — 승인한 스위치를 페이지가 먼저 뒤집으면 누르지 않는다 (T-2026)", () => {
  it.each([
    ["승인 창이 떠 있는 동안", "asking"],
    ["승인한 뒤 마우스가 가기 전", "before-mouse"],
    ["마우스가 닿는 순간", "mouse"],
  ] as const)("PM-29 %s 뒤집히면 누르지 않고 무엇이 바뀌었는지 말하며, 다시 시키면 다시 묻는다", async (_name, when) => {
    const t = setup(SWITCH, { ...SWITCH, toggles: ["checked"] }, when);
    await t.open();
    expect(await t.click()).toBe(flipped("not checked", "checked"));
    expect([t.asked.length, t.presses()]).toEqual([1, 0]);
    expect(await t.click()).toContain("Clicked");
    expect([t.asked.length, t.presses()]).toEqual([2, 1]);
  });

  it.each([
    ["켜짐 → 섞임", ["checked"], ["checked-mixed"], "checked", "partly checked"],
    ["토글 버튼 눌림 → 안 눌림", ["pressed"], ["unpressed"], "pressed", "not pressed"],
    ["원래 칸은 그대로, aria-checked 만", ["checked", "checked"], ["checked", "unchecked"], "checked", "not checked"],
    ["aria-checked 는 그대로, 원래 칸만", ["unchecked", "checked"], ["checked", "checked"], "not checked", "checked"],
    ["상태를 지움", ["checked"], undefined, "checked", COPY.noToggleState],
  ])("PM-29 %s 으로 바뀌어도 누르지 않는다", async (_name, before, now, said, saidNow) => {
    const t = setup({ ...SWITCH, toggles: before }, { ...SWITCH, toggles: now }, "asking");
    await t.open();
    expect(await t.click()).toBe(flipped(said, saidNow));
    expect(t.presses()).toBe(0);
  });

  it.each(["before-mouse", "mouse"] as const)("PM-29 세션 범위로 묻지 않고 지나가는 누르기도 사이에 뒤집히면 누르지 않는다 (%s)", async (when) => {
    const t = setup(SWITCH, { ...SWITCH, toggles: ["checked"] }, when, "session");
    await t.open();
    expect(await t.click()).toBe(flipped("not checked", "checked"));
    expect([t.asked.length, t.presses()]).toEqual([0, 0]);
  });

  it("PM-29 이름까지 바뀌었으면 승인한 요소가 아니라고 말한다", async () => {
    const t = setup(SWITCH, { ...SWITCH, label: "결제하기", toggles: ["checked"] }, "asking");
    await t.open();
    expect(await t.click()).toBe(COPY.elementChanged.replace("{{n}}", "1"));
    expect(t.presses()).toBe(0);
  });

  it.each([
    ["꺼진 스위치", SWITCH],
    ["켜진 체크박스", { ...SWITCH, toggles: ["checked"] }],
    ["두 쪽이 다르게 말하는 칸", { ...SWITCH, toggles: ["checked", "unchecked"] }],
    ["보통 버튼", { ok: true, tag: "button", kind: "button", label: "열기", pageUrl: URL_P }],
  ])("바뀌지 않은 보통 누르기는 막히지 않는다: %s", async (_name, element) => {
    for (const scope of [undefined, "session"] as const) {
      const t = setup(element, element, "mouse", scope);
      await t.open();
      expect(await t.click()).toContain("Clicked");
      expect(t.presses()).toBe(1);
    }
  });

  it("익명 창은 승인한 것이 없어 뒤집혀도 누른다 — 지금처럼", async () => {
    const t = setup(SWITCH, { ...SWITCH, toggles: ["checked"] }, "mouse");
    await t.open("anonymous");
    expect(await t.click()).toContain("Clicked");
  });

  it.each([1, 2, 3])("PM-29 프레임 안의 스위치도 같다 — 설명을 %i번 들은 뒤 뒤집힘", async (heard) => {
    const t = framePageTools(
      { id: "T", url: "https://a.com/p", elements: [], children: [{ id: "G", url: "https://b.com/g", elements: [{ kind: "input:checkbox", label: "알림 받기", tag: "input" }] }] },
      { persistent: ["a.com", "b.com"].map((site) => ({ site, window: "logged-in" as const })) },
    );
    await t.open("logged-in");
    t.page.hit = { frameId: "G" };
    t.page.answers.set("describe", (doc) => ({ ...SWITCH, pageUrl: doc.url, toggles: [t.page.count("describe") > heard ? "checked" : "unchecked"] }));
    const out = await t.click(1);
    expect(t.asked).toHaveLength(1);
    if (heard === 3) return void expect(out).toContain("Clicked element 1");
    expect(out).toContain(flipped("not checked", "checked").split("{{")[0]!);
    expect(t.inputs()).toEqual([]);
  });
});
