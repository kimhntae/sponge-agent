/**
 * 버튼을 내리기 직전에 그 자리가 아직 고른(승인한) 요소인지 다시 본다 (T-1994 design §5 Q1~Q20·E1·E2, spec PM-29).
 * 가짜 CDP 는 마우스가 움직인 뒤의 답을 따로 준다 — 마우스가 닿는 순간 페이지가 덮거나 바꾸는 틈이다.
 * 한 점을 판정하는 페이지 안 규칙은 page-scripts.test.ts. 아이콘·shadow·hover 메뉴가 실제로 눌리는지는 실제 Chrome 에서만 보인다(TC-PM-29-2).
 */
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { DESCRIBE_SCRIPT, READ_SCRIPT, TARGET_SCRIPT, callScript } from "../../../../src/adapters/tools/browser/page-scripts.js";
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
const POINT = { ok: true, x: 10, y: 20, kind: "button" };
const BUTTON = { ok: true, tag: "button", kind: "button", label: "열기", pageUrl: URL_P };
const JUMP = { ok: true, tag: "a", kind: "link", label: "보기", pageUrl: URL_P, href: `${URL_P}#x` };
const PAID = { ok: false, reason: "covered", by: { tag: "button", label: "결제" } };
const GONE = { ok: false, reason: "missing" };
const WINDOWS = ["anonymous", "logged-in"] as const;

/** The sentence with its slots filled; tool names stay as placeholders for the funnel. */
const fill = (text: string, by = "") => text.split("{{n}}").join("1").replace("{{by}}", by);

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-recheck-");
});
afterEach(() => cleanupDir(home));

/** What the page answers; `moved` replaces it once the mouse has moved. An `Error` is thrown. */
interface Page {
  target?: unknown;
  element?: Record<string, unknown>;
  node?: string;
}

function setup(page: Page & { moved?: Page } = {}, over: { pressAllowed?: boolean; onAsk?: () => void } = {}) {
  const asked: ApprovalRequest[] = [];
  const logged: unknown[] = [];
  const logger = { info: (...line: unknown[]) => void logged.push(line), warn: (...line: unknown[]) => void logged.push(line) };
  const visits: VisitEntry[] = [];
  const state = { page, hasMoved: false };
  const now = (): Page => (state.hasMoved ? { ...state.page, ...state.page.moved } : state.page);
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
    let world = 100;
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_P } } }));
    cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
    cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
    cdp.handlers.set("DOM.describeNode", async () => ({ node: { nodeName: now().node ?? "BUTTON" } }));
    cdp.handlers.set("Input.dispatchMouseEvent", async (params) => {
      if (params["type"] === "mouseMoved") state.hasMoved = true;
      return {};
    });
    cdp.handlers.set("Runtime.evaluate", async (params) => {
      const expression = String(params["expression"]);
      const settle = quietSettleAnswer(expression);
      if (settle !== undefined) return settle;
      const answer = now();
      if (expression.startsWith(READ_SCRIPT)) {
        return { result: { value: { title: "A", url: URL_P, text: "x", elements: [{ n: 1, kind: "button", label: "열기" }], more: 0 } } };
      }
      if (expression.startsWith(DESCRIBE_SCRIPT)) return { result: { value: answer.element ?? BUTTON } };
      if (expression.startsWith(TARGET_SCRIPT)) {
        if (answer.target instanceof Error) throw answer.target;
        return { result: { value: "target" in answer ? answer.target : POINT } };
      }
      return { result: {} };
    });
  });
  const registry = toolRegistryForTest(
    createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: WINDOWS.map((window) => ({ site: "a.com", domain: false, window })) }), add: () => ({ ok: true }) },
      ...(over.pressAllowed ? { pressScopes: { pressAllowed: () => true, addPress: () => undefined } } : {}),
      sessionKey: KEY,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async (request) => {
        asked.push(request);
        over.onAsk?.();
        return "once";
      },
      homeDir: home,
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
      logger: logger as never,
      visits: { record: (_projectId, entry) => void visits.push(entry) },
    }),
  );
  const sent = () => fake.launched[0]!.cdp.sent;
  const mouse = () => sent().filter((c) => c.method === "Input.dispatchMouseEvent");
  const pressedLines = () => visits.filter((v) => v.outcome === "pressed");
  return {
    asked,
    logged,
    visits,
    sent,
    mouse,
    pressedLines,
    open: (window: (typeof WINDOWS)[number]) => registry.executeTool("browser_open", { url: URL_P, window }),
    read: () => registry.executeTool("browser_read", {}),
    /** The tool's text, or the failure's. */
    click: (): Promise<string> => registry.executeTool("browser_click", { element: 1 }).then(String, String),
    /** The page as it is from now on, with the mouse away from it. */
    turn: (next: Page & { moved?: Page }) => {
      state.page = next;
      state.hasMoved = false;
    },
    /** Nothing was pressed: the button never went down, and no press is in the visit log. */
    expectNoPress: (out: string, name?: string) => {
      expect(mouse().map((c) => c.params["type"]), name).toEqual(["mouseMoved"]);
      expect(pressedLines(), name).toHaveLength(0);
      expect(out, name).not.toContain("{{n}}");
      expect(out, name).not.toContain("{{by}}");
      expect(out, name).not.toContain("Clicked");
    },
  };
}

describe("browser_click — 버튼을 내리기 직전의 확인 (T-1994)", () => {
  it("Q1 바뀐 것이 없으면 확인한 그 점을 한 번 누른다", async () => {
    const t = setup();
    await t.open("anonymous");
    expect(await t.click()).toContain("Clicked");
    expect(t.mouse().map((c) => c.params["type"])).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    for (const c of t.mouse()) expect(c.params).toMatchObject({ x: 10, y: 20 });
    const rechecks = t.sent().filter((c) => String(c.params["expression"]).startsWith(TARGET_SCRIPT) && String(c.params["expression"]).includes('"at":[10,20]'));
    expect(rechecks).toHaveLength(1);
  });

  it("Q2 로그인한 창에서 승인한 요소가 그대로면 한 번 누르고 기록한다", async () => {
    const t = setup();
    await t.open("logged-in");
    expect(await t.click()).toContain("Clicked");
    expect(t.asked).toHaveLength(1);
    expect(t.mouse()).toHaveLength(3);
    expect(t.pressedLines()).toMatchObject([{ press: { label: "열기", by: "asked" } }]);
  });

  it("Q3 익명 창에서도 마우스가 닿자 다른 요소가 덮으면 누르지 않고 덮은 것을 말한다", async () => {
    const t = setup({ moved: { target: PAID } });
    await t.open("anonymous");
    const out = await t.click();
    expect(out).toBe(fill(COPY.coveredElement, 'button "결제"'));
    t.expectNoPress(out);
  });

  it("Q4 PM-29 승인한 버튼 자리를 다른 버튼이 덮으면 누르지 않고, 다시 시키면 다시 묻는다", async () => {
    const t = setup({ moved: { target: PAID } });
    await t.open("logged-in");
    const out = await t.click();
    expect(out).toBe(fill(COPY.coveredElement, 'button "결제"'));
    t.expectNoPress(out);
    expect(t.asked).toHaveLength(1);
    t.turn({});
    expect(await t.click()).toContain("Clicked");
    expect(t.asked).toHaveLength(2);
  });

  it("Q5 PM-29 승인한 버튼의 글이 마우스가 닿자 바뀌면 누르지 않는다 — 늘어나기만 해도", async () => {
    for (const label of ["결제하기", "열기 및 결제"]) {
      const t = setup({ element: { ...BUTTON, content: "열기" }, moved: { element: { ...BUTTON, label, content: label } } });
      await t.open("logged-in");
      const out = await t.click();
      expect(out, label).toBe(fill(COPY.elementChanged));
      t.expectNoPress(out, label);
    }
  });

  it("Q6 PM-29 승인한 링크의 주소가 바뀌면 글이 같아도 누르지 않는다", async () => {
    const t = setup({ element: JUMP, moved: { element: { ...JUMP, href: "https://a.com/pay" } } });
    await t.open("logged-in");
    const out = await t.click();
    expect(t.asked).toHaveLength(1);
    expect(out).toBe(fill(COPY.elementChanged));
    t.expectNoPress(out);
  });

  it("Q7 PM-29 세션 범위로 묻지 않고 지나간 누르기도 글이 바뀌거나 덮이면 누르지 않는다", async () => {
    const cases: Array<[Page, string]> = [
      [{ element: { ...BUTTON, label: "결제하기" } }, fill(COPY.elementChanged)],
      [{ target: PAID }, fill(COPY.coveredElement, 'button "결제"')],
    ];
    for (const [moved, sentence] of cases) {
      const t = setup({ moved }, { pressAllowed: true });
      await t.open("logged-in");
      const out = await t.click();
      expect(t.asked).toHaveLength(0);
      expect(out).toBe(sentence);
      t.expectNoPress(out);
    }
  });

  it("Q8 PM-29 승인한 요소가 사라지고 다른 것이 그 자리에 오면 누르지 않는다", async () => {
    for (const window of WINDOWS) {
      const t = setup({ moved: { element: GONE, target: GONE } });
      await t.open(window);
      const out = await t.click();
      expect(out, window).toBe(fill(window === "logged-in" ? COPY.elementChanged : COPY.noElement));
      t.expectNoPress(out, window);
    }
  });

  it.each(["radio", "checkbox"])("PM-29 Q8b 투명한 원래 %s: 승인한 뒤 바뀌거나 덮이거나 갈아 끼워지면 누르지 않는다 — 마우스가 닿기 전에도 뒤에도 (T-2026)", async (inputType) => {
    const field = { ok: true, tag: "input", kind: `input:${inputType}`, inputType, label: "알림 받기", pageUrl: URL_P, content: "알림 받기" };
    const still = setup({ element: field });
    await still.open("logged-in");
    expect(await still.click()).toContain("Clicked");
    expect(still.asked).toMatchObject([{ kind: "browser-action", browserAction: { action: "click", element: { kind: `input:${inputType}`, label: "알림 받기" } } }]);
    const attacks: Array<[Page, string]> = [
      [{ element: { ...field, label: "결제하기", content: "결제하기" } }, fill(COPY.elementChanged)],
      [{ element: { ...field, kind: "input:submit", inputType: "submit" } }, fill(COPY.elementChanged)],
      [{ element: GONE, target: GONE }, fill(COPY.elementChanged)],
      [{ target: PAID }, fill(COPY.coveredElement, 'button "결제"')],
    ];
    for (const [change, sentence] of attacks) {
      const late = setup({ element: field, moved: change });
      await late.open("logged-in");
      const out = await late.click();
      expect(out).toBe(sentence);
      late.expectNoPress(out);
      const early = setup({ element: field }, { onAsk: () => early.turn({ element: field, ...change }) });
      await early.open("logged-in");
      expect(await early.click()).toBe(sentence);
      expect(early.asked).toHaveLength(1);
      expect(early.mouse()).toEqual([]);
    }
  });

  it("PM-29 Q8c 승인한 버튼 위에 투명한 칸이 덮이면 누르지 않고 그 칸을 이름 댄다 (T-2026)", async () => {
    const t = setup({ moved: { target: { ok: false, reason: "covered", by: { tag: "input", label: "광고 동의" } } } });
    await t.open("logged-in");
    const out = await t.click();
    expect(out).toBe(fill(COPY.coveredElement, 'input "광고 동의"'));
    t.expectNoPress(out);
  });

  it("Q9 익명 창은 글이 바뀌어도 자리가 고른 요소면 누른다", async () => {
    const t = setup({ moved: { element: { ...BUTTON, label: "열기 (새 창)" } } });
    await t.open("anonymous");
    expect(await t.click()).toContain("Clicked");
    expect(t.mouse()).toHaveLength(3);
  });

  it("Q10 글이 바뀌어 멈춘 뒤 다시 읽고 시키면 새 글로 묻고 누른다", async () => {
    const hovered = { ...BUTTON, label: "열기 — 새 글 보기" };
    const t = setup({ moved: { element: hovered } });
    await t.open("logged-in");
    t.expectNoPress(await t.click());
    t.turn({ element: hovered });
    await t.read();
    expect(await t.click()).toContain("Clicked");
    expect(t.asked[1]).toMatchObject({ browserAction: { element: { label: "열기 — 새 글 보기" } } });
    expect(t.pressedLines()).toHaveLength(1);
  });

  it("Q11 끼어든 것이 프레임이면 덮였다가 아니라 프레임이라고 말한다", async () => {
    for (const window of WINDOWS) {
      const t = setup({ moved: { node: "IFRAME", target: { ok: false, reason: "covered", by: { tag: "iframe", label: "" } } } });
      await t.open(window);
      const out = await t.click();
      expect(out, window).toBe(fill(COPY.framedPress, "iframe"));
      t.expectNoPress(out, window);
    }
  });

  it("Q12 마지막 확인의 답을 읽을 수 없으면 누르지 않고 실패한다", async () => {
    for (const target of [undefined, {}, { ok: false, reason: "covered" }, new CdpError("timeout", "Runtime.evaluate", "no answer")]) {
      const t = setup({ moved: { target } });
      await t.open("logged-in");
      const out = await t.click();
      expect(out).toContain("Runtime.evaluate");
      t.expectNoPress(out);
    }
  });

  it("Q13 마지막 확인 중 문서가 사라졌으면 다시 읽으라고 한다", async () => {
    const t = setup({ moved: { target: new CdpError("protocol", "Runtime.evaluate", "Cannot find context") } });
    await t.open("anonymous");
    const out = await t.click();
    expect(out).toBe(COPY.staleElements);
    t.expectNoPress(out);
  });

  it("Q14 확인은 마우스를 옮긴 뒤에 하고, 덮임 확인과 버튼 사이에는 아무 명령도 없다", async () => {
    const t = setup();
    await t.open("logged-in");
    const from = t.sent().length;
    await t.click();
    const steps = t.sent().slice(from).map((c) => {
      const expression = String(c.params["expression"] ?? "");
      if (expression.startsWith(DESCRIBE_SCRIPT)) return "describe";
      if (expression.startsWith(TARGET_SCRIPT)) return expression.includes('"at":') ? "recheck" : "target";
      return String(c.params["type"] ?? c.method);
    });
    expect(steps.slice(steps.indexOf("mouseMoved"), steps.indexOf("mouseReleased") + 1)).toEqual([
      "mouseMoved",
      "Page.getLayoutMetrics",
      "DOM.getNodeForLocation",
      "DOM.describeNode",
      "describe",
      "recheck",
      "mousePressed",
      "mouseReleased",
    ]);
  });

  const MENU = { ...BUTTON, label: "메뉴", content: "메뉴하나" };
  const OPENED = { ...MENU, label: "메뉴 하나" };

  it("Q15 안에 있던 하위 메뉴가 hover 로 드러나기만 했으면 더 묻지 않고 누른다", async () => {
    for (const pressAllowed of [false, true]) {
      const t = setup({ element: MENU, moved: { element: OPENED } }, { pressAllowed });
      await t.open("logged-in");
      expect(await t.click()).toContain("Clicked");
      expect(t.asked).toHaveLength(pressAllowed ? 0 : 1);
      expect(t.mouse()).toHaveLength(3);
    }
  });

  it("E1·E2 PM-29 숨어 있다 드러난 글이 위험한 행동이면 승인했든 세션 범위든 누르지 않는다", async () => {
    for (const pressAllowed of [true, false]) {
      const held = { ...BUTTON, content: "열기결제하기" };
      const t = setup({ element: held, moved: { element: { ...held, label: "결제하기" } } }, { pressAllowed });
      await t.open("logged-in");
      const out = await t.click();
      expect(out).toBe(fill(COPY.elementChanged));
      t.expectNoPress(out);
    }
  });

  it("Q16 PM-29 글이 달라졌는데 내용을 알 수 없으면 누르지 않는다", async () => {
    const { content: _a, ...menuOnly } = MENU;
    const { content: _b, ...openedOnly } = OPENED;
    for (const [before, after] of [[menuOnly, OPENED], [MENU, openedOnly], [menuOnly, openedOnly]]) {
      const t = setup({ element: before!, moved: { element: after! } });
      await t.open("logged-in");
      const out = await t.click();
      expect(out).toBe(fill(COPY.elementChanged));
      t.expectNoPress(out);
    }
  });

  it("Q17 PM-29 내용이 같아도 주소·종류·태그·role 이 바뀌면 누르지 않는다", async () => {
    for (const change of [{ href: "https://a.com/pay" }, { kind: "link" }, { tag: "a" }, { role: "button" }]) {
      const t = setup({ element: MENU, moved: { element: { ...OPENED, ...change } } });
      await t.open("logged-in");
      const out = await t.click();
      expect(out, JSON.stringify(change)).toBe(fill(COPY.elementChanged));
      t.expectNoPress(out, JSON.stringify(change));
    }
  });

  it("Q18 PM-29 마우스를 옮기기 전의 대조는 글만 달라도 멈춘다", async () => {
    const page: Page = { element: MENU };
    const t = setup(page);
    await t.open("logged-in");
    // The approval window is where the page changes: the answer given after it is the next describe.
    const push = t.asked.push.bind(t.asked);
    t.asked.push = (...requests) => {
      page.element = OPENED;
      return push(...requests);
    };
    expect(await t.click()).toBe(fill(COPY.elementChanged));
    expect(t.asked).toHaveLength(1);
    expect(t.mouse()).toEqual([]);
  });

  it("PM-29 R1 이름을 밖에서 가져오는 선택 상자는 그 이름만 바뀌어도 누르지 않는다 — 승인한 뒤에도 세션 범위에서도 (T-2021)", async () => {
    // What the real script says of the same box before and after the page rewrites the text its name comes from.
    const describeBox = (name: string): Record<string, unknown> => {
      const { document } = parseHTML(`<html><body><p id="f">${name}</p><div id="c" role="combobox" aria-labelledby="f">사과</div></body></html>`);
      const context = vm.createContext({ document, location: { href: URL_P }, __spongeElements: [document.getElementById("c")] });
      return JSON.parse(JSON.stringify(vm.runInContext(callScript(DESCRIBE_SCRIPT, { n: 1, typing: false }), context))) as Record<string, unknown>;
    };
    for (const pressAllowed of [false, true]) {
      const t = setup({ element: describeBox("과일"), moved: { element: describeBox("채소") } }, { pressAllowed });
      await t.open("logged-in");
      const out = await t.click();
      expect(out, String(pressAllowed)).toBe(fill(COPY.elementChanged));
      t.expectNoPress(out, String(pressAllowed));
      const same = setup({ element: describeBox("과일") }, { pressAllowed });
      await same.open("logged-in");
      expect(await same.click()).toContain("Clicked");
      expect(same.pressedLines()).toMatchObject([{ press: { kind: "combobox", label: "과일: 사과" } }]);
    }
  });

  it("Q19 숨은 내용은 승인 창·방문 기록·로그·결과에 나가지 않는다", async () => {
    const t = setup({ element: { ...BUTTON, content: "열기숨은글" } });
    await t.open("logged-in");
    const out = await t.click();
    expect(out).toContain("Clicked");
    expect(t.logged.length).toBeGreaterThan(0);
    expect(JSON.stringify([t.asked, t.visits, t.logged, out])).not.toContain("숨은글");
  });

  it("Q20 글이 같으면 내용을 몰라도 누른다", async () => {
    const t = setup();
    await t.open("logged-in");
    expect(await t.click()).toContain("Clicked");
  });
});
