/**
 * 새 탭이 열려던 주소 — 창 이동과 같은 판정, 승인 안 GET 만 대화의 창에서 연다 (T-1492 design §5 C1·C2·G1·G2·W1~W7, spec PM-26·PM-28).
 */
import { describe, expect, it, vi } from "vitest";
import { parseAttachedToTarget } from "../../../../src/contracts/browser/cdp-results.js";
import { decidePausedRequest } from "../../../../src/adapters/tools/browser/navigation-guard.js";
import { decideWindowAddress } from "../../../../src/core/security/browser-navigation.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import type { BrowserTab, NewTabRequest } from "../../../../src/platform/browser/fleet.js";
import type { BrowserWindowKind } from "../../../../src/contracts/security/browser-grants.js";
import { CdpError, type CdpEvent } from "../../../../src/platform/browser/cdp.js";
import { flush } from "../../../helpers/fake-browser.js";
import { makeLogger, type MockLogger } from "../../../helpers/logger.js";

/** How these windows are described in the visit log (T-1501) — not what these tests check. */
const AGENT_VISIT = { window: "anonymous", run: "conversation" } as const;

const MAIN = "TARGET";

describe("Target.attachedToTarget 파서 (T-1492)", () => {
  it("C1 선택 칸이 있든 없든 읽는다", () => {
    const full = parseAttachedToTarget({
      sessionId: "S",
      waitingForDebugger: true,
      targetInfo: { targetId: "P", type: "page", url: "", openerId: "W", browserContextId: "C", attached: true },
    });
    expect(full.ok && full.value.targetInfo).toMatchObject({ targetId: "P", type: "page", openerId: "W", browserContextId: "C" });
    const bare = parseAttachedToTarget({ sessionId: "S", waitingForDebugger: false, targetInfo: { targetId: "P", type: "page" } });
    expect(bare.ok && bare.value.targetInfo.openerId).toBeUndefined();
    expect(bare.ok && bare.value.targetInfo.browserContextId).toBeUndefined();
  });

  it("C2 sessionId·targetInfo 가 없거나 targetId 가 문자열이 아니면 거부", () => {
    expect(parseAttachedToTarget({ waitingForDebugger: true, targetInfo: { targetId: "P", type: "page" } }).ok).toBe(false);
    expect(parseAttachedToTarget({ sessionId: "S", waitingForDebugger: true }).ok).toBe(false);
    expect(parseAttachedToTarget({ sessionId: "S", waitingForDebugger: true, targetInfo: { targetId: 7, type: "page" } }).ok).toBe(false);
  });
});

const ADDRESSES = [
  "https://ok.example/",
  "https://evil.example/",
  "file:///Users/x/.ssh/id_rsa",
  "http://127.0.0.1:18789/",
  "http://192.168.0.1/",
  "data:text/html,x",
  "blob:https://ok.example/u",
  "javascript:alert(1)",
];

describe("decideWindowAddress (T-1492 D2)", () => {
  const ctx = (resolved = ["93.184.216.34"]) => {
    const isAllowedHost = vi.fn((host: string) => host === "ok.example");
    return { isAllowedHost, resolve: vi.fn(async () => resolved) };
  };

  it("PM-26 PM-28 G1 승인 안 주소만 허용 — 승인 밖은 호스트를 담아, 안쪽·스킴 주소는 승인 조회 없이 막는다", async () => {
    const results = [];
    for (const url of ADDRESSES) {
      const c = ctx();
      const decision = await decideWindowAddress(url, c);
      results.push(decision.action);
      if (url === "https://evil.example/") expect(decision).toEqual({ action: "fail", note: { kind: "other-site", host: "evil.example" } });
      if (url !== "https://ok.example/" && url !== "https://evil.example/") {
        expect(decision).toMatchObject({ action: "fail", note: { kind: "inner" } });
        expect(c.isAllowedHost).not.toHaveBeenCalled();
      }
    }
    expect(results).toEqual(["continue", ...Array<string>(ADDRESSES.length - 1).fill("fail")]);
    expect(await decideWindowAddress("https://ok.example/", ctx(["10.0.0.5"]))).toMatchObject({ action: "fail", note: { kind: "inner" } });
  });

  it("G2 주 프레임 Document 의 판정과 같다", async () => {
    for (const url of ADDRESSES) {
      const paused = { requestId: "R", resourceType: "Document", frameId: MAIN, request: { url, method: "GET" } };
      expect(await decidePausedRequest(paused, { ...ctx(), mainFrameId: MAIN })).toEqual(await decideWindowAddress(url, ctx()));
    }
  });
});

function fakeTab(window: BrowserWindowKind = "anonymous") {
  const listeners = new Set<(event: CdpEvent) => void>();
  const newTab = new Set<(request: NewTabRequest) => void>();
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const tab: BrowserTab = {
    projectId: "daily",
    sessionKey: "k",
    window,
    contextId: window === "anonymous" ? "ctx" : undefined,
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
      newTab.add(listener);
      return () => newTab.delete(listener);
    },
  };
  return {
    tab,
    navigations: () => sent.filter((c) => c.method === "Page.navigate").map((c) => c.params["url"]),
    emit: (event: CdpEvent) => listeners.forEach((l) => l(event)),
    open: async (url: string, method = "GET") => {
      newTab.forEach((l) => l({ url, method }));
      await flush();
    },
  };
}

async function attached(window: BrowserWindowKind = "anonymous", resolved = ["93.184.216.34"], allowed: (h: string) => boolean = (h) => h === "ok.example") {
  const fake = fakeTab(window);
  const windows = new BrowserWindows();
  const record = await windows.attach(fake.tab, { isAllowedHost: allowed, resolve: async () => resolved, blockedNavigation: "stay", visit: AGENT_VISIT });
  return { ...fake, windows, record };
}

describe("BrowserWindows — 새 탭의 주소 (T-1492 D2·D3)", () => {
  it("PM-26 W1 승인 밖 주소 — 창을 옮기지 않고 막힌 링크와 같은 쪽지", async () => {
    const { open, navigations, windows, record } = await attached();
    await open("https://evil.example/x");
    expect(navigations()).toEqual([]);
    expect(windows.drainNotes(record)).toEqual([{ kind: "other-site", host: "evil.example" }]);
  });

  it("PM-28 W2 안쪽·스킴 주소 — 옮기지 않고 막힘 쪽지", async () => {
    const { open, navigations, windows, record } = await attached();
    for (const url of ["file:///etc/passwd", "http://127.0.0.1:3992/", "http://192.168.0.1/", "data:text/html,x", "javascript:alert(1)"]) {
      await open(url);
      expect(windows.drainNotes(record)).toEqual([expect.objectContaining({ kind: "inner", url })]);
    }
    expect(navigations()).toEqual([]);
  });

  it("W3 승인 안 GET — 대화의 창을 그 주소로 한 번 옮기고 쪽지는 없다, 이후 이동도 창의 가드가 본다", async () => {
    const { open, navigations, windows, record, emit } = await attached();
    await open("https://ok.example/next");
    expect(navigations()).toEqual(["https://ok.example/next"]);
    expect(windows.drainNotes(record)).toEqual([]);
    emit({ method: "Fetch.requestPaused", params: { requestId: "R", resourceType: "Document", frameId: MAIN, request: { url: "https://evil.example/", method: "GET" } }, sessionId: "S" });
    await flush();
    expect(windows.drainNotes(record)).toEqual([{ kind: "other-site", host: "evil.example" }]);
  });

  it("W4 승인 안 POST — 옮기지 않고 new-tab-form 쪽지", async () => {
    const { open, navigations, windows, record } = await attached();
    await open("https://ok.example/submit", "POST");
    expect(navigations()).toEqual([]);
    expect(windows.drainNotes(record)).toEqual([{ kind: "new-tab-form", host: "ok.example" }]);
  });

  it("PM-26 W5 승인 밖 POST — 막힘 쪽지가 먼저다", async () => {
    const { open, navigations, windows, record } = await attached();
    await open("https://evil.example/submit", "POST");
    expect(navigations()).toEqual([]);
    expect(windows.drainNotes(record)).toEqual([{ kind: "other-site", host: "evil.example" }]);
  });

  it("PM-28 W6 승인 안 호스트가 안쪽으로 풀리면 막는다", async () => {
    const { open, navigations, windows, record } = await attached("anonymous", ["10.0.0.5"]);
    await open("https://ok.example/");
    expect(navigations()).toEqual([]);
    expect(windows.drainNotes(record)).toEqual([expect.objectContaining({ kind: "inner" })]);
  });

  it("PM-26 W7 로그인한 창 — 그 창의 승인 판정(isAllowedHost)을 그대로 쓴다", async () => {
    // The caller's isAllowedHost already applies the window-kind rule (T-1471 D10): an anonymous-only grant is not allowed here.
    const { open, navigations, windows, record } = await attached("logged-in", ["93.184.216.34"], () => false);
    await open("https://ok.example/");
    expect(navigations()).toEqual([]);
    expect(windows.drainNotes(record)).toEqual([{ kind: "other-site", host: "ok.example" }]);
  });
});

const BLOCKED_URL = "https://blocked.example/?token=SECRET-URL";
const GUARD_FAILED = "browser.guard_answer_failed";

/** A window whose `failing` command rejects; its error text must never reach the log. */
async function failingWindow(
  failing: string,
  blockedNavigation: "stay" | "error-page" = "stay",
  error: Error = new CdpError("protocol", failing, "SECRET-ERR-MSG"),
) {
  const fake = fakeTab();
  const logger = makeLogger();
  const tab: BrowserTab = {
    ...fake.tab,
    projectId: "proj-1",
    targetId: "tab-conv",
    send: async (method, params) => {
      if (method === failing) throw error;
      return fake.tab.send(method, params);
    },
  };
  const windows = new BrowserWindows(logger);
  await windows.attach(tab, { isAllowedHost: (h) => h === "ok.example", resolve: async () => ["93.184.216.34"], blockedNavigation, visit: AGENT_VISIT });
  const request = async (url: string) => {
    fake.emit({ method: "Fetch.requestPaused", params: { requestId: "R", resourceType: "Document", frameId: "tab-conv", request: { url, method: "GET" } }, sessionId: "S" });
    await flush();
  };
  return { logger, request, open: fake.open };
}

const calls = (logger: MockLogger, level: "warn" | "debug", event: string) =>
  logger[level].mock.calls.filter((call) => call[0] === event).map((call) => call[1] as unknown);

describe("BrowserWindows — 막은 요청에 답하지 못하면 warn 으로 남는다 (T-1551)", () => {
  it.each([
    ["stay", "Fetch.fulfillRequest"],
    ["error-page", "Fetch.failRequest"],
  ] as const)("차단 답 실패(%s → %s) — 프로젝트·창과 함께 warn 한 번, 주소·오류 문장은 없다", async (answer, method) => {
    const { logger, request } = await failingWindow(method, answer);
    await request(BLOCKED_URL);
    expect(calls(logger, "warn", GUARD_FAILED)).toEqual([{ projectId: "proj-1", targetId: "tab-conv", kind: "protocol" }]);
    expect(calls(logger, "debug", GUARD_FAILED)).toEqual([]);
    const everything = JSON.stringify(
      [logger.debug, logger.info, logger.warn, logger.error, logger.log].map((m) => m.mock.calls),
    );
    for (const secret of ["SECRET-URL", "SECRET-ERR-MSG", "blocked.example"]) expect(everything).not.toContain(secret);
  });

  it("통과 답(Fetch.continueRequest) 실패는 debug 그대로다", async () => {
    const { logger, request } = await failingWindow("Fetch.continueRequest");
    await request("https://ok.example/");
    expect(calls(logger, "debug", GUARD_FAILED)).toEqual([{ kind: "protocol" }]);
    expect(calls(logger, "warn", GUARD_FAILED)).toEqual([]);
  });

  it("CdpError 가 아닌 실패는 삼키지 않고 그대로 던진다", async () => {
    const boom = new Error("boom");
    const proto = BrowserWindows.prototype as unknown as { judge(...args: unknown[]): Promise<void> };
    const original = proto.judge;
    const thrown: unknown[] = [];
    // The window calls it fire-and-forget, so the rejection is observed here.
    const spy = vi.spyOn(proto, "judge").mockImplementation(function (this: unknown, ...args: unknown[]) {
      return original.apply(this as typeof proto, args).catch((error: unknown) => {
        thrown.push(error);
      });
    });
    try {
      const { logger, request } = await failingWindow("Fetch.fulfillRequest", "stay", boom);
      await request(BLOCKED_URL);
      expect(thrown).toEqual([boom]);
      expect(calls(logger, "warn", GUARD_FAILED)).toEqual([]);
      expect(calls(logger, "debug", GUARD_FAILED)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("허용한 새 탭 주소를 열지 못한 것은 debug 그대로다", async () => {
    const { logger, open } = await failingWindow("Page.navigate");
    await open("https://ok.example/next");
    expect(calls(logger, "debug", "browser.new_tab_open_failed")).toEqual([{ kind: "protocol" }]);
    expect(calls(logger, "warn", "browser.new_tab_open_failed")).toEqual([]);
  });
});
