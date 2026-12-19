/**
 * 대화의 창이 연 새 탭 — 시작 전에 붙잡아 아무것도 불러오지 않고 닫는다 (T-1492 design §5 F1~F15, spec PM-26·PM-28).
 *
 * 실제 Chrome 의 이벤트 모양(브라우저 단위 auto-attach 가 새 탭을 멈춘 채 openerId 와 함께 알린다)은 design §2 실측을 옮긴 것이다.
 */
import { describe, expect, it, vi } from "vitest";
import { BrowserFleet, NEW_TAB_WAIT_MS, type BrowserTab, type NewTabRequest } from "../../../src/platform/browser/fleet.js";
import { CdpError } from "../../../src/platform/browser/cdp.js";
import { fakeFleetDeps, flush, type FakeCdp } from "../../helpers/fake-browser.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";

type Info = { targetId: string; type?: string; openerId?: string; browserContextId?: string };

function attach(cdp: FakeCdp, sessionId: string, info: Info, waitingForDebugger = true): void {
  cdp.emit({
    method: "Target.attachedToTarget",
    params: { sessionId, waitingForDebugger, targetInfo: { type: "page", url: "", ...info } },
  });
}

function paused(cdp: FakeCdp, sessionId: string, requestId: string, url: string, resourceType = "Document", frameId?: string, method = "GET"): void {
  cdp.emit({
    method: "Fetch.requestPaused",
    params: { requestId, resourceType, request: { url, method }, ...(frameId !== undefined ? { frameId } : {}) },
    sessionId,
  });
}

const onSession = (cdp: FakeCdp, sessionId: string) => cdp.sent.filter((c) => c.sessionId === sessionId);
const closes = (cdp: FakeCdp, targetId: string) =>
  cdp.sent.filter((c) => c.method === "Target.closeTarget" && c.params["targetId"] === targetId);

async function conversation(window: "anonymous" | "logged-in" = "anonymous") {
  const fake = fakeFleetDeps({ spacingMs: 0 });
  const fleet = new BrowserFleet(fake.deps);
  const opened = await fleet.run("daily", "s1", async (tab) => tab, window === "anonymous" ? {} : { window });
  if (!opened.ok) throw new Error("no window");
  const tab: BrowserTab = opened.value;
  const cdp = fake.launched[0]!.cdp;
  const heard: NewTabRequest[] = [];
  const stop = tab.onNewTab((r) => heard.push(r));
  return { ...fake, fleet, tab, cdp, heard, stop };
}

describe("새 탭 붙잡기 — 설정 (T-1492 D1)", () => {
  it("F1 Chrome 연결에 auto-attach(시작 전 멈춤·page 필터)를 한 번, 첫 createTarget 보다 먼저 건다", async () => {
    const { fleet, cdp } = await conversation();
    await fleet.run("daily", "s2", async () => 1);
    const autoAttach = cdp.sent.filter((c) => c.method === "Target.setAutoAttach");
    expect(autoAttach).toHaveLength(1);
    expect(autoAttach[0]!.sessionId).toBeUndefined();
    expect(autoAttach[0]!.params).toMatchObject({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    expect(autoAttach[0]!.params["filter"]).toEqual(expect.arrayContaining([expect.objectContaining({ type: "page" })]));
    const methods = cdp.methods();
    expect(methods.indexOf("Target.setAutoAttach")).toBeLessThan(methods.indexOf("Target.createTarget"));
  });
});

const detaches = (cdp: FakeCdp) => cdp.sent.filter((c) => c.method === "Target.detachFromTarget");

describe("대화의 창의 새 탭이 아닌 페이지는 곧바로 돈다 — 자동 세션은 떼지 않는다 (T-1492 D1·D4)", () => {
  it("F2 도구가 만든 창 자신의 자동 세션 — 재개만, 떼지도 닫지도 가드를 걸지도 않고, 도구 명령은 자기 세션으로 간다", async () => {
    const { cdp, tab, fleet } = await conversation();
    attach(cdp, "A1", { targetId: tab.targetId, browserContextId: tab.contextId! });
    await flush();
    expect(onSession(cdp, "A1").map((c) => c.method)).toEqual(["Runtime.runIfWaitingForDebugger"]);
    expect(detaches(cdp)).toEqual([]);
    expect(closes(cdp, tab.targetId)).toEqual([]);
    await fleet.run("daily", "s1", async (t) => t.send("Page.navigate", { url: "https://a.com/" }));
    const navigate = cdp.sent.filter((c) => c.method === "Page.navigate");
    expect(navigate.map((c) => c.sessionId)).toEqual([tab.sessionId]);
    expect(tab.sessionId).not.toBe("A1");
  });

  it("F2 createTarget 의 답보다 먼저 온 자동 세션도 놓아준다 — 새 탭으로 붙잡지 않는다", async () => {
    const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
      cdp.handlers.set("Target.createTarget", async () => {
        attach(cdp, "EARLY", { targetId: "T-new", browserContextId: "ctx-early" });
        return { targetId: "T-new" };
      });
      cdp.handlers.set("Target.createBrowserContext", async () => ({ browserContextId: "ctx-early" }));
    });
    const fleet = new BrowserFleet(fake.deps);
    const result = await fleet.run("daily", "s1", async (tab) => tab.send("Page.navigate", { url: "https://a.com/" }));
    expect(result.ok).toBe(true);
    const cdp = fake.launched[0]!.cdp;
    expect(onSession(cdp, "EARLY").map((c) => c.method)).toEqual(["Runtime.runIfWaitingForDebugger"]);
    expect(closes(cdp, "T-new")).toEqual([]);
    expect(detaches(cdp)).toEqual([]);
  });

  it("F3 로그인 창(/browser login)의 자동 세션 — 재개만", async () => {
    const fake = fakeFleetDeps({ spacingMs: 0 });
    const fleet = new BrowserFleet(fake.deps);
    const login = await fleet.openLoginWindow("daily", async (tab) => tab);
    if (!login.ok) throw new Error("no login window");
    const cdp = fake.launched[0]!.cdp;
    attach(cdp, "L1", { targetId: login.value.targetId });
    await flush();
    expect(onSession(cdp, "L1").map((c) => c.method)).toEqual(["Runtime.runIfWaitingForDebugger"]);
    expect(closes(cdp, login.value.targetId)).toEqual([]);
    expect(detaches(cdp)).toEqual([]);
  });

  it("F4 사용자가 연 탭·로그인 창이 연 새 탭 — 재개만, 닫지 않고 듣는 쪽에 알리지 않는다", async () => {
    const { cdp, fleet, heard } = await conversation("logged-in");
    const login = await fleet.openLoginWindow("daily", async (tab) => tab);
    if (!login.ok) throw new Error("no login window");
    attach(cdp, "U1", { targetId: "user-tab" });
    attach(cdp, "U2", { targetId: "login-child", openerId: login.value.targetId });
    await flush();
    for (const [session, target] of [["U1", "user-tab"], ["U2", "login-child"]] as const) {
      expect(onSession(cdp, session).map((c) => c.method)).toEqual(["Runtime.runIfWaitingForDebugger"]);
      expect(closes(cdp, target)).toEqual([]);
    }
    expect(heard).toEqual([]);
    expect(detaches(cdp)).toEqual([]);
  });

  it("이미 돌고 있던 페이지(waitingForDebugger false)에는 아무것도 보내지 않는다", async () => {
    const { cdp } = await conversation();
    attach(cdp, "X1", { targetId: "old" }, false);
    await flush();
    expect(onSession(cdp, "X1")).toEqual([]);
    expect(detaches(cdp)).toEqual([]);
  });

  it("F16 남겨 둔 자동 세션의 이벤트는 도구 탭 리스너에도 새 탭 처리에도 닿지 않는다", async () => {
    const { cdp, tab, heard } = await conversation();
    const seen: string[] = [];
    tab.on((e) => seen.push(e.method));
    attach(cdp, "A1", { targetId: tab.targetId, browserContextId: tab.contextId! });
    await flush();
    cdp.emit({ method: "Fetch.requestPaused", params: { requestId: "RX", resourceType: "Document", request: { url: "https://evil.example/", method: "GET" } }, sessionId: "A1" });
    cdp.emit({ method: "Page.frameNavigated", params: { frame: { id: tab.targetId, url: "https://x/" } }, sessionId: "A1" });
    await flush();
    expect(seen).toEqual([]);
    expect(onSession(cdp, "A1").map((c) => c.method)).toEqual(["Runtime.runIfWaitingForDebugger"]);
    expect(cdp.sent.filter((c) => c.method === "Target.closeTarget")).toEqual([]);
    expect(heard).toEqual([]);
  });

  it("F17 로그인 창이 닫혀 세션 둘이 떨어져도 10분 닫기는 한 번 — 자동 세션만 먼저 떨어지면 닫힌 것으로 치지 않는다", async () => {
    const fake = fakeFleetDeps({ spacingMs: 0 });
    const fleet = new BrowserFleet(fake.deps);
    const login = await fleet.openLoginWindow("daily", async (tab) => tab);
    if (!login.ok) throw new Error("no login window");
    const cdp = fake.launched[0]!.cdp;
    attach(cdp, "L1", { targetId: login.value.targetId });
    await flush();
    cdp.emit({ method: "Target.detachedFromTarget", params: { sessionId: "L1" } });
    await fake.clock.advance(11 * 60_000);
    expect(cdp.methods().filter((m) => m === "Browser.close")).toEqual([]);
    cdp.emit({ method: "Target.detachedFromTarget", params: { sessionId: login.value.sessionId } });
    await fake.clock.advance(10 * 60_000);
    expect(cdp.methods().filter((m) => m === "Browser.close")).toHaveLength(1);
  });

  it("F18 대화의 창을 닫아 세션 둘이 떨어진 뒤 — 컨텍스트 폐기 1회, 다음 동작은 새 창 하나", async () => {
    const { cdp, tab, fleet, launched } = await conversation();
    attach(cdp, "A1", { targetId: tab.targetId, browserContextId: tab.contextId! });
    await flush();
    expect(await fleet.closeSession("daily", "s1")).toBe(true);
    cdp.emit({ method: "Target.detachedFromTarget", params: { sessionId: "A1" } });
    cdp.emit({ method: "Target.detachedFromTarget", params: { sessionId: tab.sessionId } });
    await flush();
    expect(cdp.sent.filter((c) => c.method === "Target.disposeBrowserContext")).toHaveLength(1);
    const before = cdp.methods().filter((m) => m === "Target.createTarget").length;
    const next = await fleet.run("daily", "s1", async (_t, info) => info.fresh);
    expect(next).toEqual({ ok: true, value: true });
    expect(cdp.methods().filter((m) => m === "Target.createTarget")).toHaveLength(before + 1);
    expect(launched).toHaveLength(1);
  });
});

describe("대화의 창의 새 탭 — 불러오지 않고 닫는다 (T-1492 D1, PM-26·PM-28)", () => {
  it("F5 가드(Fetch.enable)를 재개보다 먼저 건다", async () => {
    const { cdp, tab } = await conversation();
    attach(cdp, "S", { targetId: "P", openerId: tab.targetId });
    await flush();
    expect(onSession(cdp, "S").map((c) => c.method)).toEqual(["Fetch.enable", "Runtime.runIfWaitingForDebugger"]);
    expect(cdp.sent.filter((c) => c.method === "Target.detachFromTarget")).toEqual([]);
  });

  it("PM-26 F6 첫 주 문서 요청은 실패시키고 탭을 닫으며 그 주소를 창에 넘긴다 — 요청은 나가지 않는다", async () => {
    const { cdp, tab, heard } = await conversation();
    attach(cdp, "S", { targetId: "P", openerId: tab.targetId });
    await flush();
    paused(cdp, "S", "R1", "https://evil.example/", "Document", "P");
    await flush();
    expect(onSession(cdp, "S").filter((c) => c.method === "Fetch.failRequest").map((c) => c.params)).toEqual([
      { requestId: "R1", errorReason: "BlockedByClient" },
    ]);
    expect(onSession(cdp, "S").filter((c) => c.method === "Fetch.continueRequest" || c.method === "Fetch.fulfillRequest")).toEqual([]);
    expect(closes(cdp, "P")).toHaveLength(1);
    expect(heard).toEqual([{ url: "https://evil.example/", method: "GET" }]);
  });

  it("PM-26 F7 opener 없이 익명 창의 컨텍스트 안에 생긴 페이지(rel=noopener)도 같은 처리", async () => {
    const { cdp, tab, heard } = await conversation();
    attach(cdp, "S", { targetId: "P", browserContextId: tab.contextId! });
    await flush();
    expect(onSession(cdp, "S").map((c) => c.method)).toEqual(["Fetch.enable", "Runtime.runIfWaitingForDebugger"]);
    paused(cdp, "S", "R1", "https://evil.example/");
    await flush();
    expect(closes(cdp, "P")).toHaveLength(1);
    expect(heard).toEqual([{ url: "https://evil.example/", method: "GET" }]);
  });

  it("PM-26 F7 로그인한 창(대화의 창)이 연 새 탭도 같은 처리", async () => {
    const { cdp, tab, heard } = await conversation("logged-in");
    attach(cdp, "S", { targetId: "P", openerId: tab.targetId });
    await flush();
    paused(cdp, "S", "R1", "https://evil.example/", "Document", "P");
    await flush();
    expect(onSession(cdp, "S")[0]!.method).toBe("Fetch.enable");
    expect(closes(cdp, "P")).toHaveLength(1);
    expect(heard).toEqual([{ url: "https://evil.example/", method: "GET" }]);
  });

  it("F8 주 문서 전의 하위 요청·다른 프레임 문서는 실패시키기만 하고, 주 문서에서 넘기고 닫는다", async () => {
    const { cdp, tab, heard } = await conversation();
    attach(cdp, "S", { targetId: "P", openerId: tab.targetId });
    await flush();
    paused(cdp, "S", "Ra", "https://x.example/a.js", "Script", "P");
    paused(cdp, "S", "Rb", "https://x.example/i.png", "Image", "P");
    paused(cdp, "S", "Rc", "https://x.example/f", "Document", "CHILD");
    await flush();
    expect(heard).toEqual([]);
    expect(closes(cdp, "P")).toEqual([]);
    paused(cdp, "S", "Rd", "https://ok.example/", "Document", "P");
    await flush();
    expect(onSession(cdp, "S").filter((c) => c.method === "Fetch.failRequest").map((c) => c.params["requestId"])).toEqual(["Ra", "Rb", "Rc", "Rd"]);
    expect(heard).toEqual([{ url: "https://ok.example/", method: "GET" }]);
    expect(closes(cdp, "P")).toHaveLength(1);
  });

  it("F9 POST 문서 요청도 실패·닫기 — 방식을 그대로 넘긴다", async () => {
    const { cdp, tab, heard } = await conversation();
    attach(cdp, "S", { targetId: "P", openerId: tab.targetId });
    await flush();
    paused(cdp, "S", "R1", "https://ok.example/post", "Document", "P", "POST");
    await flush();
    expect(heard).toEqual([{ url: "https://ok.example/post", method: "POST" }]);
    expect(closes(cdp, "P")).toHaveLength(1);
  });

  it("F10 아무것도 묻지 않는 새 탭은 정해진 시간 뒤 닫는다", async () => {
    const { cdp, tab, clock, heard } = await conversation();
    attach(cdp, "S", { targetId: "P", openerId: tab.targetId });
    await flush();
    await clock.advance(NEW_TAB_WAIT_MS - 1);
    expect(closes(cdp, "P")).toEqual([]);
    await clock.advance(1);
    expect(closes(cdp, "P")).toHaveLength(1);
    expect(heard).toEqual([]);
    expect(NEW_TAB_WAIT_MS).toBe(3_000);
  });

  it("F11 요청으로 닫힌 탭을 시간이 다시 닫지 않는다", async () => {
    const { cdp, tab, clock } = await conversation();
    attach(cdp, "S", { targetId: "P", openerId: tab.targetId });
    await flush();
    await clock.advance(1_000);
    paused(cdp, "S", "R1", "https://ok.example/", "Document", "P");
    await clock.advance(10_000);
    expect(closes(cdp, "P")).toHaveLength(1);
  });

  it("F12 스스로 닫힌 새 탭은 닫지 않고, 대화의 창은 그대로다", async () => {
    const { cdp, tab, clock, fleet } = await conversation();
    attach(cdp, "S", { targetId: "P", openerId: tab.targetId });
    await flush();
    cdp.emit({ method: "Target.detachedFromTarget", params: { sessionId: "S", targetId: "P" } });
    await clock.advance(10_000);
    expect(closes(cdp, "P")).toEqual([]);
    const again = await fleet.run("daily", "s1", async (t, info) => ({ same: t.targetId === tab.targetId, fresh: info.fresh }));
    expect(again).toEqual({ ok: true, value: { same: true, fresh: false } });
  });

  it("F13 동시에 붙은 새 탭 둘은 각자 처리된다", async () => {
    const { cdp, tab, heard } = await conversation();
    attach(cdp, "S1", { targetId: "P1", openerId: tab.targetId });
    attach(cdp, "S2", { targetId: "P2", openerId: tab.targetId });
    await flush();
    paused(cdp, "S2", "R2", "https://two.example/", "Document", "P2");
    paused(cdp, "S1", "R1", "https://one.example/", "Document", "P1");
    await flush();
    expect(heard).toEqual([
      { url: "https://two.example/", method: "GET" },
      { url: "https://one.example/", method: "GET" },
    ]);
    expect(closes(cdp, "P1")).toHaveLength(1);
    expect(closes(cdp, "P2")).toHaveLength(1);
    expect(onSession(cdp, "S1").filter((c) => c.method === "Fetch.failRequest").map((c) => c.params["requestId"])).toEqual(["R1"]);
  });

  it("F14 새 탭에 가드를 못 걸면 재개하지 않고 닫는다", async () => {
    const { cdp, tab } = await conversation();
    cdp.handlers.set("Fetch.enable", async () => {
      throw new CdpError("protocol", "Fetch.enable", "no");
    });
    attach(cdp, "S", { targetId: "P", openerId: tab.targetId });
    await flush();
    expect(onSession(cdp, "S").map((c) => c.method)).toEqual(["Fetch.enable"]);
    expect(closes(cdp, "P")).toHaveLength(1);
  });

  it("F15 창을 닫은 뒤 그 창이 연 새 탭·듣기를 그만둔 뒤의 새 탭도 닫히고, 알림은 없다", async () => {
    const { cdp, tab, fleet, heard, stop, clock } = await conversation("logged-in");
    stop();
    attach(cdp, "S1", { targetId: "P1", openerId: tab.targetId });
    await flush();
    paused(cdp, "S1", "R1", "https://ok.example/", "Document", "P1");
    await flush();
    expect(closes(cdp, "P1")).toHaveLength(1);
    await fleet.closeSession("daily", "s1");
    attach(cdp, "S2", { targetId: "P2", openerId: tab.targetId });
    await flush();
    await clock.advance(NEW_TAB_WAIT_MS);
    expect(closes(cdp, "P2")).toHaveLength(1);
    expect(heard).toEqual([]);
  });

  it("새 탭이 연 탭도 붙잡는다", async () => {
    const { cdp, tab, clock } = await conversation("logged-in");
    attach(cdp, "S1", { targetId: "P1", openerId: tab.targetId });
    await flush();
    attach(cdp, "S2", { targetId: "P2", openerId: "P1" });
    await flush();
    expect(onSession(cdp, "S2")[0]!.method).toBe("Fetch.enable");
    await clock.advance(NEW_TAB_WAIT_MS);
    expect(closes(cdp, "P2")).toHaveLength(1);
  });
});

const BLOCKED_URL = "https://blocked.example/?token=SECRET-URL";

/** Makes one CDP command fail with an error text that must never reach the log. */
function failCommand(cdp: FakeCdp, method: string, error: Error = new CdpError("protocol", method, "SECRET-ERR-MSG")): void {
  cdp.handlers.set(method, async () => {
    throw error;
  });
}

async function logged(projectId = "proj-1") {
  const logger = makeLogger();
  const fake = fakeFleetDeps({ spacingMs: 0, logger });
  const fleet = new BrowserFleet(fake.deps);
  const open = async (id: string) => {
    const opened = await fleet.run(id, "s1", async (tab) => tab);
    if (!opened.ok) throw new Error("no window");
    const cdp = fake.launched[fake.launched.length - 1]!.cdp;
    const heard: NewTabRequest[] = [];
    opened.value.onNewTab((r) => heard.push(r));
    return { tab: opened.value, cdp, heard };
  };
  return { logger, open, ...(await open(projectId)) };
}

const calls = (logger: MockLogger, level: "warn" | "debug", event: string) =>
  logger[level].mock.calls.filter((call) => call[0] === event).map((call) => call[1] as unknown);

function expectWarnedOnce(logger: MockLogger, event: string, projectId = "proj-1"): void {
  expect(calls(logger, "warn", event)).toEqual([{ projectId, targetId: "tab-new", kind: "protocol" }]);
  expect(calls(logger, "debug", event)).toEqual([]);
  const everything = JSON.stringify(
    [logger.debug, logger.info, logger.warn, logger.error, logger.log].map((method) => method.mock.calls),
  );
  for (const secret of ["SECRET-URL", "SECRET-ERR-MSG", "blocked.example"]) expect(everything).not.toContain(secret);
}

describe("붙잡은 새 탭의 실패는 어느 탭인지와 함께 warn 으로 남는다 (T-1551)", () => {
  it("가드(Fetch.enable) 실패 — warn 한 번, 탭은 닫는다", async () => {
    const { logger, cdp, tab } = await logged();
    failCommand(cdp, "Fetch.enable");
    attach(cdp, "S", { targetId: "tab-new", openerId: tab.targetId });
    await flush();
    expectWarnedOnce(logger, "browser.new_tab_guard_failed");
    expect(closes(cdp, "tab-new")).toHaveLength(1);
  });

  it("재개 실패 — warn 한 번, 탭은 닫고 주소는 창에 넘기지 않는다", async () => {
    const { logger, cdp, tab, heard } = await logged();
    failCommand(cdp, "Runtime.runIfWaitingForDebugger");
    attach(cdp, "S", { targetId: "tab-new", openerId: tab.targetId });
    await flush();
    expectWarnedOnce(logger, "browser.new_tab_resume_failed");
    expect(closes(cdp, "tab-new")).toHaveLength(1);
    expect(heard).toEqual([]);
  });

  it("요청 거절(Fetch.failRequest) 실패 — warn 한 번, 닫기와 전달은 그대로 이어진다", async () => {
    const { logger, cdp, tab, heard } = await logged();
    failCommand(cdp, "Fetch.failRequest");
    attach(cdp, "S", { targetId: "tab-new", openerId: tab.targetId });
    await flush();
    paused(cdp, "S", "R1", BLOCKED_URL, "Document", "tab-new");
    await flush();
    expectWarnedOnce(logger, "browser.new_tab_answer_failed");
    expect(closes(cdp, "tab-new")).toHaveLength(1);
    expect(heard).toEqual([{ url: BLOCKED_URL, method: "GET" }]);
  });

  it("닫기(Target.closeTarget) 실패 — warn 한 번, 다시 닫으려 하지 않는다", async () => {
    const { logger, cdp, tab } = await logged();
    failCommand(cdp, "Target.closeTarget");
    attach(cdp, "S", { targetId: "tab-new", openerId: tab.targetId });
    await flush();
    paused(cdp, "S", "R1", BLOCKED_URL, "Document", "tab-new");
    await flush();
    paused(cdp, "S", "R2", BLOCKED_URL, "Document", "tab-new");
    await flush();
    expectWarnedOnce(logger, "browser.new_tab_close_failed");
    expect(closes(cdp, "tab-new")).toHaveLength(1);
  });

  it("새 탭이 아닌 페이지의 재개 실패는 debug 그대로다", async () => {
    const { logger, cdp } = await logged();
    failCommand(cdp, "Runtime.runIfWaitingForDebugger");
    attach(cdp, "U", { targetId: "user-tab" });
    await flush();
    expect(calls(logger, "debug", "browser.page_release_failed")).toEqual([{ kind: "protocol" }]);
    expect(calls(logger, "warn", "browser.page_release_failed")).toEqual([]);
  });

  it("CdpError 가 아닌 실패는 삼키지 않고 그대로 던진다", async () => {
    const boom = new Error("boom");
    const proto = BrowserFleet.prototype as unknown as { onPageAttached(...args: unknown[]): Promise<void> };
    const original = proto.onPageAttached;
    const thrown: unknown[] = [];
    // The fleet calls it fire-and-forget, so the rejection is observed here.
    const spy = vi.spyOn(proto, "onPageAttached").mockImplementation(function (this: unknown, ...args: unknown[]) {
      return original.apply(this as typeof proto, args).catch((error: unknown) => {
        thrown.push(error);
      });
    });
    try {
      const { logger, cdp, tab } = await logged();
      failCommand(cdp, "Fetch.enable", boom);
      attach(cdp, "S", { targetId: "tab-new", openerId: tab.targetId });
      await flush();
      expect(thrown).toEqual([boom]);
      expect(calls(logger, "warn", "browser.new_tab_guard_failed")).toEqual([]);
      expect(calls(logger, "debug", "browser.new_tab_guard_failed")).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("실패 줄의 프로젝트는 그 Chrome 의 것이다", async () => {
    const { logger, open } = await logged("proj-1");
    const second = await open("proj-2");
    failCommand(second.cdp, "Fetch.enable");
    attach(second.cdp, "S", { targetId: "tab-new", openerId: second.tab.targetId });
    await flush();
    expectWarnedOnce(logger, "browser.new_tab_guard_failed", "proj-2");
  });
});
