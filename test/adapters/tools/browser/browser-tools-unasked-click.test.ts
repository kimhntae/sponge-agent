/**
 * 묻지 않고 지나간 링크·탭이 누르기 직전에 물어야 하는 것으로 바뀌었으면 누르지 않는다 (T-2004 design §5 T4-01~T4-10, spec PM-29).
 * 가짜 CDP 가 요소 설명에 차례로 답한다: 묻는지 정할 때 → 마우스를 옮기기 전 → 마우스가 닿은 뒤.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { DESCRIBE_SCRIPT, READ_SCRIPT, TARGET_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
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
const URL_P = "https://a.com/p";
const LINK = { ok: true, tag: "a", kind: "link", label: "다음 쪽", pageUrl: URL_P, href: "https://a.com/next" };
const { href: _href, ...NO_ADDRESS } = LINK;
const TAB = { ok: true, tag: "button", kind: "button", role: "tab", label: "후기", pageUrl: URL_P };
const { role: _role, ...PLAIN_BUTTON } = TAB;
const WINDOWS = ["anonymous", "logged-in"] as const;
const fill = (text: string) => text.split("{{n}}").join("1");

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-unasked-");
});
afterEach(() => cleanupDir(home));

/** `describes`: the element at each look, the last one repeating; an `Error` is thrown. */
function setup(describes: unknown[], answer: "once" | "deny" = "deny") {
  const asked: ApprovalRequest[] = [];
  const visits: VisitEntry[] = [];
  let looks = 0;
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
    let world = 100;
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_P } } }));
    cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
    cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
    cdp.handlers.set("Runtime.evaluate", async (params) => {
      const expression = String(params["expression"]);
      const settle = quietSettleAnswer(expression);
      if (settle !== undefined) return settle;
      if (expression.startsWith(READ_SCRIPT)) {
        return { result: { value: { title: "A", url: URL_P, text: "x", elements: [{ n: 1, kind: "link", label: "다음 쪽" }], more: 0 } } };
      }
      if (expression.startsWith(DESCRIBE_SCRIPT)) {
        const value = describes[Math.min(looks, describes.length - 1)];
        looks += 1;
        if (value instanceof Error) throw value;
        return { result: { value } };
      }
      if (expression.startsWith(TARGET_SCRIPT)) return { result: { value: { ok: true, x: 10, y: 20, kind: "a" } } };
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
        return answer;
      },
      homeDir: home,
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
      visits: { record: (_projectId, entry) => void visits.push(entry) },
    }),
  );
  const mouse = () => fake.launched[0]!.cdp.sent.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params["type"]);
  return {
    asked,
    mouse,
    open: (window: (typeof WINDOWS)[number] = "logged-in") => registry.executeTool("browser_open", { url: URL_P, window }),
    click: (): Promise<string> => registry.executeTool("browser_click", { element: 1 }).then(String, String),
    pressedLines: () => visits.filter((v) => v.outcome === "pressed"),
  };
}

const PRESSED = ["mouseMoved", "mousePressed", "mouseReleased"];
const CHANGES: Array<[string, Record<string, unknown>]> = [
  ["주소를 잃음", NO_ADDRESS],
  ["버튼 역할", { ...LINK, role: "button" }],
  ["javascript:", { ...LINK, href: "javascript:pay()" }],
  ["같은 문서 안", { ...LINK, href: `${URL_P}#pay` }],
];

describe("browser_click — 묻지 않고 지나간 요소 (T-2004)", () => {
  it("T4-01·T4-02 PM-29 그대로이거나 주소·글만 달라진 링크와 탭은 묻지 않고 한 번 누른다", async () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [LINK, LINK],
      [TAB, TAB],
      [LINK, { ...LINK, href: "https://a.com/next?utm_source=x" }],
      [LINK, { ...LINK, href: "https://b.com/other" }],
      [LINK, { ...LINK, label: "다음 쪽 (2)" }],
    ];
    for (const [first, hovered] of cases) {
      const t = setup([first, first, hovered]);
      await t.open();
      expect(await t.click(), JSON.stringify(hovered)).toContain("Clicked");
      expect(t.mouse()).toEqual(PRESSED);
      expect(t.asked).toHaveLength(0);
    }
  });

  it("T4-03·T4-05·T4-10 PM-29 마우스가 닿자 물어야 하는 것이 됐으면 누르지도 기록하지도 않고 이유를 말한다", async () => {
    for (const [name, first, changed] of [...CHANGES.map(([n, c]) => [n, LINK, c] as const), ["탭이 버튼", TAB, PLAIN_BUTTON] as const]) {
      const t = setup([first, first, changed]);
      await t.open();
      expect(await t.click(), name).toBe(fill(COPY.nowAsked));
      expect(t.mouse(), name).toEqual(["mouseMoved"]);
      expect(t.asked, name).toHaveLength(0);
      expect(t.pressedLines(), name).toHaveLength(0);
    }
  });

  it("T4-04 PM-29 마우스를 옮기기 전에 이미 바뀌었으면 마우스도 옮기지 않는다", async () => {
    for (const [name, changed] of CHANGES) {
      const t = setup([LINK, changed]);
      await t.open();
      expect(await t.click(), name).toBe(fill(COPY.nowAsked));
      expect(t.mouse(), name).toEqual([]);
    }
  });

  it("T4-06 PM-29 페이지 주소가 바뀌어 링크가 지금 문서 안을 가리키면 누르지 않는다", async () => {
    const t = setup([LINK, LINK, { ...LINK, pageUrl: "https://a.com/next", href: "https://a.com/next#pay" }]);
    await t.open();
    expect(await t.click()).toBe(fill(COPY.nowAsked));
    expect(t.mouse()).toEqual(["mouseMoved"]);
  });

  it("T4-07 PM-29 막힌 뒤 다시 시키면 묻고, 거부하면 누르지 않는다", async () => {
    const t = setup([LINK, LINK, NO_ADDRESS]);
    await t.open();
    await t.click();
    expect(await t.click()).toBe(COPY.actionDenied);
    expect(t.asked).toHaveLength(1);
    expect(t.mouse()).toEqual(["mouseMoved"]);
  });

  it("T4-08 다시 볼 때 사라졌으면 그 이유를 말하고, 답을 읽을 수 없으면 누르지 않는다", async () => {
    const gone = setup([LINK, LINK, { ok: false, reason: "missing" }]);
    await gone.open();
    expect(await gone.click()).toBe(fill(COPY.noElement));
    expect(gone.mouse()).toEqual(["mouseMoved"]);
    for (const bad of [undefined, {}, new CdpError("timeout", "Runtime.evaluate", "no answer")]) {
      const t = setup([LINK, LINK, bad]);
      await t.open();
      expect(await t.click()).not.toContain("Clicked");
      expect(t.mouse()).toEqual(["mouseMoved"]);
    }
  });

  it("T4-09 PM-29 익명 창은 바뀌어도 지금처럼 누른다", async () => {
    for (const [name, changed] of CHANGES) {
      const t = setup([LINK, LINK, changed]);
      await t.open("anonymous");
      expect(await t.click(), name).toContain("Clicked");
      expect(t.mouse(), name).toEqual(PRESSED);
    }
  });
});
