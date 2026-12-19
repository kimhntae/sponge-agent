/**
 * 이동 가드 — 창이 무엇을 불러올 수 있나 (spec PM-26·PM-28, T-046 design §5 R-12 ①~⑥).
 */
import { describe, expect, it, vi } from "vitest";
import { decidePausedRequest, isWindowNavigation } from "../../../../src/adapters/tools/browser/navigation-guard.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import type { BrowserTab, NewTabRequest } from "../../../../src/platform/browser/fleet.js";
import type { CdpEvent } from "../../../../src/platform/browser/cdp.js";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import type { BrowserSiteGrant } from "../../../../src/contracts/security/browser-grants.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { fakeFleetDeps, flush } from "../../../helpers/fake-browser.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

/** How these windows are described in the visit log (T-1501) — not what these tests check. */
const AGENT_VISIT = { window: "anonymous", run: "conversation" } as const;

const MAIN = "TARGET";
const paused = (url: string, resourceType = "Document", frameId = MAIN) => ({
  requestId: "R",
  resourceType,
  frameId,
  request: { url, method: "GET" },
});
const ctx = (allowed: string[], resolved: string[] = ["93.184.216.34"]) => ({
  mainFrameId: MAIN,
  isAllowedHost: (host: string) => allowed.includes(host),
  resolve: vi.fn(async () => resolved),
});

describe("decidePausedRequest", () => {
  it("PM-26 R-12 ① 창 주소가 승인 밖 호스트로 → 막고 그 호스트를 남긴다", async () => {
    expect(await decidePausedRequest(paused("https://evil.com/x"), ctx(["a.com"]))).toEqual({
      action: "fail",
      note: { kind: "other-site", host: "evil.com" },
    });
  });

  it("PM-26 R-12 ② 승인 안 호스트 → 계속", async () => {
    expect(await decidePausedRequest(paused("https://a.com/next"), ctx(["a.com"]))).toEqual({ action: "continue" });
  });

  it("PM-28 R-12 ③ 승인 안이어도 DNS 가 사설로 풀리면 막는다", async () => {
    expect(await decidePausedRequest(paused("https://a.com/"), ctx(["a.com"], ["10.0.0.5"]))).toEqual({
      action: "fail",
      note: { kind: "inner", url: "https://a.com/", reason: "private" },
    });
  });

  it("PM-26 R-12 ④ 하위 요청은 승인 밖 공개 호스트여도 계속 — DNS 도 풀지 않는다", async () => {
    const c = ctx(["a.com"]);
    for (const type of ["Script", "Image", "XHR", "Stylesheet"]) {
      expect(await decidePausedRequest(paused("https://cdn.other.com/a.js", type), c)).toEqual({ action: "continue" });
    }
    // 다른 프레임(iframe)의 문서도 하위 요청이다.
    expect(await decidePausedRequest(paused("https://ads.other.com/", "Document", "IFRAME"), c)).toEqual({ action: "continue" });
    expect(c.resolve).not.toHaveBeenCalled();
  });

  it("PM-28 R-12 ⑤ 하위 요청이 글자 그대로 안쪽 주소면 막는다", async () => {
    for (const url of ["http://127.0.0.1:3992/rpc", "http://localhost:8080/", "http://192.168.0.1/admin"]) {
      expect(await decidePausedRequest(paused(url, "XHR"), ctx(["a.com"]))).toEqual({ action: "fail" });
    }
  });

  it("PM-28 창 주소가 file:·안쪽이면 막는다", async () => {
    expect(await decidePausedRequest(paused("file:///etc/passwd"), ctx(["a.com"]))).toMatchObject({ action: "fail", note: { kind: "inner", reason: "scheme" } });
    expect(await decidePausedRequest(paused("http://localhost/"), ctx(["localhost"]))).toMatchObject({ action: "fail", note: { kind: "inner", reason: "local-name" } });
  });
});

describe("BrowserWindows — 가드 배선", () => {
  function fakeTab() {
    const listeners = new Set<(event: CdpEvent) => void>();
    const newTabListeners = new Set<(request: NewTabRequest) => void>();
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const tab: BrowserTab = {
      projectId: "daily",
      sessionKey: "k",
      window: "anonymous",
      contextId: "ctx",
      targetId: MAIN,
      sessionId: "S",
      send: async (method, params) => {
        sent.push({ method, params: params ?? {} });
        return {};
      },
      on: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      withBlankTab: async () => {
        throw new Error("not used");
      },
      onNewTab: (listener) => {
        newTabListeners.add(listener);
        return () => newTabListeners.delete(listener);
      },
    };
    return {
      tab,
      sent,
      emit: (event: CdpEvent) => listeners.forEach((l) => l(event)),
      newTab: (request: NewTabRequest) => newTabListeners.forEach((l) => l(request)),
    };
  }

  const allowA = { isAllowedHost: (h: string) => h === "a.com", resolve: async () => ["93.184.216.34"] };
  const of = (sent: Array<{ method: string; params: Record<string, unknown> }>, method: string) => sent.filter((c) => c.method === method);

  it("PM-26 R-12 ⑥ (T-1488 D1) 에이전트 창의 막힌 링크 이동은 204 로 답해 창이 이동하지 않는다 — 승인 창 없이, 메모는 다음 결과용", async () => {
    const { tab, sent, emit } = fakeTab();
    const requestApproval = vi.fn();
    const windows = new BrowserWindows();
    const window = await windows.attach(tab, { ...allowA, blockedNavigation: "stay", visit: AGENT_VISIT });
    expect(sent.map((c) => c.method)).toEqual(["Page.enable", "Network.enable", "Page.setInterceptFileChooserDialog", "Fetch.enable"]);
    emit({ method: "Fetch.requestPaused", params: paused("https://b.com/"), sessionId: "S" });
    emit({ method: "Fetch.requestPaused", params: { ...paused("https://a.com/"), requestId: "R2" }, sessionId: "S" });
    await flush();
    expect(of(sent, "Fetch.fulfillRequest")).toEqual([
      { method: "Fetch.fulfillRequest", params: { requestId: "R", responseCode: 204, responseHeaders: [] } },
    ]);
    expect(of(sent, "Fetch.failRequest")).toEqual([]);
    expect(of(sent, "Fetch.continueRequest")).toEqual([{ method: "Fetch.continueRequest", params: { requestId: "R2" } }]);
    expect(windows.drainNotes(window)).toEqual([{ kind: "other-site", host: "b.com" }]);
    expect(windows.drainNotes(window)).toEqual([]);
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("PM-28 (T-1488 D1) 에이전트 창이어도 하위 요청의 막힘은 BlockedByClient 그대로", async () => {
    const { tab, sent, emit } = fakeTab();
    const windows = new BrowserWindows();
    await windows.attach(tab, { ...allowA, blockedNavigation: "stay", visit: AGENT_VISIT });
    emit({ method: "Fetch.requestPaused", params: { ...paused("http://127.0.0.1/x", "Image"), requestId: "Ra" }, sessionId: "S" });
    emit({ method: "Fetch.requestPaused", params: { ...paused("http://127.0.0.1/x", "Document", "IFRAME"), requestId: "Rb" }, sessionId: "S" });
    emit({ method: "Fetch.requestPaused", params: { ...paused("https://cdn.other.com/a.js", "Script"), requestId: "Rc" }, sessionId: "S" });
    await flush();
    expect(of(sent, "Fetch.failRequest")).toEqual([
      { method: "Fetch.failRequest", params: { requestId: "Ra", errorReason: "BlockedByClient" } },
      { method: "Fetch.failRequest", params: { requestId: "Rb", errorReason: "BlockedByClient" } },
    ]);
    expect(of(sent, "Fetch.continueRequest")).toEqual([{ method: "Fetch.continueRequest", params: { requestId: "Rc" } }]);
    expect(of(sent, "Fetch.fulfillRequest")).toEqual([]);
  });

  it("PM-28 (T-1488) 에이전트 창의 주 문서 안쪽 주소 이동도 204 — 메모는 남는다", async () => {
    const { tab, sent, emit } = fakeTab();
    const windows = new BrowserWindows();
    const window = await windows.attach(tab, { ...allowA, blockedNavigation: "stay", visit: AGENT_VISIT });
    const input = paused("http://127.0.0.1:3992/");
    emit({ method: "Fetch.requestPaused", params: input, sessionId: "S" });
    await flush();
    expect(of(sent, "Fetch.fulfillRequest")).toEqual([
      { method: "Fetch.fulfillRequest", params: { requestId: "R", responseCode: 204, responseHeaders: [] } },
    ]);
    expect(of(sent, "Fetch.failRequest")).toEqual([]);
    const expected = await decidePausedRequest(input, { ...allowA, mainFrameId: MAIN });
    expect(expected.action).toBe("fail");
    expect(windows.drainNotes(window)).toEqual([expected.action === "fail" ? expected.note : undefined]);
  });

  it("(T-1488 D2) error-page 창의 막힌 주 문서 이동은 BlockedByClient 로 답한다", async () => {
    const { tab, sent, emit } = fakeTab();
    const windows = new BrowserWindows();
    const window = await windows.attach(tab, { ...allowA, blockedNavigation: "error-page", visit: AGENT_VISIT });
    emit({ method: "Fetch.requestPaused", params: paused("https://b.com/"), sessionId: "S" });
    emit({ method: "Fetch.requestPaused", params: { ...paused("https://a.com/"), requestId: "R2" }, sessionId: "S" });
    await flush();
    expect(of(sent, "Fetch.failRequest")).toEqual([
      { method: "Fetch.failRequest", params: { requestId: "R", errorReason: "BlockedByClient" } },
    ]);
    expect(of(sent, "Fetch.fulfillRequest")).toEqual([]);
    expect(of(sent, "Fetch.continueRequest")).toEqual([{ method: "Fetch.continueRequest", params: { requestId: "R2" } }]);
    expect(windows.drainNotes(window)).toEqual([{ kind: "other-site", host: "b.com" }]);
  });

  it("(T-1488 D3) isWindowNavigation — 주 프레임의 Document 만 창의 이동이다", () => {
    expect(isWindowNavigation(paused("https://b.com/"), MAIN)).toBe(true);
    expect(isWindowNavigation(paused("https://b.com/", "Document", "IFRAME"), MAIN)).toBe(false);
    for (const type of ["XHR", "Image", "Script"]) expect(isWindowNavigation(paused("https://b.com/", type), MAIN)).toBe(false);
  });

  it("같은 컨텍스트는 한 번만 붙인다", async () => {
    const { tab, sent } = fakeTab();
    const windows = new BrowserWindows();
    const guard = { isAllowedHost: () => true, resolve: async () => [], blockedNavigation: "stay" as const, visit: AGENT_VISIT };
    const a = await windows.attach(tab, guard);
    const b = await windows.attach(tab, guard);
    expect(a).toBe(b);
    expect(sent.filter((c) => c.method === "Fetch.enable")).toHaveLength(1);
  });
});

describe("도구가 붙이는 가드 — 창 종류별 승인 (T-1471 D10)", () => {
  async function openLoggedInWindow(grants: BrowserSiteGrant[], window: "logged-in" | "anonymous" = "logged-in") {
    const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
      cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: "https://a.com/p" } } }));
      cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: 101 }));
      cdp.handlers.set("Runtime.evaluate", async () => ({
        result: { value: { title: "t", url: "https://a.com/p", text: "x", elements: [], more: 0 } },
      }));
    });
    const registry = toolRegistryForTest(createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: grants }), add: () => ({ ok: true }) },
      sessionKey: normalizeStoreSessionKey("project:daily:cli"),
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async () => "once",
      homeDir: "/unused",
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
    }));
    await registry.executeTool("browser_open", { url: "https://a.com/p", window });
    const cdp = fake.launched[0]!.cdp;
    const sessionId = cdp.sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
    const navigate = async (requestId: string, url: string) => {
      cdp.emit({
        method: "Fetch.requestPaused",
        params: paused(url, "Document", sessionId.replace("session-", "")),
        sessionId,
      });
      void requestId;
      await flush();
    };
    let tabs = 0;
    const newTab = async (url: string) => {
      const id = `NEW-${String(++tabs)}`;
      cdp.emit({
        method: "Target.attachedToTarget",
        params: { sessionId: `NT-${id}`, waitingForDebugger: true, targetInfo: { targetId: id, type: "page", openerId: sessionId.replace("session-", "") } },
      });
      await flush();
      cdp.emit({ method: "Fetch.requestPaused", params: { ...paused(url, "Document", id), requestId: "RN" }, sessionId: `NT-${id}` });
      await flush();
    };
    return { cdp, navigate, newTab, sessionId };
  }

  it("PM-26 로그인한 창에서 다른 사이트로 가는 링크는 그 사이트의 로그인한 창 승인을 요구한다", async () => {
    const grants: BrowserSiteGrant[] = [
      { site: "a.com", domain: false, window: "logged-in" },
      // 익명 창 승인은 로그인한 창의 이동을 허락하지 않는다.
      { site: "b.com", domain: false, window: "anonymous" },
    ];
    const { cdp, navigate } = await openLoggedInWindow(grants);
    await navigate("R", "https://b.com/next");
    expect(cdp.sent.filter((c) => c.method === "Fetch.fulfillRequest")).toHaveLength(1);
    expect(cdp.sent.filter((c) => c.method === "Fetch.continueRequest")).toHaveLength(0);
    grants.push({ site: "b.com", domain: false, window: "logged-in" });
    await navigate("R", "https://b.com/next");
    expect(cdp.sent.filter((c) => c.method === "Fetch.continueRequest")).toHaveLength(1);
    expect(cdp.sent.filter((c) => c.method === "Fetch.fulfillRequest")).toHaveLength(1);
  });

  it("PM-26 (T-1488 D2) 도구가 연 창은 막힌 이동을 204 로 — 익명·로그인한 창 모두", async () => {
    for (const window of ["anonymous", "logged-in"] as const) {
      const { cdp, navigate } = await openLoggedInWindow([{ site: "a.com", domain: false, window }], window);
      await navigate("R", "https://b.com/next");
      const fulfilled = cdp.sent.filter((c) => c.method === "Fetch.fulfillRequest");
      expect(fulfilled).toHaveLength(1);
      expect(fulfilled[0]!.params).toMatchObject({ requestId: "R", responseCode: 204 });
      expect(cdp.sent.filter((c) => c.method === "Fetch.failRequest")).toHaveLength(0);
      expect(cdp.sent.filter((c) => c.method === "Fetch.continueRequest")).toHaveLength(0);
    }
  });

  it("PM-26 W7 (T-1492) 로그인한 창이 연 새 탭 — 익명 창으로만 승인된 사이트는 창에서 열지 않고, 로그인한 창 승인이 생기면 연다", async () => {
    const grants: BrowserSiteGrant[] = [
      { site: "a.com", domain: false, window: "logged-in" },
      { site: "b.com", domain: false, window: "anonymous" },
    ];
    const { cdp, newTab, sessionId } = await openLoggedInWindow(grants);
    const navigations = () => cdp.sent.filter((c) => c.method === "Page.navigate" && c.sessionId === sessionId).map((c) => c.params["url"]);
    const before = navigations().length;
    await newTab("https://b.com/next");
    expect(navigations()).toHaveLength(before);
    expect(cdp.sent.filter((c) => c.method === "Target.closeTarget" && c.params["targetId"] === "NEW-1")).toHaveLength(1);
    grants.push({ site: "b.com", domain: false, window: "logged-in" });
    await newTab("https://b.com/next");
    expect(navigations().slice(before)).toEqual(["https://b.com/next"]);
  });
});

/** 예약 run 의 창 이동도 열기처럼 영구 승인만 본다 (T-1601 §5 G1~G3, spec PM-11·PM-26). */
describe("도구가 붙이는 가드 — 예약 run 의 이동은 영구 승인만 (T-1601)", () => {
  type Trust = "live-owner" | "deferred-owner";
  async function openAnonymous(trust: { current: Trust }) {
    const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
      cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: "https://a.com/p" } } }));
      cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: 101 }));
      cdp.handlers.set("Runtime.evaluate", async () => ({
        result: { value: { title: "t", url: "https://a.com/p", text: "x", elements: [], more: 0 } },
      }));
    });
    const registry = toolRegistryForTest(createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: {
        view: () => ({
          session: [{ site: "b.com", domain: false, window: "anonymous" }],
          persistent: [{ site: "a.com", domain: false, window: "anonymous" }],
        }),
        add: () => ({ ok: true }),
      },
      sessionKey: normalizeStoreSessionKey("project:daily:cli"),
      getTrust: () => ({ reach: "owner-only", trust: trust.current }),
      channelType: () => "cli",
      requestApproval: async () => "once",
      homeDir: "/unused",
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
    }));
    await registry.executeTool("browser_open", { url: "https://a.com/p" });
    const cdp = fake.launched[0]!.cdp;
    const sessionId = cdp.sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
    const navigate = async (url: string) => {
      cdp.emit({ method: "Fetch.requestPaused", params: paused(url, "Document", sessionId.replace("session-", "")), sessionId });
      await flush();
    };
    const count = (method: string) => cdp.sent.filter((c) => c.method === method).length;
    return { navigate, count };
  }

  it("PM-11 PM-26 G1 예약 run 의 창은 세션 승인 사이트로 이동하지 못한다", async () => {
    const { navigate, count } = await openAnonymous({ current: "deferred-owner" });
    await navigate("https://b.com/next");
    expect(count("Fetch.fulfillRequest")).toBe(1);
    expect(count("Fetch.continueRequest")).toBe(0);
  });

  it("PM-26 G2 대화 세션의 창은 같은 조건에서 이동한다", async () => {
    const { navigate, count } = await openAnonymous({ current: "live-owner" });
    await navigate("https://b.com/next");
    expect(count("Fetch.continueRequest")).toBe(1);
    expect(count("Fetch.fulfillRequest")).toBe(0);
  });

  it("G3 신뢰는 판정 때마다 읽는다", async () => {
    const trust: { current: Trust } = { current: "live-owner" };
    const { navigate, count } = await openAnonymous(trust);
    await navigate("https://b.com/next");
    expect(count("Fetch.continueRequest")).toBe(1);
    trust.current = "deferred-owner";
    await navigate("https://b.com/next");
    expect(count("Fetch.fulfillRequest")).toBe(1);
    expect(count("Fetch.continueRequest")).toBe(1);
  });
});
