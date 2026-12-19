/**
 * 로그인한 창에서는 포커스가 승인한 칸에 있을 때만 글자와 Enter 를 보낸다 (T-2003 design §5 T3-20~T3-29, spec PM-29).
 * 가짜 CDP 가 포커스 물음에 차례로 답한다: 1 = 글자 직전, 2 = Enter 직전. 포커스를 알아보는 페이지 안 규칙은 page-scripts.test.ts,
 * 판정 표는 browser-keys.test.ts. 실제 페이지의 포커스는 실제 Chrome 에서만 보인다(TC-PM-29-2).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { DESCRIBE_SCRIPT, FOCUS_SCRIPT, READ_SCRIPT, TARGET_SCRIPT, WATCH_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { CdpError } from "../../../../src/platform/browser/cdp.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { fakeFleetDeps, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

const COPY = MODEL_COPY.results.browser;
const URL_P = "https://a.com/p";
const FIELD = { ok: true, tag: "input", kind: "input:text", inputType: "text", label: "검색", fieldName: "검색", pageUrl: URL_P };
const HOLDER = { place: "chosen", tag: "input", inputType: "text", name: "검색", by: { tag: "input", label: "검색" } };
const held = (over: Record<string, unknown> = {}) => ({ ok: true, holder: { ...HOLDER, ...over } });
const on = (tag: string, label: string) => held({ place: "elsewhere", by: { tag, label } });
const FRAMED = { ok: false, reason: "frame", by: { tag: "iframe", label: "" } };
const WINDOWS = ["anonymous", "logged-in"] as const;

/** The sentence with its slots filled; tool names stay as placeholders for the funnel. */
const fill = (text: string, by = "") => text.split("{{n}}").join("1").replace("{{by}}", by);

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-focus-");
});
afterEach(() => cleanupDir(home));

/** `focus`: the answers to the focus question in order (the last one repeats); an `Error` is thrown. */
function setup(focus: unknown[] = [held()]) {
  const asked: ApprovalRequest[] = [];
  const page = { focus, asks: 0, element: FIELD as Record<string, unknown> };
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
    let world = 100;
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_P } } }));
    cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
    cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
    cdp.handlers.set("Runtime.evaluate", async (params) => {
      const expression = String(params["expression"]);
      if (expression.startsWith(FOCUS_SCRIPT)) {
        const answer = page.focus[Math.min(page.asks, page.focus.length - 1)];
        page.asks += 1;
        if (answer instanceof Error) throw answer;
        return { result: { value: answer } };
      }
      const settle = quietSettleAnswer(expression);
      if (settle !== undefined) return settle;
      if (expression.startsWith(READ_SCRIPT)) {
        return { result: { value: { title: "A", url: URL_P, text: "x", elements: [{ n: 1, kind: "input:text", label: "검색" }], more: 0 } } };
      }
      if (expression.startsWith(DESCRIBE_SCRIPT)) return { result: { value: page.element } };
      if (expression.startsWith(TARGET_SCRIPT)) return { result: { value: { ok: true, x: 10, y: 20, kind: "input:text" } } };
      return { result: {} };
    });
  });
  const registry = toolRegistryForTest(
    createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: WINDOWS.map((window) => ({ site: "a.com", domain: false, window })) }), add: () => ({ ok: true }) },
      sessionKey: normalizeStoreSessionKey("project:daily:cli"),
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async (request) => {
        asked.push(request);
        return "once";
      },
      homeDir: home,
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
    }),
  );
  const sent = () => fake.launched[0]!.cdp.sent;
  /** What was sent since the window opened: the scripts by name, the input commands by type. */
  let from = 0;
  const steps = () =>
    sent().slice(from).map((c) => {
      const expression = String(c.params["expression"] ?? "");
      if (expression.startsWith(FOCUS_SCRIPT)) return `focus${expression.slice(FOCUS_SCRIPT.length)}`;
      for (const [name, script] of [["target", TARGET_SCRIPT], ["describe", DESCRIBE_SCRIPT], ["read", READ_SCRIPT], ["watch", WATCH_SCRIPT]] as const) {
        if (expression.startsWith(script)) return name;
      }
      return String(c.params["type"] ?? c.method);
    });
  const input = () => steps().filter((s) => s === "Input.insertText" || s.startsWith("key"));
  const open = async (window: (typeof WINDOWS)[number]) => {
    await registry.executeTool("browser_open", { url: URL_P, window });
    from = sent().length;
  };
  const type = (submit = true): Promise<string> => registry.executeTool("browser_type", { element: 1, text: "강남", ...(submit ? { submit } : {}) }).then(String, String);
  return { asked, page, steps, input, open, type };
}

const FIELD_ASK = 'focus({"n":1,"field":true})';

describe("browser_type — 포커스가 승인한 칸에 있는가 (T-2003)", () => {
  it("T3-20 PM-29 익명 창은 지금처럼 Enter 직전에만, 지금 인자로 묻는다", async () => {
    const submit = setup([{ ok: true }]);
    await submit.open("anonymous");
    await submit.type();
    const order = submit.steps();
    expect(order.slice(0, order.indexOf("keyUp") + 1)).toEqual(["target", "Input.insertText", "read", "watch", 'focus({"n":1})', "keyDown", "keyUp"]);
    const plain = setup([{ ok: true }]);
    await plain.open("anonymous");
    await plain.type(false);
    expect(plain.steps()).toEqual(["target", "Input.insertText"]);
  });

  it("T3-21 PM-29 로그인한 창은 글자 직전과 Enter 직전에 묻고, 그대로이거나 같은 칸이 다시 그려졌으면 보낸다", async () => {
    for (const second of [held(), held({ place: "redrawn" })]) {
      const t = setup([held(), second]);
      await t.open("logged-in");
      expect(await t.type()).toContain("pressed Enter");
      const order = t.steps();
      expect(order.slice(order.indexOf("target"), order.indexOf("keyUp") + 1)).toEqual([
        "target", FIELD_ASK, "Input.insertText", "read", "watch", FIELD_ASK, "keyDown", "keyUp",
      ]);
      expect(t.asked).toHaveLength(1);
    }
  });

  it("T3-22 PM-29 글자 직전에 다른 곳이 쥐었으면 아무 키도 보내지 않고 무엇인지 말한다", async () => {
    for (const [tag, label, by] of [["input", "송금 메모", 'input "송금 메모"'], ["button", "결제", 'button "결제"'], ["body", "", "body"]] as const) {
      const t = setup([on(tag, label)]);
      await t.open("logged-in");
      expect(await t.type(), tag).toBe(fill(COPY.strayType, by));
      expect(t.input(), tag).toEqual([]);
    }
  });

  it("T3-23 PM-29 글자를 넣은 뒤 버튼이 쥐었으면 Enter 만 보내지 않고 글자는 들어갔다고 말한다", async () => {
    const t = setup([held(), on("button", "결제")]);
    await t.open("logged-in");
    const out = await t.type();
    expect(out).toBe(fill(COPY.straySubmit, 'button "결제"'));
    expect(out).toMatch(/^Typed into element 1, but Enter was not pressed/);
    expect(t.input()).toEqual(["Input.insertText"]);
  });

  it("T3-24·T3-28 PM-29 승인한 칸의 이름이나 종류가 바뀌었으면 그 단계부터 보내지 않고 지금 모습을 말한다", async () => {
    for (const [change, by] of [[{ name: "송금 금액" }, 'input:text "송금 금액"'], [{ inputType: "password" }, 'input:password "검색"']] as const) {
      const before = setup([held(change)]);
      await before.open("logged-in");
      const refused = await before.type();
      expect(refused).toBe(fill(COPY.renamedType, by));
      expect(refused).not.toMatch(/name changed|renamed/i);
      expect(before.input()).toEqual([]);
      const after = setup([held(), held(change)]);
      await after.open("logged-in");
      const typed = await after.type();
      expect(typed).toBe(fill(COPY.renamedSubmit, by));
      expect(typed).not.toMatch(/name changed|renamed/i);
      expect(after.input()).toEqual(["Input.insertText"]);
    }
  });

  it("T3-25 PM-29 로그인한 창의 프레임은 지금 문장 그대로 막는다", async () => {
    const before = setup([FRAMED]);
    await before.open("logged-in");
    expect(await before.type()).toBe(fill(COPY.framedType, "iframe"));
    expect(before.input()).toEqual([]);
    const after = setup([held(), FRAMED]);
    await after.open("logged-in");
    expect(await after.type()).toBe(fill(COPY.framedSubmit, "iframe"));
    expect(after.input()).toEqual(["Input.insertText"]);
  });

  it("T3-26 PM-29 제출 없는 치기는 한 번만 묻고 글자만 보낸다", async () => {
    const t = setup();
    await t.open("logged-in");
    expect(await t.type(false)).toBe(fill(COPY.typed));
    expect(t.input()).toEqual(["Input.insertText"]);
    expect(t.page.asks).toBe(1);
  });

  it("T3-27 PM-29 답이 오류이거나 읽을 수 없거나 쥔 칸이 빠졌으면 그 뒤를 보내지 않는다", async () => {
    for (const bad of [{}, undefined, { ok: true }, new CdpError("protocol", "Runtime.evaluate", "nope")]) {
      const before = setup([bad]);
      await before.open("logged-in");
      expect(await before.type()).not.toMatch(/^Typed/);
      expect(before.input()).toEqual([]);
      const after = setup([held(), bad]);
      await after.open("logged-in");
      expect(await after.type()).not.toMatch(/pressed Enter/);
      expect(after.input()).toEqual(["Input.insertText"]);
    }
  });

  it("T3-29 PM-29 막힌 뒤 다시 시키면 지금 이름으로 다시 묻고, 그 칸이면 친다", async () => {
    const t = setup([held({ name: "송금 금액" })]);
    await t.open("logged-in");
    await t.type(false);
    expect(t.input()).toEqual([]);
    t.page.element = { ...FIELD, label: "송금 금액", fieldName: "송금 금액" };
    await t.type(false);
    expect(t.asked).toHaveLength(2);
    expect(t.asked[1]).toMatchObject({ browserAction: { element: { label: "송금 금액" } } });
    expect(t.input()).toEqual(["Input.insertText"]);
  });

  it("C-01 새 문장은 글자가 들어갔는지를 사실대로 말하고 빈칸을 남기지 않는다", () => {
    for (const text of [COPY.strayType, COPY.renamedType]) expect(text).toMatch(/^Not typed — /);
    for (const text of [COPY.straySubmit, COPY.renamedSubmit]) expect(text).toMatch(/^Typed into element \{\{n\}\}, but Enter was not pressed — /);
    expect(COPY.nowAsked).toMatch(/^Not pressed — /);
    for (const text of [COPY.strayType, COPY.straySubmit, COPY.renamedType, COPY.renamedSubmit, COPY.nowAsked]) {
      expect(fill(text, "x").replace(/\{\{tool:\w+\}\}/g, "")).not.toContain("{{");
    }
  });
});
