/**
 * 덮인 요소는 누르지 않는다 (T-1875 design §5 K1~K5). 가짜 CDP 의 누르기 대상 스크립트가 `covered` 를 돌려주면
 * 마우스·누르기 직전 읽기·관찰·누르기 기록이 하나도 돌지 않고, 결과는 덮은 요소를 이름 대는 문장이다.
 * 실제 페이지에서 덮임을 알아보는 규칙은 page-scripts.test.ts, 실제 사이트는 TC-BROWSER-01.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { DESCRIBE_SCRIPT, READ_SCRIPT, TARGET_SCRIPT, WATCH_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import type { BrowserSiteGrant } from "../../../../src/contracts/security/browser-grants.js";
import type { BrowserVisitLogPort, VisitEntry } from "../../../../src/contracts/browser/visit-log.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { fakeFleetDeps, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");
const URL_P = "https://a.com/p";
const PAGE = { title: "A", url: URL_P, text: "x", elements: [{ n: 1, kind: "button", label: "예매하기" }], more: 0 };
const BUTTON = { ok: true, tag: "button", kind: "button", label: "예매하기", pageUrl: URL_P };
const GRANTS: BrowserSiteGrant[] = [
  { site: "a.com", domain: false, window: "logged-in" },
  { site: "a.com", domain: false, window: "anonymous" },
];

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-covered-");
});
afterEach(() => cleanupDir(home));

function setup(target: Record<string, unknown>, element: Record<string, unknown> = BUTTON, answer = "once") {
  const asked: ApprovalRequest[] = [];
  const visits: VisitEntry[] = [];
  const port: BrowserVisitLogPort = { record: (_projectId, entry) => void visits.push(entry) };
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
    let world = 100;
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_P } } }));
    cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
    cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
    cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: URL_P, title: "A" }] }));
    cdp.handlers.set("Runtime.evaluate", async (params) => {
      const expression = String(params["expression"]);
      const settle = quietSettleAnswer(expression);
      if (settle !== undefined) return settle;
      if (expression.startsWith(READ_SCRIPT)) return { result: { value: PAGE } };
      if (expression.startsWith(DESCRIBE_SCRIPT)) return { result: { value: element } };
      if (expression.startsWith(TARGET_SCRIPT)) return { result: { value: target } };
      return { result: {} };
    });
  });
  const registry = toolRegistryForTest(
    createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: GRANTS }), add: () => ({ ok: true }) },
      sessionKey: KEY,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async (request) => {
        asked.push(request);
        return answer as never;
      },
      homeDir: home,
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
      now: () => new Date("2026-12-04T00:00:00Z"),
      visits: port,
    }),
  );
  const cdp = () => fake.launched[0]!.cdp;
  const sent = () => cdp().sent;
  const mouse = () => sent().filter((c) => c.method === "Input.dispatchMouseEvent");
  const evaluated = (script: string) => sent().filter((c) => c.method === "Runtime.evaluate" && String(c.params["expression"]).startsWith(script));
  const open = (window?: "logged-in") => registry.executeTool("browser_open", { url: URL_P, ...(window ? { window } : {}) });
  return { registry, asked, visits, cdp, mouse, evaluated, open };
}

const COVERED = { ok: false, reason: "covered", by: { tag: "div", label: "" } };
/** The sentence with its own slots filled; tool names stay as placeholders for the funnel to fill. */
const fill = (by: string, n = 1) => COPY.coveredElement.split("{{n}}").join(String(n)).replace("{{by}}", by);

describe("browser_click — 덮인 요소 (T-1875)", () => {
  it("K1 대상 스크립트가 좌표를 돌려주면 지금처럼 마우스 셋으로 누른다", async () => {
    const { registry, mouse, open } = setup({ ok: true, x: 10, y: 20, kind: "button" });
    await open();
    await registry.executeTool("browser_click", { element: 1 });
    expect(mouse().map((c) => c.params["type"])).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    expect(mouse()[1]!.params).toMatchObject({ x: 10, y: 20 });
  });

  it("K2 익명 창에서 덮였으면 마우스·누르기 직전 읽기·관찰·누르기 기록이 0회이고 덮은 요소를 말한다", async () => {
    const { registry, mouse, evaluated, visits, open } = setup(COVERED);
    await open();
    const readsBefore = evaluated(READ_SCRIPT).length;
    const watchesBefore = evaluated(WATCH_SCRIPT).length; // the open's own quiet wait (T-1881)
    const out = String(await registry.executeTool("browser_click", { element: 1 }));
    expect(out).toBe(fill("div"));
    expect(mouse()).toHaveLength(0);
    expect(evaluated(READ_SCRIPT)).toHaveLength(readsBefore);
    expect(evaluated(WATCH_SCRIPT)).toHaveLength(watchesBefore);
    expect(visits.filter((v) => v.outcome === "pressed")).toHaveLength(0);
  });

  it("PM-29 로그인한 창에서 승인한 요소 자리를 다른 요소가 덮으면 승인 뒤에도 누르지 않는다 (T-1875)", async () => {
    const { registry, asked, mouse, evaluated, visits, open } = setup(COVERED);
    await open("logged-in");
    const readsBefore = evaluated(READ_SCRIPT).length;
    const watchesBefore = evaluated(WATCH_SCRIPT).length; // the open's own quiet wait (T-1881)
    const out = String(await registry.executeTool("browser_click", { element: 1 }));
    expect(asked.filter((a) => a.kind === "browser-action")).toHaveLength(1);
    expect(out).toBe(fill("div"));
    expect(mouse()).toHaveLength(0);
    expect(evaluated(READ_SCRIPT)).toHaveLength(readsBefore);
    expect(evaluated(WATCH_SCRIPT)).toHaveLength(watchesBefore);
    expect(visits.filter((v) => v.outcome === "pressed")).toHaveLength(0);
  });

  it.each(["combobox", "radio", "switch"])("PM-29 K9 로그인한 창의 %s 도 승인을 묻고, 그 자리를 다른 요소가 덮으면 누르지 않는다 (T-2021)", async (role) => {
    const { registry, asked, mouse, open } = setup(COVERED, { ok: true, tag: "div", role, kind: role, label: "과일: 사과", pageUrl: URL_P });
    await open("logged-in");
    expect(String(await registry.executeTool("browser_click", { element: 1 }))).toBe(fill("div"));
    expect(asked.filter((a) => a.kind === "browser-action")).toHaveLength(1);
    expect(mouse().filter((c) => c.params["type"] === "mousePressed")).toHaveLength(0);
  });

  it.each(["radio", "checkbox"])("PM-29 K10 로그인한 창의 투명한 원래 %s 는 승인한 뒤에만 한 번 눌리고, 거부하거나 덮였으면 눌리지 않는다 (T-2026)", async (inputType) => {
    const element = { ok: true, tag: "input", kind: `input:${inputType}`, inputType, label: "서울", pageUrl: URL_P };
    const point = { ok: true, x: 10, y: 20, kind: `input:${inputType}` };
    for (const [target, answer, presses] of [[point, "once", 1], [point, "deny", 0], [COVERED, "once", 0]] as const) {
      const { registry, asked, mouse, open } = setup(target, element, answer);
      await open("logged-in");
      const out = String(await registry.executeTool("browser_click", { element: 1 }));
      expect(asked.filter((a) => a.kind === "browser-action")).toHaveLength(1);
      expect(mouse().filter((c) => c.params["type"] === "mousePressed")).toHaveLength(presses);
      if (target === COVERED) expect(out).toBe(fill("div"));
    }
  });

  it("K4 덮은 요소는 태그·role·이름 모양으로 결과 글에 실린다", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ tag: "div", label: "" }, "div"],
      [{ tag: "div", label: "오늘은 그만 보기 닫기" }, 'div "오늘은 그만 보기 닫기"'],
      [{ tag: "div", role: "dialog", label: "공지" }, 'div[role=dialog] "공지"'],
    ];
    for (const [by, shown] of cases) {
      const { registry, open } = setup({ ok: false, reason: "covered", by });
      await open();
      const out = String(await registry.executeTool("browser_click", { element: 1 }));
      expect(out).toBe(fill(shown));
      expect(out).not.toContain("{{n}}");
      expect(out).not.toContain("{{by}}");
    }
  });

  it("K5 browser_type 은 지금처럼 글을 넣는다", async () => {
    const { registry, cdp, open } = setup({ ok: true, x: 10, y: 20, kind: "input:search" });
    await open();
    await registry.executeTool("browser_type", { element: 1, text: "강남" });
    expect(cdp().sent.some((c) => c.method === "Input.insertText" && c.params["text"] === "강남")).toBe(true);
  });
});
