/**
 * 프레임 안의 것은 누르지도 치지도 않는다 (T-1989 design §5 F12~F26, spec PM-29). 누를 자리나 포커스가 프레임이면 마우스를
 * 내리지 않고 글자·Enter 를 보내지 않으며, 결과가 이유를 말한다. 가짜 CDP 는 적어 준 답만 하므로 실제 Chrome 의 답은 보지 못한다.
 * 프레임을 알아보는 페이지 안 규칙은 page-scripts.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { DESCRIBE_SCRIPT, FOCUS_SCRIPT, READ_SCRIPT, TARGET_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { CdpError } from "../../../../src/platform/browser/cdp.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import type { VisitEntry } from "../../../../src/contracts/browser/visit-log.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { fakeFleetDeps, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");
const URL_P = "https://a.com/p";
const POINT = { ok: true, x: 10, y: 20, kind: "a" };
const FRAMED = { ok: false, reason: "frame", by: { tag: "iframe", label: "" } };
const LINK = { ok: true, tag: "a", kind: "link", label: "다음 쪽", pageUrl: URL_P, href: "https://a.com/next" };
const BUTTON = { ok: true, tag: "button", kind: "button", label: "열기", pageUrl: URL_P };
const FIELD = { ok: true, tag: "input", kind: "input:text", inputType: "text", label: "검색", pageUrl: URL_P };
const WINDOWS = ["anonymous", "logged-in"] as const;
const CHECKS = ["Page.getLayoutMetrics", "DOM.getNodeForLocation", "DOM.describeNode"] as const;

/** The sentence up to its first slot, so the assertion does not repeat the whole text. */
const startOf = (text: string, n = 1) => text.split("{{n}}").join(String(n)).split("{{")[0]!;

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-framed-");
});
afterEach(() => cleanupDir(home));

interface Spec {
  target?: unknown;
  element?: Record<string, unknown>;
  /** The answers to the focus check asked right before Enter; an `Error` is thrown. */
  focus?: unknown;
  /** Replaces one hit-check command's answer. */
  hit?: Partial<Record<(typeof CHECKS)[number], (params: Record<string, unknown>) => Record<string, unknown>>>;
}

function setup(spec: Spec = {}) {
  const asked: ApprovalRequest[] = [];
  const visits: VisitEntry[] = [];
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
    let world = 100;
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_P } } }));
    cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
    cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
    for (const method of CHECKS) {
      const answer = spec.hit?.[method];
      if (answer) cdp.handlers.set(method, async (params) => answer(params));
    }
    cdp.handlers.set("Runtime.evaluate", async (params) => {
      const expression = String(params["expression"]);
      if (expression.startsWith(FOCUS_SCRIPT)) {
        if (spec.focus instanceof Error) throw spec.focus;
        return { result: { value: "focus" in spec ? spec.focus : { ok: true } } };
      }
      const settle = quietSettleAnswer(expression);
      if (settle !== undefined) return settle;
      if (expression.startsWith(READ_SCRIPT)) {
        return { result: { value: { title: "A", url: URL_P, text: "x", elements: [{ n: 1, kind: "link", label: "다음 쪽" }], more: 0 } } };
      }
      if (expression.startsWith(DESCRIBE_SCRIPT)) return { result: { value: spec.element ?? LINK } };
      if (expression.startsWith(TARGET_SCRIPT)) {
        if (spec.target instanceof Error) throw spec.target;
        return { result: { value: "target" in spec ? spec.target : POINT } };
      }
      return { result: {} };
    });
  });
  const registry = toolRegistryForTest(
    createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: WINDOWS.map((window) => ({ site: "a.com", domain: false, window })) }), add: () => ({ ok: true }) },
      sessionKey: KEY,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async (request) => {
        asked.push(request);
        return "once";
      },
      homeDir: home,
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
      visits: { record: (_projectId, entry) => void visits.push(entry) },
    }),
  );
  const sent = () => fake.launched[0]!.cdp.sent;
  const input = () => sent().filter((c) => c.method.startsWith("Input.")).map((c) => (c.params["type"] === undefined ? c.method : String(c.params["type"])));
  const open = (window: (typeof WINDOWS)[number]) => registry.executeTool("browser_open", { url: URL_P, window });
  /** The tool's text, or the failure's. */
  const run = (name: string, args: Record<string, unknown>): Promise<string> => registry.executeTool(name, args).then(String, String);
  const pressedLines = () => visits.filter((v) => v.outcome === "pressed");
  return { asked, sent, input, open, run, pressedLines };
}

const childFrame = () => ({ backendNodeId: 5, frameId: "CHILD" });
const named = (nodeName: string) => () => ({ node: { nodeName } });

describe("browser_click — 누를 자리의 프레임 (T-1989)", () => {
  it("F12·F19·F20 PM-29 자리에 프레임이 있으면 두 창 모두 묻지도 누르지도 않고 이유를 말한다", async () => {
    for (const window of WINDOWS) {
      const t = setup({ target: FRAMED });
      await t.open(window);
      const out = await t.run("browser_click", { element: 1 });
      expect(out, window).toContain(startOf(COPY.framedPress));
      expect(out, window).toContain("iframe");
      expect(out, window).not.toContain("{{n}}");
      expect(t.asked, window).toHaveLength(0);
      expect(t.input(), window).toEqual([]);
      expect(t.pressedLines(), window).toHaveLength(0);
    }
  });

  it("F13·F19·F20 PM-29 판정한 뒤 끼어든 프레임이면 마우스를 옮기기만 하고 내리지 않는다", async () => {
    for (const window of WINDOWS) {
      const t = setup({ hit: { "DOM.describeNode": named("IFRAME") } });
      await t.open(window);
      const out = await t.run("browser_click", { element: 1 });
      expect(t.input(), window).toEqual(["mouseMoved"]);
      expect(out, window).toContain(startOf(COPY.framedPress));
      expect(t.pressedLines(), window).toHaveLength(0);
    }
  });

  it("F14 그 점의 노드가 자식 프레임의 것이면 보통 요소라도 누르지 않는다", async () => {
    const t = setup({ hit: { "DOM.getNodeForLocation": childFrame, "DOM.describeNode": named("BUTTON") } });
    await t.open("logged-in");
    expect(await t.run("browser_click", { element: 1 })).toContain(startOf(COPY.framedPress));
    expect(t.input()).toEqual(["mouseMoved"]);
  });

  it("F15 프레임 태그는 대소문자와 무관하게 알아본다", async () => {
    for (const tag of ["IFRAME", "FRAME", "OBJECT", "EMBED", "FENCEDFRAME", "iframe", "embed"]) {
      const t = setup({ hit: { "DOM.describeNode": named(tag) } });
      await t.open("anonymous");
      await t.run("browser_click", { element: 1 });
      expect(t.input(), tag).toEqual(["mouseMoved"]);
    }
  });

  it("F16 보통 요소는 스크롤을 더한 점을 물은 뒤 창 좌표로 누른다", async () => {
    const t = setup({
      hit: { "Page.getLayoutMetrics": () => ({ cssVisualViewport: { pageX: 40, pageY: 900, clientWidth: 1200, clientHeight: 800 } }), "DOM.describeNode": named("svg") },
    });
    await t.open("logged-in");
    const from = t.sent().length;
    await t.run("browser_click", { element: 1 });
    const steps = t.sent().slice(from).filter((c) => c.method.startsWith("Input.") || CHECKS.some((m) => m === c.method));
    expect(steps.map((c) => c.params["type"] ?? c.method)).toEqual(["mouseMoved", ...CHECKS, "mousePressed", "mouseReleased"]);
    expect(steps[2]!.params).toMatchObject({ x: 50, y: 920 });
    expect(steps[2]!.params["ignorePointerEventsNone"]).not.toBe(true);
    expect(steps[4]!.params).toMatchObject({ x: 10, y: 20 });
    expect(t.pressedLines()).toHaveLength(0); // an unasked link is not a recorded press, as before
  });

  it("F17 확인의 답이 오류이거나 읽을 수 없으면 누르지 않고 실패한다", async () => {
    for (const method of CHECKS) {
      for (const answer of [() => ({}), () => { throw new CdpError("protocol", method, "nope"); }]) {
        const t = setup({ element: BUTTON, hit: { [method]: answer } });
        await t.open("logged-in");
        const out = await t.run("browser_click", { element: 1 });
        expect(t.input(), method).toEqual(["mouseMoved"]);
        expect(out, method).toContain(method);
        expect(out, method).not.toContain("Clicked");
        expect(t.pressedLines(), method).toHaveLength(0);
      }
    }
  });

  it("F18 PM-29 승인한 버튼 자리에 프레임이 끼어들면 누르지 않고, 다시 시키면 다시 묻는다", async () => {
    const t = setup({ element: BUTTON, hit: { "DOM.describeNode": named("IFRAME") } });
    await t.open("logged-in");
    expect(await t.run("browser_click", { element: 1 })).toContain(startOf(COPY.framedPress));
    expect(t.asked).toHaveLength(1);
    expect(t.pressedLines()).toHaveLength(0);
    await t.run("browser_click", { element: 1 });
    expect(t.asked).toHaveLength(2);
    expect(t.input()).toEqual(["mouseMoved", "mouseMoved"]);
  });
});

describe("browser_type — 포커스가 프레임으로 넘어감 (T-1989)", () => {
  const type = { element: 1, text: "강남", submit: true };

  it("F21 PM-29 포커스를 준 직후 프레임이면 두 창 모두 글자도 Enter 도 보내지 않는다", async () => {
    for (const window of WINDOWS) {
      const t = setup({ target: FRAMED, element: FIELD });
      await t.open(window);
      const out = await t.run("browser_type", type);
      expect(t.input(), window).toEqual([]);
      expect(out, window).toContain(startOf(COPY.framedType));
    }
  });

  it("F23 포커스가 보통 칸이면 글자와 Enter 가 간다", async () => {
    const t = setup({ element: FIELD });
    await t.open("anonymous");
    await t.run("browser_type", type);
    expect(t.input()).toEqual(["Input.insertText", "keyDown", "keyUp"]);
  });

  it("F25 글자를 넣은 뒤 포커스가 프레임으로 갔으면 Enter 를 보내지 않고, 글자는 들어갔다고 말한다", async () => {
    const t = setup({ element: FIELD, focus: FRAMED });
    await t.open("anonymous");
    const out = await t.run("browser_type", type);
    expect(t.input()).toEqual(["Input.insertText"]);
    expect(out).toContain(startOf(COPY.framedSubmit));
    expect(out).toMatch(/Typed into element 1, but Enter was not pressed/);
    expect(out).not.toContain("pressed Enter");
  });

  it("F26 포커스 확인이 오류이거나 읽을 수 없으면 그 뒤를 보내지 않는다", async () => {
    const broken = () => new CdpError("protocol", "Runtime.evaluate", "nope");
    for (const bad of [{}, undefined, broken()]) {
      const before = setup({ element: FIELD, target: bad });
      await before.open("anonymous");
      await before.run("browser_type", type);
      expect(before.input()).toEqual([]);
      const after = setup({ element: FIELD, focus: bad });
      await after.open("anonymous");
      await after.run("browser_type", type);
      expect(after.input()).toEqual(["Input.insertText"]);
    }
  });
});
