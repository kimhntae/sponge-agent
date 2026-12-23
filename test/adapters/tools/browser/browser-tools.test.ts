/**
 * 브라우저 도구 8개 — 승인·주소·명령 열·결과 (spec PM-26~PM-28, T-046 design §5 R-11·R-13·E1·E4).
 * Chrome 대신 가짜 CDP 가 명령을 기록하고 정해 둔 답을 준다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserTools, RESPONSE_PREVIEW_CHARS, type BrowserToolOptions } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { DESCRIBE_SCRIPT, FOCUS_SCRIPT, PAGE_SCRIPTS, READ_SCRIPT, SCROLL_SCRIPT, SETTLE_PROBE_SCRIPT, TARGET_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import type { BrowserPressScopes, BrowserSiteGrant } from "../../../../src/contracts/security/browser-grants.js";
import type { BrowserVisitLogPort, VisitEntry } from "../../../../src/contracts/browser/visit-log.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { BROWSER_TOOL_NAMES } from "../../../../src/contracts/tools/browser.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { FakeCdp, fakeFleetDeps, flush, focusOn, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest, type TestToolRegistry } from "../../../helpers/test-tool-registry.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");

type PageSpec = {
  title: string;
  url: string;
  text: string;
  elements: Array<{ n: number; kind: string; label: string; href?: string; states?: string[]; current?: string; title?: string }>;
};

function answerPage(cdp: FakeCdp, page: PageSpec, target: Record<string, unknown> = { ok: true, x: 10, y: 20, kind: "a" }) {
  let world = 100;
  cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: page.url } } }));
  cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
  cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
  cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: page.url, title: page.title }] }));
  cdp.handlers.set("Runtime.evaluate", async (params) => {
    const expression = String(params["expression"]);
    const settle = quietSettleAnswer(expression);
    if (settle !== undefined) return settle;
    if (expression.startsWith(READ_SCRIPT)) return { result: { value: { ...page, more: 0 } } };
    if (expression.startsWith(FOCUS_SCRIPT)) return { result: { value: { ok: true } } };
    if (expression.startsWith(TARGET_SCRIPT)) return { result: { value: target } };
    if (expression.startsWith(SCROLL_SCRIPT)) return { result: { value: { y: 640, max: 4000 } } };
    return { result: {} };
  });
}

const PAGE: PageSpec = {
  title: "매물",
  url: "https://fin.land.naver.com/complexes/1",
  text: "아파트 매물 목록",
  elements: [
    { n: 1, kind: "link", label: "다음", href: "https://fin.land.naver.com/complexes/2" },
    { n: 2, kind: "input:search", label: "검색" },
  ],
};

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-tools-");
});
afterEach(() => cleanupDir(home));

function setup(over: Partial<BrowserToolOptions> & { answer?: string; page?: PageSpec; target?: Record<string, unknown>; resolved?: string[] } = {}) {
  const asked: ApprovalRequest[] = [];
  const recorded: Array<{ grant: BrowserSiteGrant; scope: string }> = [];
  const session: BrowserSiteGrant[] = [];
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => answerPage(cdp, over.page ?? PAGE, over.target));
  const fleet = new BrowserFleet(fake.deps);
  const registry = toolRegistryForTest(createBrowserTools({
    fleet,
    windows: new BrowserWindows(),
    grants: {
      view: () => ({ session, persistent: [] }),
      add: (_key, grant, scope) => {
        recorded.push({ grant, scope });
        session.push(grant);
        return { ok: true };
      },
    },
    sessionKey: KEY,
    getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
    channelType: () => "cli",
    requestApproval: async (request) => {
      asked.push(request);
      return (over.answer ?? "once") as never;
    },
    homeDir: home,
    resolveHost: async () => over.resolved ?? ["93.184.216.34"],
    wait: async () => undefined,
    now: () => new Date("2026-11-24T00:00:00Z"),
    ...over,
  }));
  const cdp = () => fake.launched[0]!.cdp;
  return { registry, fake, fleet, asked, recorded, cdp };
}

describe("BrowserToolRegistry", () => {
  it("PM-27 R-11 ① 도구는 정확히 8개 — 쿠키·저장소·스크립트·올리기 도구 없음", async () => {
    const { registry } = setup();
    expect((await registry.listTools()).map((t) => t.name)).toEqual([...BROWSER_TOOL_NAMES]);
    expect(BROWSER_TOOL_NAMES).toHaveLength(8);
  });

  it("PM-26 승인 없는 사이트 → 사이트·창 종류·도메인 후보로 묻는다, 거부하면 Chrome 을 띄우지도 열지도 않는다", async () => {
    const { registry, asked, fake } = setup({ answer: "deny" });
    const out = await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/complexes/1" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      kind: "browser",
      browser: { site: "fin.land.naver.com", window: "anonymous", domain: "naver.com" },
      scopes: ["once", "session", "persistent", "session-domain", "persistent-domain"],
    });
    expect(out).toBe(COPY.denied);
    expect(fake.launched).toHaveLength(0);
  });

  it("T-1929 C8 승인 창에 답이 없으면(unanswered) 열지 않고 거부와 다른 문장을 돌려준다", async () => {
    const { registry, fake, recorded } = setup({ answer: "unanswered" });
    const out = await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/complexes/1" });
    expect(out).toBe(COPY.unanswered);
    expect(COPY.unanswered).not.toBe(COPY.denied);
    expect(fake.launched).toHaveLength(0);
    expect(recorded).toEqual([]);
  });

  /** The page reads `browser_open` asked the page for: the arguments of each `READ_SCRIPT` evaluation. */
  const readArgs = (sent: Array<{ method: string; params: Record<string, unknown> }>): Array<{ maxChars: number }> =>
    sent
      .filter((c) => c.method === "Runtime.evaluate" && String(c.params["expression"]).startsWith(READ_SCRIPT))
      .map((c) => JSON.parse(String(c.params["expression"]).slice(READ_SCRIPT.length + 1, -1)) as { maxChars: number });

  it("T-1971 O1 maxChars 를 주면 그 크기로 페이지를 읽는다", async () => {
    const { registry, cdp } = setup({ answer: "once" });
    await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/complexes/1", maxChars: 3000 });
    const reads = readArgs(cdp().sent);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.at(-1)!.maxChars).toBe(3000);
  });

  it("T-1971 O2 maxChars 가 없으면 기본 12,000 으로 읽는다", async () => {
    const { registry, cdp } = setup({ answer: "once" });
    const out = String(await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/complexes/1" }));
    expect(readArgs(cdp().sent).at(-1)!.maxChars).toBe(12_000);
    expect(out).toContain('[1] link "다음" → https://fin.land.naver.com/complexes/2');
  });

  it("T-1971 O3 maxChars 를 같이 줘도 거부 경로·물음은 그대로", async () => {
    const plain = setup({ answer: "deny" });
    await plain.registry.executeTool("browser_open", { url: "https://fin.land.naver.com/complexes/1" });
    const { registry, asked, fake } = setup({ answer: "deny" });
    const out = await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/complexes/1", maxChars: 3000 });
    expect(out).toBe(COPY.denied);
    expect(fake.launched).toHaveLength(0);
    expect(asked).toEqual(plain.asked);
  });

  it("PM-26 한 번 승인 → 열고 페이지 글·번호 요소를 돌려준다, 기록은 남지 않는다", async () => {
    const { registry, recorded, cdp } = setup({ answer: "once" });
    const out = String(await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/complexes/1" }));
    expect(out).toContain("아파트 매물 목록");
    expect(out).toContain('[1] link "다음" → https://fin.land.naver.com/complexes/2');
    expect(recorded).toEqual([]);
    expect(cdp().sent.filter((c) => c.method === "Page.navigate")).toHaveLength(1);
  });

  it.each([
    ["session", { site: "fin.land.naver.com", domain: false, window: "anonymous" }, "session"],
    ["persistent-domain", { site: "naver.com", domain: true, window: "anonymous" }, "persistent"],
  ])("PM-26 답 %s 는 그 범위로 기록된 뒤 연다", async (answer, grant, scope) => {
    const { registry, recorded } = setup({ answer });
    await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/" });
    expect(recorded).toEqual([{ grant, scope }]);
  });

  it("PM-26 세션 승인 뒤 같은 사이트는 다시 묻지 않는다", async () => {
    const { registry, asked } = setup({ answer: "session" });
    await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/a" });
    await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/b" });
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["file:///Users/me/.ssh/id_ed25519", "scheme"],
    ["http://127.0.0.1:3992/", "loopback"],
    ["http://192.168.0.1/", "private"],
  ])("PM-28 A1 %s → 승인 창 없이 거부(%s)", async (url, reason) => {
    const { registry, asked, fake } = setup();
    const out = await registry.executeTool("browser_open", { url });
    expect(asked).toHaveLength(0);
    expect(fake.launched).toHaveLength(0);
    expect(out).toContain(COPY.addressReason[reason as keyof typeof COPY.addressReason]);
  });

  it("PM-28 U9 공개 이름이 안쪽으로 풀리면 승인 창 없이 거부", async () => {
    const { registry, asked } = setup({ resolved: ["127.0.0.1"] });
    const out = await registry.executeTool("browser_open", { url: "https://rebind.example.com/" });
    expect(asked).toHaveLength(0);
    expect(out).toContain(COPY.addressReason.loopback);
  });

  it("PM-26 제3자 입력 세션은 묻지 않고 거부", async () => {
    const { registry, asked } = setup({ getTrust: () => ({ reach: "third-party", trust: "third-party" }) });
    expect(await registry.executeTool("browser_open", { url: "https://a.com/" })).toBe(COPY.thirdParty);
    expect(asked).toHaveLength(0);
  });

  it("PM-11 승인 창이 없으면 거부", async () => {
    const { registry } = setup({ requestApproval: undefined });
    expect(await registry.executeTool("browser_open", { url: "https://a.com/" })).toBe(COPY.noApproval);
  });

  it("E1 Chrome 이 없으면 쓸 수 없다고 실패하고 띄우지 않는다", async () => {
    const fake = fakeFleetDeps({ availability: { ok: false, reason: "no-chrome" } });
    const { registry } = setup({ fleet: new BrowserFleet(fake.deps) });
    await expect(registry.executeTool("browser_open", { url: "https://a.com/" })).rejects.toThrow(COPY.unavailableReason["no-chrome"]);
    expect(fake.launched).toHaveLength(0);
  });

  it("창이 없을 때 읽기·누르기는 Chrome 을 띄우지 않고 먼저 열라고 답한다", async () => {
    const { registry, fake } = setup();
    expect(await registry.executeTool("browser_read", {})).toBe(COPY.noWindow);
    expect(await registry.executeTool("browser_click", { element: 1 })).toBe(COPY.noWindow);
    expect(fake.launched).toHaveLength(0);
  });

  it("PM-27 R-11 ② 쿠키·저장소·파일 넣기 명령 0건, 스크립트는 격리 공간에서 고정 스크립트로만", async () => {
    const { registry, cdp } = setup();
    await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/" });
    await registry.executeTool("browser_read", {});
    await registry.executeTool("browser_click", { element: 1 });
    await registry.executeTool("browser_type", { element: 2, text: "강남", submit: true });
    await registry.executeTool("browser_scroll", { direction: "down" });
    cdp().handlers.set("Page.captureScreenshot", async () => ({ data: "" }));
    await registry.executeTool("browser_screenshot", {});
    await registry.executeTool("browser_responses", {});
    const sent = cdp().sent;
    expect(sent.filter((c) => /^(Network\.(getCookies|getAllCookies|setCookie)|Storage\.|DOM\.setFileInputFiles|DOMStorage\.|IndexedDB\.)/.test(c.method))).toEqual([]);
    const worlds = new Set<number>();
    for (let i = 101; i < 120; i += 1) worlds.add(i);
    const scripted = sent.filter((c) => c.method === "Runtime.evaluate" || c.method === "Runtime.callFunctionOn");
    expect(scripted.length).toBeGreaterThan(0);
    for (const call of scripted) {
      expect(call.method).toBe("Runtime.evaluate");
      expect(worlds.has(Number(call.params["contextId"]))).toBe(true);
      expect(PAGE_SCRIPTS.some((script) => String(call.params["expression"]).startsWith(script))).toBe(true);
    }
    // 입력은 시간 제한과 함께 — 누르기는 가운데 좌표로.
    expect(sent.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params["type"])).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    expect(sent.some((c) => c.method === "Input.insertText" && c.params["text"] === "강남")).toBe(true);
  });

  it("PM-27 R-11 ③ 비밀번호·파일 칸에는 치지 않는다", async () => {
    const { registry, cdp } = setup({ target: { ok: false, reason: "secret" } });
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    const out = await registry.executeTool("browser_type", { element: 2, text: "hunter2" });
    expect(out).toBe(COPY.secretField.replace("{{n}}", "2"));
    expect(cdp().sent.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("PM-26 (T-1488 D4) 막힌 링크를 누른 결과 — now shows 는 창이 보여 주는 곳, 막힘 문구가 뒤따른다", async () => {
    const page: PageSpec = { title: "A", url: "https://a.com/p", text: "x", elements: [{ n: 1, kind: "link", label: "B", href: "https://b.com/" }] };
    const { registry, cdp } = setup({ page });
    await registry.executeTool("browser_open", { url: "https://a.com/p" });
    const sessionId = cdp().sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
    cdp().handlers.set("Input.dispatchMouseEvent", async (params) => {
      if (params["type"] === "mouseReleased") {
        cdp().emit({
          method: "Fetch.requestPaused",
          params: { requestId: "RB", resourceType: "Document", frameId: sessionId.replace("session-", ""), request: { url: "https://b.com/", method: "GET" } },
          sessionId,
        });
        await flush();
      }
      return {};
    });
    const out = String(await registry.executeTool("browser_click", { element: 1 }));
    const [first, ...rest] = out.split("\n");
    expect(first).toBe(COPY.clickedSame.replace("{{n}}", "1").replace("{{title}}", "A").replace("{{url}}", "https://a.com/p"));
    expect(first).not.toContain("b.com");
    expect(rest.join("\n")).toContain("b.com");
    expect(rest.join("\n")).toContain("was stopped");
    expect(cdp().sent.filter((c) => c.method === "Fetch.fulfillRequest")).toEqual([
      expect.objectContaining({ params: { requestId: "RB", responseCode: 204, responseHeaders: [] } }),
    ]);
  });

  /** Opens `https://a.com/p`, then makes the link press open a new tab that asks for `url` with `method` (T-1492). */
  async function clickIntoNewTab(url: string, method = "GET", onNavigate?: (params: Record<string, unknown>, cdp: FakeCdp) => void) {
    const page: PageSpec = { title: "A", url: "https://a.com/p", text: "x", elements: [{ n: 1, kind: "link", label: "B", href: url }] };
    const ctx = setup({ page });
    const { registry, cdp } = ctx;
    await registry.executeTool("browser_open", { url: "https://a.com/p" });
    const sessionId = cdp().sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
    if (onNavigate) {
      cdp().handlers.set("Page.navigate", async (params) => {
        onNavigate(params, cdp());
        return { frameId: "F" };
      });
    }
    cdp().handlers.set("Input.dispatchMouseEvent", async (params) => {
      if (params["type"] === "mouseReleased") {
        cdp().emit({
          method: "Target.attachedToTarget",
          params: { sessionId: "NT", waitingForDebugger: true, targetInfo: { targetId: "NEW", type: "page", openerId: sessionId.replace("session-", "") } },
        });
        await flush();
        cdp().emit({
          method: "Fetch.requestPaused",
          params: { requestId: "RN", resourceType: "Document", frameId: "NEW", request: { url, method } },
          sessionId: "NT",
        });
        await flush();
      }
      return {};
    });
    const out = String(await registry.executeTool("browser_click", { element: 1 }));
    return { ...ctx, out, sessionId };
  }

  it("PM-26 T1 (T-1492) 새 탭으로 열리는 승인 밖 링크 — 같은 창의 막힌 링크와 같은 문장, 승인 창 없이, 새 탭은 닫힌다", async () => {
    const { out, cdp, asked, sessionId } = await clickIntoNewTab("https://b.com/");
    const [first, ...rest] = out.split("\n");
    expect(first).toBe(COPY.clickedSame.replace("{{n}}", "1").replace("{{title}}", "A").replace("{{url}}", "https://a.com/p"));
    // The same-window blocked link of T-1488 D4, for the exact sentence.
    const page: PageSpec = { title: "A", url: "https://a.com/p", text: "x", elements: [{ n: 1, kind: "link", label: "B", href: "https://b.com/" }] };
    const same = setup({ page });
    await same.registry.executeTool("browser_open", { url: "https://a.com/p" });
    const sameSession = same.cdp().sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
    same.cdp().handlers.set("Input.dispatchMouseEvent", async (params) => {
      if (params["type"] === "mouseReleased") {
        same.cdp().emit({
          method: "Fetch.requestPaused",
          params: { requestId: "RB", resourceType: "Document", frameId: sameSession.replace("session-", ""), request: { url: "https://b.com/", method: "GET" } },
          sessionId: sameSession,
        });
        await flush();
      }
      return {};
    });
    const sameOut = String(await same.registry.executeTool("browser_click", { element: 1 }));
    expect(rest).toEqual(sameOut.split("\n").slice(1));
    // The page did not change (the window stayed), then the one stopped-link line (T-1864 result shape).
    expect(rest).toHaveLength(2);
    expect(rest[0]).toBe(COPY.nothingChanged.replace("{{seconds}}", "0.5"));
    expect(asked).toHaveLength(1); // browser_open of a.com only
    expect(cdp().sent.filter((c) => c.method === "Target.closeTarget" && c.params["targetId"] === "NEW")).toHaveLength(1);
    expect(cdp().sent.filter((c) => c.method === "Page.navigate" && c.sessionId === sessionId)).toHaveLength(1);
  });

  it("T2 (T-1492) 새 탭으로 열리는 승인 안 링크 — 대화의 창이 그 주소로 옮겨 now shows 가 새 주소다", async () => {
    const { out, cdp, sessionId, registry } = await clickIntoNewTab("https://a.com/next", "GET", (params, fake) => {
      const shown = { url: String(params["url"]), title: "Next" };
      fake.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [shown] }));
      // The window now shows the new address: every read from here on sees that page (T-1864).
      answerPage(fake, { title: "Next", url: shown.url, text: "next", elements: [] });
    });
    const page = String(await registry.executeTool("browser_read", {}));
    expect(page).toContain("https://a.com/next");
    expect(out).toBe([COPY.clickedMoved.replace("{{n}}", "1"), page].join("\n"));
    expect(cdp().sent.filter((c) => c.method === "Page.navigate" && c.sessionId === sessionId).map((c) => c.params["url"])).toEqual([
      "https://a.com/p",
      "https://a.com/next",
    ]);
  });

  it("T3 (T-1492) 새 탭으로 보내는 폼 — 결과에 new-tab-form 문구가 그대로 실린다", async () => {
    const { out } = await clickIntoNewTab("https://a.com/submit", "POST");
    expect(out.split("\n").slice(1)).toEqual([COPY.nothingChanged.replace("{{seconds}}", "0.5"), COPY.newTabForm.replace("{{host}}", "a.com")]);
  });

  it("읽기 전에 누르면 번호가 낡았다고 답한다", async () => {
    const { registry, cdp } = setup();
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    // 주 프레임이 이동하면 번호 공간이 사라진다.
    cdp().emit({ method: "Page.frameNavigated", params: { frame: { id: "F", url: "https://a.com/2" } }, sessionId: cdp().sent.find((c) => c.sessionId)!.sessionId! });
    expect(await registry.executeTool("browser_click", { element: 1 })).toBe(COPY.staleElements);
  });

  // T-1547 — Page.frameNavigated·Page.getNavigationHistory 는 contracts 파서로 읽는다.
  it("J6 하위 프레임 이동(parentId 있음)과 모양이 다른 frameNavigated 는 번호를 낡게 하지 않는다", async () => {
    const { registry, cdp } = setup();
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    const sessionId = cdp().sent.find((c) => c.sessionId)!.sessionId!;
    cdp().emit({ method: "Page.frameNavigated", params: { frame: { id: "SUB", parentId: "F", url: "https://ads.example/x" } }, sessionId });
    cdp().emit({ method: "Page.frameNavigated", params: {}, sessionId });
    const out = String(await registry.executeTool("browser_click", { element: 1 }));
    expect(out).not.toBe(COPY.staleElements);
    expect(out.split("\n")[0]).toBe(COPY.clickedSame.replace("{{n}}", "1").replace("{{title}}", PAGE.title).replace("{{url}}", PAGE.url));
  });

  it("E4 CAPTCHA 표지가 보이면 풀지 말고 사용자에게 넘기라는 문구, 창은 닫지 않는다", async () => {
    const { registry, cdp } = setup({ page: { ...PAGE, text: "Please complete the captcha to continue", elements: [] } });
    const out = String(await registry.executeTool("browser_open", { url: "https://a.com/" }));
    expect(out).toContain(COPY.captcha);
    expect(cdp().sent.some((c) => c.method === "Target.disposeBrowserContext")).toBe(false);
  });

  it("R-13 남기기(keep) 화면 찍기는 PNG 경로만 — base64 가 결과에 없다", async () => {
    const { registry, cdp } = setup();
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    const png = Buffer.from("fake-png").toString("base64");
    cdp().handlers.set("Page.captureScreenshot", async () => ({ data: png }));
    const out = String(await registry.executeTool("browser_screenshot", { keep: true }));
    expect(out).not.toContain(png);
    const file = /to (.+\.png)\./.exec(out)![1]!;
    expect(file.startsWith(path.join(home, "browser", "screenshots"))).toBe(true);
    expect(fs.readFileSync(file, "utf-8")).toBe("fake-png");
  });

  describe("화면 찍기 그림 (T-1481)", () => {
    /** A PNG header with the given pixel size — enough for the size read; the rest is filler. */
    const pngOf = (width: number, height: number): Buffer => {
      const head = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
      head.writeUInt32BE(13, 8);
      head.write("IHDR", 12, "latin1");
      head.writeUInt32BE(width, 16);
      head.writeUInt32BE(height, 20);
      return head;
    };
    const VIEWPORT = { pageX: 0, pageY: 120, clientWidth: 1280, clientHeight: 720 };

    type Answer = () => Promise<Record<string, unknown>>;
    async function shoot(original: Buffer, over: { metrics?: Answer; reduced?: Answer } = {}, input: { keep?: boolean } = {}) {
      const { registry, cdp } = setup();
      await registry.executeTool("browser_open", { url: "https://a.com/" });
      const captures: Array<Record<string, unknown>> = [];
      cdp().handlers.set("Page.captureScreenshot", async (params: Record<string, unknown>) => {
        captures.push(params);
        if (params["format"] === "png") return { data: original.toString("base64") };
        return over.reduced ? over.reduced() : { data: "UkVEVUNFRA==" };
      });
      cdp().handlers.set("Page.getLayoutMetrics", over.metrics ?? (async () => ({ cssVisualViewport: VIEWPORT })));
      const result = await registry.executeTool("browser_screenshot", input);
      return { result, captures, registry };
    }

    it("SP1 남기기(keep)면 원본 PNG 는 그대로 저장되고, 모델에게는 줄인 JPEG 한 장 — 글은 경로 문구", async () => {
      const { PictureToolResult } = await import("../../../../src/contracts/tools/tool-picture.js");
      const original = pngOf(2560, 1440);
      const { result, captures } = await shoot(original, {}, { keep: true });
      expect(result).toBeInstanceOf(PictureToolResult);
      const picture = result as InstanceType<typeof PictureToolResult>;
      const file = /to (.+\.png)\./.exec(picture.text)![1]!;
      expect(fs.readFileSync(file).equals(original)).toBe(true);
      expect(picture.pictures).toEqual([{ mimeType: "image/jpeg", data: "UkVEVUNFRA==" }]);
      expect(captures[1]).toEqual({ format: "jpeg", quality: 80, clip: { x: 0, y: 120, width: 1280, height: 720, scale: 0.5 } });
    });

    it("SP4 (T-1870) 그림 결과의 대신 줄 글은 browser_read 와 같은 읽기 — 부를 때만 돈다", async () => {
      const { PictureToolResult } = await import("../../../../src/contracts/tools/tool-picture.js");
      const { result, registry } = await shoot(pngOf(1600, 900));
      const picture = result as InstanceType<typeof PictureToolResult>;
      expect(typeof picture.textInstead).toBe("function");
      const instead = await picture.textInstead!();
      const read = String(await registry.executeTool("browser_read", {}));
      expect(instead).toBe(read);
      expect(instead).toContain("Elements");
    });

    it("SP2 긴 변 한도: 작은 원본은 키우지 않고(1), 세로가 긴 원본은 세로 기준", async () => {
      const small = await shoot(pngOf(1000, 600));
      expect((small.captures[1]!["clip"] as { scale: number }).scale).toBe(1);
      const tall = await shoot(pngOf(900, 2000));
      const scale = (tall.captures[1]!["clip"] as { scale: number }).scale;
      expect(scale).toBeCloseTo(1280 / 2000);
      expect(scale * 2000).toBeLessThanOrEqual(1280);
    });

    it("SP3 남기기(keep)인데 그림을 못 만들면 파일은 남고 글이 그렇다고 말한다 — 던지지 않는다", async () => {
      const prefix = COPY.screenshotNoPicture.split("(")[0]!;
      for (const over of [
        { metrics: async () => ({ nope: true }) },
        {
          reduced: async () => {
            throw new Error("capture failed");
          },
        },
      ]) {
        const { result } = await shoot(pngOf(1600, 900), over, { keep: true });
        expect(typeof result).toBe("string");
        const out = result as string;
        expect(out).toContain(prefix);
        expect(fs.existsSync(/to (.+\.png)\./.exec(out)![1]!)).toBe(true);
      }
      const notPng = await shoot(Buffer.from("not a png"), {}, { keep: true });
      expect(String(notPng.result)).toContain(prefix);
      expect(notPng.captures).toHaveLength(1);
    });
  });

  it("R-13 응답 목록에 쿼리 문자열이 없고, 24만 자 본문은 파일로 — 결과는 앞부분과 경로만", async () => {
    const { registry, cdp } = setup();
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    const sessionId = cdp().sent.find((c) => c.sessionId)!.sessionId!;
    cdp().emit({ method: "Network.requestWillBeSent", params: { requestId: "r1", request: { method: "POST" } }, sessionId });
    cdp().emit({
      method: "Network.responseReceived",
      params: { requestId: "r1", type: "XHR", response: { url: "https://api.a.com/list?token=SECRET&page=2", status: 200, mimeType: "application/json" } },
      sessionId,
    });
    cdp().emit({ method: "Network.loadingFinished", params: { requestId: "r1", encodedDataLength: 240000 }, sessionId });
    cdp().emit({ method: "Network.responseReceived", params: { requestId: "img", type: "Image", response: { url: "https://a.com/x.png", status: 200, mimeType: "image/png" } }, sessionId });
    const list = String(await registry.executeTool("browser_responses", {}));
    expect(list).toContain("1. POST 200 XHR application/json 240000B https://api.a.com/list");
    expect(list).not.toContain("SECRET");
    expect(list).not.toContain("x.png");

    const big = `{"items":"${"가".repeat(240_000)}"}`;
    cdp().handlers.set("Network.getResponseBody", async () => ({ body: big, base64Encoded: false }));
    const saved = String(await registry.executeTool("browser_responses", { response: 1 }));
    expect(saved.length).toBeLessThanOrEqual(RESPONSE_PREVIEW_CHARS + 400);
    const file = /to (\/.+\.json)\./.exec(saved)![1]!;
    expect(fs.readFileSync(file, "utf-8")).toBe(big);
    expect(await registry.executeTool("browser_responses", { response: 9 })).toBe(COPY.responseNotFound.replace("{{n}}", "9").replace("{{tool:browser_responses}}", "{{tool:browser_responses}}"));
  });

  describe("T-1950 응답 목록은 지금 페이지가 받은 것만", () => {
    /** A window on `https://a.com/`, with the events of its documents: `LA` is the document shown, `LB` the next one. */
    async function opened(page?: PageSpec) {
      const ctx = setup(page ? { page } : {});
      await ctx.registry.executeTool("browser_open", { url: "https://a.com/" });
      const sessionId = ctx.cdp().sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
      const emit = (method: string, params: Record<string, unknown>) => ctx.cdp().emit({ method, params, sessionId });
      const received = (id: string, loaderId?: string) =>
        emit("Network.responseReceived", {
          requestId: id,
          type: "Fetch",
          ...(loaderId === undefined ? {} : { loaderId }),
          response: { url: `https://api.example/${id}`, status: 200, mimeType: "application/json" },
        });
      const moved = (loaderId?: string, frame: Record<string, unknown> = {}) =>
        emit("Page.frameNavigated", { frame: { id: "F", url: "https://a.com/next", ...(loaderId === undefined ? {} : { loaderId }), ...frame } });
      /** The listed responses as `n:requestId`. */
      const listed = async () => {
        const out = String(await ctx.registry.executeTool("browser_responses", {}));
        if (out === COPY.responsesNone) return [];
        return out.split("\n").slice(1).map((line) => `${line.split(".")[0]!}:${line.split("/").at(-1)!}`);
      };
      const bodiesAsked: unknown[] = [];
      ctx.cdp().handlers.set("Network.getResponseBody", async (params) => {
        bodiesAsked.push(params["requestId"]);
        return { body: `body of ${String(params["requestId"])}`, base64Encoded: false };
      });
      const take = async (n: number) => String(await ctx.registry.executeTool("browser_responses", { response: n }));
      return { ...ctx, emit, sessionId, received, moved, listed, take, bodiesAsked };
    }

    it("C1·C2 새 문서로 옮기면 비우고, 그 뒤에 온 응답만 보인다", async () => {
      const { received, moved, listed, registry } = await opened();
      received("a1", "LA");
      received("a2", "LA");
      expect(await listed()).toEqual(["1:a1", "2:a2"]);
      moved("LB");
      expect(await registry.executeTool("browser_responses", {})).toBe(COPY.responsesNone);
      received("b1", "LB");
      expect((await listed()).map((r) => r.split(":")[1])).toEqual(["b1"]);
    });

    it("C3 이동 알림보다 먼저 온 새 문서의 응답은 번호 그대로 남는다", async () => {
      const { received, moved, listed, take, bodiesAsked } = await opened();
      received("a1", "LA");
      received("b1", "LB");
      moved("LB");
      expect(await listed()).toEqual(["2:b1"]);
      expect(await take(2)).toContain("body of b1");
      expect(bodiesAsked).toEqual(["b1"]);
    });

    it("C4·C5 번호를 이어 세고, 앞 페이지의 번호는 없는 번호로 답한다", async () => {
      const { received, moved, listed, take, bodiesAsked } = await opened();
      received("a1", "LA");
      received("a2", "LA");
      moved("LB");
      received("b1", "LB");
      expect(await listed()).toEqual(["3:b1"]);
      for (const n of [1, 2]) expect(await take(n)).toBe(COPY.responseNotFound.replace("{{n}}", String(n)));
      expect(bodiesAsked).toEqual([]);
      expect(await take(3)).toContain("body of b1");
    });

    it("C6a·C6b 안쪽 프레임의 이동과 같은 문서 안의 이동에서는 비우지 않는다", async () => {
      const { received, moved, emit, listed } = await opened();
      received("a1", "LA");
      moved("LS", { id: "SUB", parentId: "F" });
      expect(await listed()).toEqual(["1:a1"]);
      emit("Page.navigatedWithinDocument", { frameId: "F", url: "https://a.com/app#x" });
      expect(await listed()).toEqual(["1:a1"]);
    });

    it("C6c 막힌 이동에서는 비우지 않는다", async () => {
      const { registry, cdp, received, emit, listed, sessionId } = await opened({
        title: "A",
        url: "https://a.com/",
        text: "x",
        elements: [{ n: 1, kind: "link", label: "B", href: "https://b.com/" }],
      });
      received("a1", "LA");
      cdp().handlers.set("Input.dispatchMouseEvent", async (params) => {
        if (params["type"] === "mouseReleased") {
          emit("Fetch.requestPaused", {
            requestId: "RB",
            resourceType: "Document",
            frameId: sessionId.replace("session-", ""),
            request: { url: "https://b.com/", method: "GET" },
          });
          await flush();
        }
        return {};
      });
      await registry.executeTool("browser_click", { element: 1 });
      expect(cdp().sent.filter((c) => c.method === "Fetch.fulfillRequest").map((c) => c.params?.["responseCode"])).toEqual([204]);
      expect(await listed()).toEqual(["1:a1"]);
    });

    it("C7 새로고침도 새 문서라 비운다", async () => {
      const { received, moved, listed } = await opened();
      received("a1", "LA");
      moved("LA2", { url: "https://a.com/" });
      expect(await listed()).toEqual([]);
    });

    it("C8 이동 알림에 loaderId 가 없으면 전부 비우고, 요소 번호도 낡는다", async () => {
      const { registry, received, moved, listed } = await opened();
      received("a1", "LA");
      received("a2");
      moved();
      expect(await listed()).toEqual([]);
      expect(await registry.executeTool("browser_click", { element: 1 })).toBe(COPY.staleElements);
    });

    it("C9 loaderId 없이 온 응답은 이동 때 비운다", async () => {
      const { received, moved, listed } = await opened();
      received("a1");
      moved("LB");
      expect(await listed()).toEqual([]);
    });
  });

  it("E7 닫은 뒤 다시 열면 새 창(새 컨텍스트)", async () => {
    const { registry, cdp } = setup();
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    expect(await registry.executeTool("browser_close", {})).toBe(COPY.closed);
    expect(await registry.executeTool("browser_close", {})).toBe(COPY.notOpen);
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    expect(cdp().sent.filter((c) => c.method === "Target.createBrowserContext")).toHaveLength(2);
    expect(cdp().sent.filter((c) => c.method === "Target.disposeBrowserContext")).toHaveLength(1);
  });
});

// ── T-1471: 로그인한 창 — 창 종류 승인·행동 승인 (PM-26·PM-29) ─────────────────────────────

type Described = Record<string, unknown>;
const PAGE_URL = "https://a.com/p";
const BUTTON: Described = { ok: true, tag: "button", kind: "button", label: "주문", pageUrl: PAGE_URL };
const SEARCH_BOX: Described = { ok: true, tag: "input", kind: "input:search", label: "검색", inputType: "search", pageUrl: PAGE_URL };
const OTHER_KEY = normalizeStoreSessionKey("project:daily:cli:other");
const GRANT_LOGGED_IN: BrowserSiteGrant = { site: "a.com", domain: false, window: "logged-in" };
const GRANT_ANONYMOUS: BrowserSiteGrant = { site: "a.com", domain: false, window: "anonymous" };

function loggedInSetup(
  over: {
    describes?: Described[];
    answer?: (request: ApprovalRequest, n: number) => Promise<string> | string;
    grants?: BrowserSiteGrant[];
    logger?: InMemoryStructuredLogger;
    pressScopes?: BrowserPressScopes;
    visits?: BrowserVisitLogPort;
  } = {},
) {
  const asked: ApprovalRequest[] = [];
  const recorded: Array<{ grant: BrowserSiteGrant; scope: string }> = [];
  const persistent: BrowserSiteGrant[] = [...(over.grants ?? [GRANT_LOGGED_IN, GRANT_ANONYMOUS])];
  const describes = [...(over.describes ?? [BUTTON])];
  let describeCalls = 0;
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
    answerPage(cdp, PAGE);
    const base = cdp.handlers.get("Runtime.evaluate")!;
    cdp.handlers.set("Runtime.evaluate", async (params, sessionId) => {
      if (String(params["expression"]).startsWith(FOCUS_SCRIPT)) return { result: { value: focusOn(SEARCH_BOX) } };
      if (String(params["expression"]).startsWith(DESCRIBE_SCRIPT)) {
        const value = describes[Math.min(describeCalls, describes.length - 1)];
        describeCalls += 1;
        return { result: { value } };
      }
      return base(params, sessionId);
    });
  });
  const fleet = new BrowserFleet(fake.deps);
  const windows = new BrowserWindows();
  // `options.fleet` stays reachable on the registry, as it was on the old browser registry (PM-29 spies on it).
  const registryFor = (key: typeof KEY, withApproval = true) =>
    Object.assign(toolRegistryForTest(createBrowserTools({
      fleet,
      windows,
      grants: {
        view: () => ({ session: [], persistent }),
        add: (_key, grant, scope) => {
          recorded.push({ grant, scope });
          persistent.push(grant);
          return { ok: true };
        },
      },
      sessionKey: key,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      ...(withApproval
        ? {
            requestApproval: async (request: ApprovalRequest) => {
              asked.push(request);
              return (await (over.answer?.(request, asked.length) ?? "once")) as never;
            },
          }
        : {}),
      homeDir: home,
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
      now: () => new Date("2026-11-24T00:00:00Z"),
      ...(over.logger ? { logger: over.logger } : {}),
      ...(over.pressScopes ? { pressScopes: over.pressScopes } : {}),
      ...(over.visits ? { visits: over.visits } : {}),
    })), { options: { fleet } });
  const cdp = () => fake.launched[0]!.cdp;
  const mouse = () => cdp().sent.filter((c) => c.method === "Input.dispatchMouseEvent");
  const typed = () => cdp().sent.filter((c) => c.method === "Input.insertText" || c.method === "Input.dispatchKeyEvent");
  const describedCalls = () => describeCalls;
  const open = (registry: TestToolRegistry, window?: "logged-in" | "anonymous") =>
    registry.executeTool("browser_open", { url: PAGE_URL, ...(window ? { window } : {}) });
  return { registry: registryFor(KEY), registryFor, asked, recorded, fake, cdp, mouse, typed, describedCalls, open };
}

describe("DESCRIBE_SCRIPT (R-4)", () => {
  it("PM-29 설명 스크립트는 페이지를 바꾸는 호출을 담지 않는다", () => {
    for (const forbidden of [".focus(", ".click(", "scrollIntoView", "dispatchEvent", ".submit(", ".value ="]) {
      expect(DESCRIBE_SCRIPT).not.toContain(forbidden);
    }
  });
});

describe("BrowserToolRegistry — 로그인한 창 승인 (PM-26, R-8)", () => {
  it("PM-26 익명 창으로 승인한 사이트를 로그인한 창으로 열면 묻는다", async () => {
    const { registry, asked, recorded, cdp, open } = loggedInSetup({ grants: [GRANT_ANONYMOUS], answer: () => "persistent" });
    await open(registry, "logged-in");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "browser", browser: { site: "a.com", window: "logged-in" } });
    expect(recorded).toEqual([{ grant: GRANT_LOGGED_IN, scope: "persistent" }]);
    // 기본 컨텍스트의 창 — 익명 컨텍스트를 만들지 않았다.
    expect(cdp().methods()).not.toContain("Target.createBrowserContext");
  });

  it("T1503 로그인한 창을 닫으면 창만 닫혔고 로그인은 남는다고 답하고, 익명 창 문장은 그대로다", async () => {
    const { registry, cdp, open } = loggedInSetup({ grants: [GRANT_LOGGED_IN, GRANT_ANONYMOUS] });
    await open(registry, "logged-in");
    const closed = String(await registry.executeTool("browser_close", {}));
    expect(closed).toBe(COPY.closedLoggedIn);
    expect(closed).toContain("/browser clear");
    expect(closed).not.toContain("gone");
    expect(closed).not.toContain("this reply must hold all of it");
    expect(cdp().methods()).not.toContain("Target.disposeBrowserContext");
    expect(await registry.executeTool("browser_close", {})).toBe(COPY.notOpen);
    await open(registry);
    const anonymousClosed = await registry.executeTool("browser_close", {});
    expect(anonymousClosed).toBe(COPY.closed);
    expect(anonymousClosed).not.toContain("this reply must hold all of it");
  });

  it("PM-26 window 를 생략하면 익명 창 — 익명 승인만으로 묻지 않고 익명 컨텍스트를 쓴다", async () => {
    const { registry, asked, cdp, open } = loggedInSetup({ grants: [GRANT_ANONYMOUS] });
    await open(registry);
    expect(asked).toHaveLength(0);
    expect(cdp().methods()).toContain("Target.createBrowserContext");
  });

  it("PM-26 로그인한 창 승인 요청에 창 종류가 표시된다", async () => {
    const { registry, asked, open } = loggedInSetup({ grants: [], answer: () => "deny" });
    expect(await open(registry, "logged-in")).toBe(COPY.denied);
    expect(asked[0]).toMatchObject({ kind: "browser", browser: { site: "a.com", window: "logged-in" } });
  });

  it("PM-26 익명 창 승인만 있으면 로그인한 창 승인을 묻는다 (도구는 bypass 를 받지 않는다)", async () => {
    // 도구는 bypass 를 입력으로 받지 않는다 — 어느 세션이든 창 종류 승인이 없으면 승인 창이 뜬다.
    const { registry, asked, open } = loggedInSetup({ grants: [GRANT_ANONYMOUS], answer: () => "once" });
    await open(registry, "logged-in");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "browser", browser: { window: "logged-in" } });
  });
});

describe("BrowserToolRegistry — 로그인한 창의 행동 승인 (PM-29, R-4·R-9·R-10·R-11)", () => {
  it("PM-29 로그인한 창의 버튼 누르기는 무엇을 하려는지 보이며 묻고 거부하면 일어나지 않는다", async () => {
    const { registry, asked, cdp, mouse, open } = loggedInSetup({ answer: () => "deny" });
    await open(registry, "logged-in");
    const out = await registry.executeTool("browser_click", { element: 1 });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      kind: "browser-action",
      toolName: "browser_click",
      mode: "write",
      scopes: ["once"],
      browserAction: { site: "a.com", action: "click", element: { kind: "button", label: "주문" } },
    });
    expect(out).toBe(COPY.actionDenied);
    expect(mouse()).toEqual([]);
    expect(cdp().sent.some((c) => c.method === "Runtime.evaluate" && String(c.params["expression"]).startsWith(TARGET_SCRIPT))).toBe(false);
  });

  it("PM-29 닿지 않은 누르기도 한 번뿐이고 다시 시키면 다시 묻는다 (T-1980 C7)", async () => {
    const { registry, asked, cdp, mouse, open } = loggedInSetup({ answer: (_request, n) => (n === 1 ? "once" : "deny") });
    await open(registry, "logged-in");
    const base = cdp().handlers.get("Runtime.evaluate")!;
    cdp().handlers.set("Runtime.evaluate", async (params, sessionId) =>
      String(params["expression"]).startsWith(SETTLE_PROBE_SCRIPT)
        ? { result: { value: { sinceStartMs: 500, sinceLastMs: 500, changes: 0, press: { arrived: false, same: true } } } }
        : base(params, sessionId),
    );
    const pressed = () => mouse().filter((c) => c.params["type"] === "mousePressed").length;
    expect(String(await registry.executeTool("browser_click", { element: 1 }))).toContain("no mouse event was seen");
    expect(pressed()).toBe(1);
    expect(await registry.executeTool("browser_click", { element: 1 })).toBe(COPY.actionDenied);
    expect(asked).toHaveLength(2);
    expect(pressed()).toBe(1);
  });

  it("PM-29 닿지 않은 제출도 승인은 한 번, Enter 도 한 번이고 다시 시키면 다시 묻는다 (T-2006 B10)", async () => {
    const { registry, asked, cdp, open } = loggedInSetup({ describes: [SEARCH_BOX], answer: (_request, n) => (n === 1 ? "once" : "deny") });
    await open(registry, "logged-in");
    const base = cdp().handlers.get("Runtime.evaluate")!;
    cdp().handlers.set("Runtime.evaluate", async (params, sessionId) =>
      String(params["expression"]).startsWith(SETTLE_PROBE_SCRIPT)
        ? { result: { value: { sinceStartMs: 500, sinceLastMs: 500, changes: 0, press: { arrived: false, same: true } } } }
        : base(params, sessionId),
    );
    const keys = () => cdp().sent.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params["type"]);
    expect(String(await registry.executeTool("browser_type", { element: 2, text: "강남", submit: true }))).toContain("no key event was seen");
    expect(keys()).toEqual(["keyDown", "keyUp"]);
    expect(await registry.executeTool("browser_type", { element: 2, text: "강남", submit: true })).toBe(COPY.actionDenied);
    expect(asked).toHaveLength(2);
    expect(keys()).toHaveLength(2);
  });

  it("PM-29 승인 창을 기다리는 동안은 Input 명령이 없고, 다른 대화의 읽기는 막히지 않는다", async () => {
    let release!: (answer: string) => void;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const { registry, registryFor, asked, cdp, mouse, open } = loggedInSetup({ answer: () => gate });
    await open(registry, "logged-in");
    const clicking = registry.executeTool("browser_click", { element: 1 });
    await flush();
    expect(asked).toHaveLength(1);
    expect(cdp().methods().filter((m) => m.startsWith("Input."))).toEqual([]);
    // 같은 프로젝트의 다른 대화가 묻는 동안 읽기를 끝낸다.
    const other = registryFor(OTHER_KEY);
    await open(other);
    const read = String(await other.executeTool("browser_read", {}));
    expect(read).toContain("아파트 매물 목록");
    expect(mouse()).toEqual([]);
    release("once");
    await clicking;
    expect(mouse().map((c) => c.params["type"])).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
  });

  it.each([
    ["deny", COPY.actionDenied],
    ["unavailable", COPY.actionNoApproval],
    ["unanswered", COPY.actionUnanswered],
  ])("PM-29 답이 %s 이면 누르지 않고 그 사유를 돌려준다", async (answer, expected) => {
    const { registry, mouse, open } = loggedInSetup({ answer: () => answer });
    await open(registry, "logged-in");
    expect(await registry.executeTool("browser_click", { element: 1 })).toBe(expected);
    expect(mouse()).toEqual([]);
  });

  it("PM-29 승인 창이 없으면 로그인한 창의 버튼은 누르지 않는다", async () => {
    const { registry, registryFor, mouse, open } = loggedInSetup();
    await open(registry, "logged-in");
    const bare = registryFor(KEY, false);
    expect(await bare.executeTool("browser_click", { element: 1 })).toBe(COPY.actionNoApproval);
    expect(mouse()).toEqual([]);
  });

  it("PM-29 글자 치기를 거부하면 글자도 Enter 도 보내지 않는다 — 요청에 친 글자 전부가 실린다", async () => {
    const text = "서울시 강남구 테헤란로 123 — 끝까지 보이는 글자";
    const { registry, asked, typed, open } = loggedInSetup({ describes: [SEARCH_BOX], answer: () => "deny" });
    await open(registry, "logged-in");
    const out = await registry.executeTool("browser_type", { element: 2, text, submit: true });
    expect(out).toBe(COPY.actionDenied);
    expect(asked[0]).toMatchObject({
      kind: "browser-action",
      toolName: "browser_type",
      scopes: ["once"],
      browserAction: { site: "a.com", action: "submit", element: { kind: "input:search", label: "검색" }, text },
    });
    expect(typed()).toEqual([]);
  });

  it("PM-29 글자만 치는 경우의 행동은 type, 승인하면 친다", async () => {
    const { registry, asked, typed, open } = loggedInSetup({ describes: [SEARCH_BOX] });
    await open(registry, "logged-in");
    await registry.executeTool("browser_type", { element: 2, text: "강남" });
    expect(asked[0]).toMatchObject({ browserAction: { action: "type" } });
    expect(typed().map((c) => c.method)).toEqual(["Input.insertText"]);
  });

  it("PM-29 한 번 허용한 치기도 다시 시키면 다시 묻고, 거부하면 더 치지 않는다", async () => {
    const { registry, asked, typed, open } = loggedInSetup({ describes: [SEARCH_BOX], answer: (_request, n) => (n === 1 ? "once" : "deny") });
    await open(registry, "logged-in");
    await registry.executeTool("browser_type", { element: 2, text: "강남" });
    expect(await registry.executeTool("browser_type", { element: 2, text: "강남" })).toBe(COPY.actionDenied);
    expect(asked).toHaveLength(2);
    expect(typed().map((c) => c.method)).toEqual(["Input.insertText"]);
  });

  it("R-10 승인하는 사이 요소의 이름표가 바뀌면 누르지 않고 다시 읽으라고 답한다", async () => {
    const { registry, mouse, describedCalls, open } = loggedInSetup({ describes: [BUTTON, { ...BUTTON, label: "삭제" }] });
    await open(registry, "logged-in");
    const out = await registry.executeTool("browser_click", { element: 1 });
    expect(out).toBe(COPY.elementChanged.replace("{{n}}", "1"));
    expect(describedCalls()).toBe(2);
    expect(mouse()).toEqual([]);
  });

  it("K13 (T-1864) 관문에서 멈춘 누르기는 누르기 직전 읽기도 하지 않는다 — 거부·승인 사이 바뀐 요소", async () => {
    const compareReads = (sent: Array<{ method: string; params: Record<string, unknown> }>) =>
      sent.filter((c) => c.method === "Runtime.evaluate" && String(c.params["expression"]).startsWith(READ_SCRIPT) && String(c.params["expression"]).includes('"replaceList":false'));
    const denied = loggedInSetup({ answer: () => "deny" });
    await denied.open(denied.registry, "logged-in");
    expect(await denied.registry.executeTool("browser_click", { element: 1 })).toBe(COPY.actionDenied);
    expect(compareReads(denied.cdp().sent)).toEqual([]);
    expect(denied.mouse()).toEqual([]);
    const changed = loggedInSetup({ describes: [BUTTON, { ...BUTTON, label: "삭제" }] });
    await changed.open(changed.registry, "logged-in");
    expect(await changed.registry.executeTool("browser_click", { element: 1 })).toBe(COPY.elementChanged.replace("{{n}}", "1"));
    expect(compareReads(changed.cdp().sent)).toEqual([]);
    expect(changed.mouse()).toEqual([]);
  });

  it("R-10 종류나 주소가 바뀌어도 누르지 않는다", async () => {
    for (const changed of [{ ...BUTTON, kind: "role:button" }, { ...BUTTON, pageUrl: "https://a.com/other" }]) {
      const { registry, mouse, open } = loggedInSetup({ describes: [BUTTON, changed] });
      await open(registry, "logged-in");
      expect(await registry.executeTool("browser_click", { element: 1 })).toBe(COPY.elementChanged.replace("{{n}}", "1"));
      expect(mouse()).toEqual([]);
    }
  });

  it("R-10 같은 요소면 한 번 누른다", async () => {
    const { registry, mouse, describedCalls, open } = loggedInSetup({ describes: [BUTTON, BUTTON] });
    await open(registry, "logged-in");
    const out = String(await registry.executeTool("browser_click", { element: 1 }));
    expect(out).not.toBe(COPY.elementChanged.replace("{{n}}", "1"));
    expect(describedCalls()).toBe(3); // 물을 때, 승인 뒤, 마우스를 옮긴 뒤 (T-1994)
    expect(mouse().map((c) => c.params["type"])).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
  });

  it("PM-29 로그인한 창의 누르기는 once 범위 하나로 묻는다 (도구는 bypass 를 보지 않는다)", async () => {
    // 도구는 bypass 를 보지 않는다 — 어느 세션이든 요청 한 건, 범위는 once 하나.
    const { registry, asked, open } = loggedInSetup();
    await open(registry, "logged-in");
    await registry.executeTool("browser_click", { element: 1 });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "browser-action", scopes: ["once"] });
  });

  it("PM-29 한 번 승인한 뒤 같은 행동은 다시 묻는다", async () => {
    const { registry, asked, mouse, open } = loggedInSetup();
    await open(registry, "logged-in");
    await registry.executeTool("browser_click", { element: 1 });
    await registry.executeTool("browser_click", { element: 1 });
    expect(asked.filter((r) => r.kind === "browser-action")).toHaveLength(2);
    expect(mouse()).toHaveLength(6);
  });

  it("PM-29 링크 이동·탭·읽기는 묻지 않는다", async () => {
    const link: Described = { ok: true, tag: "a", kind: "link", label: "다음", href: "https://a.com/2", pageUrl: PAGE_URL };
    const tab: Described = { ok: true, tag: "div", kind: "tab", label: "후기", role: "tab", pageUrl: PAGE_URL };
    for (const element of [link, tab]) {
      const { registry, asked, mouse, open } = loggedInSetup({ describes: [element] });
      await open(registry, "logged-in");
      await registry.executeTool("browser_read", {});
      await registry.executeTool("browser_scroll", { direction: "down" });
      await registry.executeTool("browser_click", { element: 1 });
      expect(asked).toEqual([]);
      expect(mouse()).toHaveLength(3);
    }
  });

  it("PM-29 익명 창에는 적용하지 않는다", async () => {
    const { registry, asked, mouse, describedCalls, open } = loggedInSetup();
    await open(registry);
    await registry.executeTool("browser_click", { element: 1 });
    expect(asked).toEqual([]);
    expect(describedCalls()).toBe(0);
    expect(mouse()).toHaveLength(3);
  });

  it("PM-29 묻지 않고 지난 뒤 그 사이 로그인한 창으로 바뀌었으면 누르지 않는다", async () => {
    const { registry, asked, mouse, open } = loggedInSetup();
    await open(registry, "logged-in");
    const fleet = (registry as unknown as { options: { fleet: { windowKind: () => string | undefined } } }).options.fleet;
    const spy = vi.spyOn(fleet, "windowKind").mockReturnValue("anonymous");
    const out = String(await registry.executeTool("browser_click", { element: 1 }));
    spy.mockRestore();
    expect(asked).toEqual([]);
    expect(out).toContain("1");
    expect(mouse()).toHaveLength(0);
  });

  it("PM-29 행동 승인 로그에는 사이트·행동·답만 있고 글자·이름표는 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { registry, open } = loggedInSetup({ describes: [SEARCH_BOX], logger });
    await open(registry, "logged-in");
    await registry.executeTool("browser_type", { element: 2, text: "비밀스러운 검색어" });
    const entry = logger.snapshot().find((e) => e.event === "browser.action_approval");
    expect(entry).toMatchObject({ site: "a.com", action: "type", answer: "once" });
    expect(Object.keys(entry!)).not.toContain("text");
    expect(Object.keys(entry!)).not.toContain("label");
    expect(Object.keys(entry!)).not.toContain("element");
    expect(JSON.stringify(logger.snapshot())).not.toContain("비밀스러운 검색어");
  });
});

// ── T-1859: 로그인한 창 누르기의 세션 범위 (PM-29 2026-12-03 개정) ─────────────────────────

/** An in-memory press scope like the grant store's: the sessions and sites the user answered "this session" for. */
function memoryPressScopes() {
  const allowed = new Set<string>();
  const added: Array<[string, string]> = [];
  const scopes: BrowserPressScopes = {
    pressAllowed: (key, site) => allowed.has(`${key} ${site}`),
    addPress: (key, site) => {
      added.push([key, site]);
      allowed.add(`${key} ${site}`);
    },
  };
  return { scopes, added };
}

function memoryVisits() {
  const lines: VisitEntry[] = [];
  const visits: BrowserVisitLogPort = { record: (_projectId, entry) => void lines.push(entry) };
  return { visits, pressed: () => lines.filter((l) => l.outcome === "pressed") };
}

const NEXT: Described = { ok: true, tag: "button", kind: "button", label: "다음", pageUrl: PAGE_URL };
const PAY: Described = { ok: true, tag: "button", kind: "button", label: "결제하기", pageUrl: PAGE_URL };
const OTHER_SITE_NEXT: Described = { ...NEXT, pageUrl: "https://b.com/p" };

describe("BrowserToolRegistry — 누르기 세션 범위 (PM-29, T-1859)", () => {
  it("PM-29 범위 없는 첫 누르기는 한 번·세션을 묻고, 세션을 고르면 그 세션·사이트에 기록하고 누른다 (C38)", async () => {
    const press = memoryPressScopes();
    const { registry, asked, mouse, open } = loggedInSetup({ describes: [NEXT], pressScopes: press.scopes, answer: () => "session" });
    await open(registry, "logged-in");
    await registry.executeTool("browser_click", { element: 1 });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "browser-action", scopes: ["once", "session"] });
    expect(asked[0]!.kind === "browser-action" && asked[0]!.browserAction.why).toBeUndefined();
    expect(press.added).toEqual([[KEY, "a.com"]]);
    expect(mouse()).toHaveLength(3);
  });

  it("PM-29 세션 범위를 고른 뒤 같은 사이트의 다음 버튼은 묻지 않고 눌리고, 로그에 글자가 없다 (C39)", async () => {
    const logger = new InMemoryStructuredLogger();
    const press = memoryPressScopes();
    press.scopes.addPress(KEY, "a.com");
    const { registry, asked, mouse, open } = loggedInSetup({ describes: [NEXT], pressScopes: press.scopes, logger });
    await open(registry, "logged-in");
    await registry.executeTool("browser_click", { element: 1 });
    expect(asked).toEqual([]);
    expect(mouse()).toHaveLength(3);
    const pass = logger.snapshot().filter((e) => e.event === "browser.action_session_pass");
    expect(pass).toEqual([expect.objectContaining({ site: "a.com", action: "click" })]);
    expect(JSON.stringify(pass)).not.toContain("다음");
  });

  it("PM-29 다른 사이트의 버튼은 다시 묻고 세션을 제안한다 (C40)", async () => {
    const press = memoryPressScopes();
    press.scopes.addPress(KEY, "a.com");
    const { registry, asked, open } = loggedInSetup({ describes: [OTHER_SITE_NEXT], pressScopes: press.scopes });
    await open(registry, "logged-in");
    await registry.executeTool("browser_click", { element: 1 });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ scopes: ["once", "session"], browserAction: { site: "b.com" } });
  });

  it("PM-29 한 번 승인은 범위를 남기지 않아 같은 누르기를 다시 묻는다 (C41)", async () => {
    const press = memoryPressScopes();
    const { registry, asked, open } = loggedInSetup({ describes: [NEXT], pressScopes: press.scopes, answer: () => "once" });
    await open(registry, "logged-in");
    await registry.executeTool("browser_click", { element: 1 });
    await registry.executeTool("browser_click", { element: 1 });
    expect(asked).toHaveLength(2);
    expect(press.added).toEqual([]);
  });

  it("PM-29 거부하면 눌리지 않고 방문 기록에도 누르기 줄이 없다 (C42)", async () => {
    const press = memoryPressScopes();
    const log = memoryVisits();
    const { registry, mouse, open } = loggedInSetup({ describes: [NEXT], pressScopes: press.scopes, visits: log.visits, answer: () => "deny" });
    await open(registry, "logged-in");
    await registry.executeTool("browser_click", { element: 1 });
    expect(mouse()).toEqual([]);
    expect(log.pressed()).toEqual([]);
    expect(press.added).toEqual([]);
  });

  it("T-1929 C9 누르기 승인에 답이 없으면 눌리지 않고 방문 기록에도 누르기 줄이 없다", async () => {
    const press = memoryPressScopes();
    const log = memoryVisits();
    const { registry, mouse, open } = loggedInSetup({ describes: [NEXT], pressScopes: press.scopes, visits: log.visits, answer: () => "unanswered" });
    await open(registry, "logged-in");
    expect(await registry.executeTool("browser_click", { element: 1 })).toBe(COPY.actionUnanswered);
    expect(COPY.actionUnanswered).not.toBe(COPY.actionDenied);
    expect(mouse()).toEqual([]);
    expect(log.pressed()).toEqual([]);
    expect(press.added).toEqual([]);
  });

  it("PM-29 세션 범위가 있어도 결제하기는 한 번만 묻고 이유를 싣는다 — session 답이 와도 기록하지 않는다 (C43)", async () => {
    const press = memoryPressScopes();
    press.scopes.addPress(KEY, "a.com");
    const { registry, asked, mouse, open } = loggedInSetup({ describes: [PAY], pressScopes: press.scopes, answer: () => "session" });
    await open(registry, "logged-in");
    await registry.executeTool("browser_click", { element: 1 });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ scopes: ["once"], browserAction: { why: "danger-word" } });
    expect(press.added).toEqual([[KEY, "a.com"]]);
    expect(mouse()).toEqual([]);
  });

  it("PM-29 에이전트가 표시한 누르기는 범위가 있어도 묻고, 표시 false 는 위험한 버튼을 묻지 않게 하지 못한다 (C44)", async () => {
    const link: Described = { ok: true, tag: "a", kind: "link", label: "다음", href: "https://a.com/2", pageUrl: PAGE_URL };
    const tab: Described = { ok: true, tag: "div", kind: "tab", label: "후기", role: "tab", pageUrl: PAGE_URL };
    const cases: Array<[Described, boolean, string]> = [
      [NEXT, true, "marked"],
      [PAY, false, "danger-word"],
      [link, true, "marked"],
      [tab, true, "marked"],
    ];
    for (const [element, leavesTrace, why] of cases) {
      const press = memoryPressScopes();
      press.scopes.addPress(KEY, "a.com");
      const { registry, asked, open } = loggedInSetup({ describes: [element], pressScopes: press.scopes, answer: () => "deny" });
      await open(registry, "logged-in");
      await registry.executeTool("browser_click", { element: 1, leavesTrace });
      expect(asked, String(element["label"])).toHaveLength(1);
      expect(asked[0], String(element["label"])).toMatchObject({ scopes: ["once"], browserAction: { why } });
    }
  });

  it("PM-29 세션 범위가 있어도 글자 입력은 한 번만 묻는다 (C45)", async () => {
    const press = memoryPressScopes();
    press.scopes.addPress(KEY, "a.com");
    const { registry, asked, open } = loggedInSetup({ describes: [SEARCH_BOX], pressScopes: press.scopes });
    await open(registry, "logged-in");
    await registry.executeTool("browser_type", { element: 2, text: "영화" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ scopes: ["once"] });
  });

  it("PM-29 세션 범위 없이는 몇 번을 눌러도 묻는다 — 범위는 승인 창 답으로만 생긴다 (C46)", async () => {
    const press = memoryPressScopes();
    const { registry, asked, open } = loggedInSetup({ describes: [NEXT], pressScopes: press.scopes, answer: () => "once" });
    await open(registry, "logged-in");
    for (let i = 0; i < 3; i += 1) await registry.executeTool("browser_click", { element: 1, leavesTrace: false });
    expect(asked).toHaveLength(3);
    expect(press.added).toEqual([]);
  });

  it("PM-29 범위로 지나가는 사이 요소가 바뀌면 누르지 않는다 (C46b)", async () => {
    const press = memoryPressScopes();
    press.scopes.addPress(KEY, "a.com");
    const { registry, mouse, open } = loggedInSetup({ describes: [NEXT, { ...NEXT, label: "결제하기" }], pressScopes: press.scopes });
    await open(registry, "logged-in");
    const out = String(await registry.executeTool("browser_click", { element: 1 }));
    expect(out).toBe(COPY.elementChanged.replace("{{n}}", "1"));
    expect(mouse()).toEqual([]);
  });

  it("PM-29 눌린 누르기는 방문 기록에 한 줄 — 승인·묻지 않음을 가른다 (C47)", async () => {
    const log = memoryVisits();
    const press = memoryPressScopes();
    const { registry, open } = loggedInSetup({ describes: [NEXT], pressScopes: press.scopes, visits: log.visits, answer: () => "session" });
    await open(registry, "logged-in");
    await registry.executeTool("browser_click", { element: 1 });
    await registry.executeTool("browser_click", { element: 1 });
    expect(log.pressed()).toEqual([
      expect.objectContaining({ window: "logged-in", address: "a.com/p", press: { kind: "button", label: "다음", by: "asked" } }),
      expect.objectContaining({ window: "logged-in", address: "a.com/p", press: { kind: "button", label: "다음", by: "session" } }),
    ]);
  });

  it("PM-29 요소가 바뀌어 누르지 않았거나 익명 창이면 누르기 줄이 없다 (C48)", async () => {
    const changed = memoryVisits();
    const press = memoryPressScopes();
    press.scopes.addPress(KEY, "a.com");
    const a = loggedInSetup({ describes: [NEXT, { ...NEXT, label: "x" }], pressScopes: press.scopes, visits: changed.visits });
    await a.open(a.registry, "logged-in");
    await a.registry.executeTool("browser_click", { element: 1 });
    expect(changed.pressed()).toEqual([]);
    const anon = memoryVisits();
    const b = loggedInSetup({ visits: anon.visits });
    await b.open(b.registry);
    await b.registry.executeTool("browser_click", { element: 1 });
    expect(anon.pressed()).toEqual([]);
  });
});

// ── T-1494: 로그인한 창에서는 응답을 내주지 않는다 (PM-27) ─────────────────────────────

describe("BrowserToolRegistry — 로그인한 창의 응답 읽기 (PM-27, T-1494)", () => {
  function emitTokenResponse(cdp: FakeCdp): void {
    // The window open now — after a close and reopen the earlier tab's session is gone.
    const sessionId = cdp.sent.findLast((c) => c.sessionId)!.sessionId!;
    cdp.emit({ method: "Network.requestWillBeSent", params: { requestId: "t1", request: { method: "POST" } }, sessionId });
    cdp.emit({
      method: "Network.responseReceived",
      params: { requestId: "t1", type: "Fetch", response: { url: "https://a.com/oauth/refresh", status: 200, mimeType: "application/json" } },
      sessionId,
    });
    cdp.emit({ method: "Network.loadingFinished", params: { requestId: "t1", encodedDataLength: 64 }, sessionId });
    cdp.handlers.set("Network.getResponseBody", async () => ({ body: '{"access_token":"TOKEN-SECRET"}', base64Encoded: false }));
  }
  const responsesDir = () => path.join(home, "browser", "responses");

  it("PM-27 로그인한 창에서 목록을 부르면 거절 문장 하나 — 주소·번호가 없다", async () => {
    const { registry, cdp, open } = loggedInSetup();
    await open(registry, "logged-in");
    emitTokenResponse(cdp());
    const out = String(await registry.executeTool("browser_responses", {}));
    expect(out).toBe(COPY.responsesLoggedIn);
    expect(out).not.toContain("oauth");
    expect(out).not.toMatch(/^1\./m);
  });

  it("PM-27 로그인한 창에서 번호를 줘도 본문을 읽지 않고 파일도 남기지 않는다", async () => {
    const { registry, cdp, open } = loggedInSetup();
    await open(registry, "logged-in");
    emitTokenResponse(cdp());
    const out = String(await registry.executeTool("browser_responses", { response: 1 }));
    expect(out).toBe(COPY.responsesLoggedIn);
    expect(out).not.toContain("TOKEN-SECRET");
    expect(cdp().methods()).not.toContain("Network.getResponseBody");
    expect(fs.existsSync(responsesDir()) ? fs.readdirSync(responsesDir()) : []).toEqual([]);
  });

  it("PM-27 판정은 지금 창의 종류를 따른다 — 로그인한 창을 닫고 익명 창으로 열면 종전대로 내준다", async () => {
    const { registry, fake, open } = loggedInSetup();
    await open(registry, "logged-in");
    expect(await registry.executeTool("browser_responses", {})).toBe(COPY.responsesLoggedIn);
    await registry.executeTool("browser_close", {});
    await open(registry, "anonymous");
    const cdp = fake.launched.at(-1)!.cdp;
    emitTokenResponse(cdp);
    const list = String(await registry.executeTool("browser_responses", {}));
    expect(list).toContain("1. POST 200 Fetch application/json 64B https://a.com/oauth/refresh");
    const saved = String(await registry.executeTool("browser_responses", { response: 1 }));
    expect(saved).toContain("TOKEN-SECRET");
    expect(fs.readdirSync(responsesDir())).toHaveLength(1);
  });

  it("T-1494 도구 설명이 로그인한 창에서는 내주지 않는다고 말한다", () => {
    expect(MODEL_COPY.tools.browser_responses).toContain("not in the logged-in window");
    expect(COPY.responsesLoggedIn).toContain("{{tool:browser_read}}");
  });
});

describe("T-1548 도구 문 — 이름과 본문의 짝", () => {
  // Every browser schema refuses a field it does not list, so this input is wrong for each of them.
  it.each([...BROWSER_TOOL_NAMES])("T1548 B1 %s 의 틀린 입력은 자기 이름의 invalidInputText 로 거절되고 창을 띄우지 않는다", async (name) => {
    const { registry, fake } = setup();
    await expect(registry.executeTool(name, { __bogus: 1 }, new AbortController().signal)).rejects.toThrow(
      new RegExp(`^${name}: invalid input — .*/__bogus: Unexpected property`),
    );
    expect(fake.launched).toHaveLength(0);
  });
});

describe("요소 줄의 상태 (T-1861)", () => {
  const S = COPY.elementState;
  const T = (text: string) => COPY.elementTitle.replace("{{text}}", text);
  async function readLines(elements: PageSpec["elements"]): Promise<string> {
    const { registry } = setup({ answer: "once", page: { ...PAGE, elements } });
    return String(await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/complexes/1" }));
  }

  it("L1 상태·title 이 없으면 줄은 지금 모양 그대로다", async () => {
    const out = await readLines([
      { n: 1, kind: "link", label: "다음", href: "https://fin.land.naver.com/complexes/2" },
      { n: 2, kind: "button", label: "검색" },
    ]);
    expect(out).toContain('[1] link "다음" → https://fin.land.naver.com/complexes/2');
    expect(out.split("\n")).toContain('[2] button "검색"');
  });

  it("L2 상태와 title 을 각자 괄호로 싣는다", async () => {
    const out = await readLines([{ n: 1, kind: "button", label: "CGV연남", states: ["selected"], title: "선택됨" }]);
    expect(out.split("\n")).toContain(`[1] button "CGV연남" (${S.selected}) (${T("선택됨")})`);
  });

  it("L3 상태는 표 순서로 적는다", async () => {
    const out = await readLines([{ n: 1, kind: "tab", label: "A", states: ["disabled", "selected"] }]);
    expect(out.split("\n")).toContain(`[1] tab "A" (${S.selected}, ${S.disabled})`);
  });

  it("L4 current 는 상태 괄호 끝에 싣는다", async () => {
    const out = await readLines([
      { n: 1, kind: "link", label: "홈", current: "page" },
      { n: 2, kind: "tab", label: "B", states: ["selected"], current: "step" },
    ]);
    const lines = out.split("\n");
    expect(lines).toContain(`[1] link "홈" (${COPY.elementCurrent.replace("{{value}}", "page")})`);
    expect(lines).toContain(`[2] tab "B" (${S.selected}, ${COPY.elementCurrent.replace("{{value}}", "step")})`);
  });

  it("L5 쉼표를 품은 title 은 상태 괄호와 따로 놓인다", async () => {
    const out = await readLines([{ n: 1, kind: "input:checkbox", label: "동의", states: ["checked"], title: "a, b" }]);
    expect(out.split("\n")).toContain(`[1] input:checkbox "동의" (${S.checked}) (${T("a, b")})`);
  });

  it("L6 괄호 묶음은 모두 주소 앞에 온다", async () => {
    const out = await readLines([
      { n: 1, kind: "link", label: "다음", href: "https://fin.land.naver.com/complexes/2", states: ["expanded"], title: "더 보기" },
    ]);
    expect(out.split("\n")).toContain(`[1] link "다음" (${S.expanded}) (${T("더 보기")}) → https://fin.land.naver.com/complexes/2`);
  });
});

describe("browser_click — maxChars 와 승인 (T-1975)", () => {
  it("T-1975 P9 maxChars 를 같이 줘도 누르기 승인 물음과 거부 결과는 같다", async () => {
    const { registry, asked, mouse, open } = loggedInSetup({ answer: () => "deny" });
    await open(registry, "logged-in");
    const plain = await registry.executeTool("browser_click", { element: 1, leavesTrace: true });
    const sized = await registry.executeTool("browser_click", { element: 1, leavesTrace: true, maxChars: 20_000 });
    expect(sized).toEqual(plain);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
    expect(mouse()).toEqual([]);
  });
});
