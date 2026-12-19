/**
 * 창 주소 판정의 접속 기록 (T-1501 §5 W-01~W-09). 가짜 CDP 탭 — 기록 포트가 받은 줄과 Chrome 에 나간 답을 본다.
 */
import { describe, expect, it } from "vitest";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import type { BrowserVisitLogPort, VisitEntry, VisitSource } from "../../../../src/contracts/browser/visit-log.js";
import type { BrowserWindowKind } from "../../../../src/contracts/security/browser-grants.js";
import type { CdpEvent } from "../../../../src/platform/browser/cdp.js";
import type { BrowserTab, NewTabRequest } from "../../../../src/platform/browser/fleet.js";
import { flush } from "../../../helpers/fake-browser.js";

const MAIN = "TARGET";
const AGENT: VisitSource = { window: "anonymous", run: "conversation" };

function fakeTab(window: BrowserWindowKind, sessionKey: string) {
  const listeners = new Set<(event: CdpEvent) => void>();
  const newTab = new Set<(request: NewTabRequest) => void>();
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const tab: BrowserTab = {
    projectId: "alpha",
    sessionKey,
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
  let n = 0;
  return {
    tab,
    answers: () => sent.filter((c) => c.method.startsWith("Fetch.") && c.method !== "Fetch.enable").map((c) => [c.method, c.params["responseCode"] ?? c.params["errorReason"]]),
    pause: async (url: string, resourceType = "Document", frameId: string = MAIN) => {
      listeners.forEach((l) =>
        l({ method: "Fetch.requestPaused", params: { requestId: `R${++n}`, resourceType, frameId, request: { url, method: "GET" } } } as CdpEvent),
      );
      await flush();
    },
    open: async (url: string, method = "GET") => {
      newTab.forEach((l) => l({ url, method }));
      await flush();
    },
  };
}

function recorder(fail = false) {
  const lines: Array<{ projectId: string; entry: VisitEntry }> = [];
  const port: BrowserVisitLogPort = {
    record: (projectId, entry) => {
      if (fail) throw new Error("disk full");
      lines.push({ projectId, entry });
    },
  };
  return { port, lines };
}

async function attached(options: { window?: BrowserWindowKind; visit?: VisitSource; sessionKey?: string; fail?: boolean } = {}) {
  const fake = fakeTab(options.window ?? "anonymous", options.sessionKey ?? "project:alpha:cli:main");
  const rec = recorder(options.fail);
  const windows = new BrowserWindows(undefined, rec.port);
  await windows.attach(fake.tab, {
    isAllowedHost: (h) => h === "ok.com",
    resolve: async () => ["93.184.216.34"],
    blockedNavigation: "stay",
    visit: options.visit ?? AGENT,
  });
  return { ...fake, lines: rec.lines };
}

describe("BrowserWindows — 접속 기록 (T-1501 D3)", () => {
  it("W-01 허용된 주 프레임 이동은 opened 한 줄 — 질의 없이 호스트+경로, 창의 대화 키", async () => {
    const { pause, lines } = await attached();
    await pause("https://ok.com/p?q=1");
    expect(lines).toEqual([
      {
        projectId: "alpha",
        entry: { sessionKey: "project:alpha:cli:main", window: "anonymous", run: "conversation", address: "ok.com/p", outcome: "opened" },
      },
    ]);
  });

  it("W-02 승인 없는 사이트로 링크 이동은 blocked·other-site", async () => {
    const { pause, lines } = await attached();
    await pause("https://evil.com/x?t=secret");
    expect(lines.map((l) => l.entry)).toEqual([expect.objectContaining({ outcome: "blocked", reason: "other-site", address: "evil.com/x" })]);
  });

  it("W-03 주 프레임 Document 가 아닌 요청은 허용·막힘과 무관하게 적지 않는다", async () => {
    const { pause, lines } = await attached();
    await pause("https://ok.com/a.png", "Image");
    await pause("https://evil.com/s.js", "Script");
    await pause("http://127.0.0.1/data", "XHR");
    await pause("https://evil.com/frame", "Document", "CHILD");
    expect(lines).toEqual([]);
  });

  it("W-04 안쪽 주소로 리디렉트는 blocked·inner + addressReason", async () => {
    const { pause, lines } = await attached();
    await pause("http://127.0.0.1/");
    expect(lines.map((l) => l.entry)).toEqual([expect.objectContaining({ outcome: "blocked", reason: "inner", addressReason: "loopback" })]);
  });

  it("W-05 허용된 새 탭은 같은 창 이동으로 판정될 때 정확히 한 줄", async () => {
    const { open, pause, lines } = await attached();
    await open("https://ok.com/next");
    expect(lines).toEqual([]);
    // The fleet's Page.navigate reaches the guard as the window's own Document request.
    await pause("https://ok.com/next");
    expect(lines.map((l) => l.entry)).toEqual([expect.objectContaining({ outcome: "opened", address: "ok.com/next" })]);
  });

  it("W-06 막힌 새 탭(폼 / 다른 사이트)은 각각 정확히 한 줄", async () => {
    const { open, lines } = await attached();
    await open("https://ok.com/submit", "POST");
    await open("https://evil.com/");
    expect(lines.map((l) => [l.entry.outcome, l.entry.reason])).toEqual([
      ["blocked", "new-tab-form"],
      ["blocked", "other-site"],
    ]);
  });

  it("W-07 기록 포트가 throw 해도 Chrome 에 나간 답은 같다", async () => {
    const ok = await attached();
    await ok.pause("https://ok.com/p");
    await ok.pause("https://evil.com/");
    const broken = await attached({ fail: true });
    await broken.pause("https://ok.com/p");
    await broken.pause("https://evil.com/");
    expect(broken.answers()).toEqual(ok.answers());
    expect(ok.answers()).toEqual([
      ["Fetch.continueRequest", undefined],
      ["Fetch.fulfillRequest", 204],
    ]);
  });

  it("W-08 로그인 창은 window login · run user · 빈 대화 키", async () => {
    const { pause, lines } = await attached({ window: "logged-in", visit: { window: "login", run: "user" }, sessionKey: "" });
    await pause("https://ok.com/");
    expect(lines.map((l) => l.entry)).toEqual([expect.objectContaining({ window: "login", run: "user", sessionKey: "" })]);
  });

  it("W-09 로그인한 대화 창은 logged-in", async () => {
    const { pause, lines } = await attached({ window: "logged-in", visit: { window: "logged-in", run: "conversation" } });
    await pause("https://ok.com/");
    expect(lines[0]?.entry.window).toBe("logged-in");
  });
});
