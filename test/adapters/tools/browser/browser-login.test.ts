/**
 * `/browser login`·`/browser clear` 의 브라우저 쪽 — 로그인 창 열기와 로그인 상태 지우기 (spec PM-27·PM-28, T-1471 D6·D7·D8, R-13).
 */
import { describe, expect, it } from "vitest";
import { BrowserLoginService } from "../../../../src/adapters/tools/browser/browser-login.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { BrowserFleet, type BrowserFleetDeps } from "../../../../src/platform/browser/fleet.js";
import { fakeFleetDeps } from "../../../helpers/fake-browser.js";

/** How these windows are described in the visit log (T-1501) — not what these tests check. */
const AGENT_VISIT = { window: "anonymous", run: "conversation" } as const;

function setup(over: { availability?: BrowserFleetDeps["availability"]; resolved?: string[]; removeFails?: boolean } = {}) {
  const fake = fakeFleetDeps({
    spacingMs: 0,
    ...(over.availability ? { availability: over.availability } : {}),
    ...(over.removeFails ? { removeProfile: () => ({ ok: false as const, detail: "EBUSY" }) } : {}),
  });
  const fleet = new BrowserFleet(fake.deps);
  const windows = new BrowserWindows();
  const resolved: string[] = [];
  const service = new BrowserLoginService({
    fleet,
    windows,
    resolveHost: async (host) => {
      resolved.push(host);
      return over.resolved ?? ["93.184.216.34"];
    },
  });
  return { service, fleet, windows, fake, resolved };
}

describe("BrowserLoginService.openLogin", () => {
  it.each([
    ["file:///Users/me/.ssh/id_ed25519"],
    ["http://127.0.0.1:3992/"],
    ["http://192.168.0.1/"],
    ["javascript:alert(1)"],
  ])("R-13 안쪽 주소 %s → address 거부, Chrome 을 띄우지 않는다", async (url) => {
    const { service, fake } = setup();
    expect(await service.openLogin("daily", url)).toEqual({ ok: false, reason: "address" });
    expect(fake.launched).toHaveLength(0);
  });

  it("R-13 공개 이름이 안쪽 주소로 풀리면 거부한다", async () => {
    const { service, fake } = setup({ resolved: ["127.0.0.1"] });
    expect(await service.openLogin("daily", "https://rebind.example.com/")).toEqual({ ok: false, reason: "address" });
    expect(fake.launched).toHaveLength(0);
  });

  it("PM-27 로그인은 사용자 명령으로 연 창에서 하고 사이트 승인을 받지 않는다", async () => {
    const { service, fake, fleet } = setup();
    const result = await service.openLogin("daily", "https://nid.naver.com/");
    expect(result).toEqual({ ok: true, host: "nid.naver.com" });
    const cdp = fake.launched[0]!.cdp;
    const created = cdp.sent.filter((c) => c.method === "Target.createTarget");
    expect(created).toHaveLength(1);
    // 기본 컨텍스트 — browserContextId 가 없고 익명 컨텍스트도 만들지 않는다.
    expect(created[0]!.params["browserContextId"]).toBeUndefined();
    expect(cdp.methods()).not.toContain("Target.createBrowserContext");
    const navigations = cdp.sent.filter((c) => c.method === "Page.navigate");
    expect(navigations).toHaveLength(1);
    expect(navigations[0]!.params["url"]).toContain("nid.naver.com");
    expect(cdp.methods()).toContain("Target.activateTarget");
    expect(fleet.isRunning("daily")).toBe(true);
  });

  it("D7 로그인 창의 가드는 다른 호스트로 가는 이동을 막지 않는다 — 안쪽 주소만 막는다", async () => {
    const { service, fake } = setup();
    await service.openLogin("daily", "https://nid.naver.com/");
    const cdp = fake.launched[0]!.cdp;
    const sessionId = cdp.sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
    const paused = (requestId: string, url: string) => ({ requestId, resourceType: "Document", frameId: sessionId.replace("session-", ""), request: { url, method: "GET" } });
    cdp.emit({ method: "Fetch.requestPaused", params: paused("R1", "https://accounts.example.org/login"), sessionId });
    cdp.emit({ method: "Fetch.requestPaused", params: paused("R2", "http://127.0.0.1:3992/"), sessionId });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(cdp.sent.filter((c) => c.method === "Fetch.continueRequest").map((c) => c.params["requestId"])).toEqual(["R1"]);
    expect(cdp.sent.filter((c) => c.method === "Fetch.failRequest").map((c) => c.params["requestId"])).toEqual(["R2"]);
    // T-1488 D2: the login window keeps Chrome's blocked page — no 204.
    expect(cdp.sent.filter((c) => c.method === "Fetch.fulfillRequest")).toEqual([]);
  });

  it("L1 로그인 창의 대화상자는 다른 창이 일하는 동안에도 닫지 않는다 (T-1990)", async () => {
    const { service, fleet, windows, fake } = setup();
    await service.openLogin("daily", "https://nid.naver.com/");
    const cdp = fake.launched[0]!.cdp;
    const sessionId = cdp.sent.find((c) => c.method === "Page.enable")!.sessionId!;
    await fleet.run("daily", "s1", async (tab) => {
      const window = await windows.attach(tab, { resolve: async () => [], isAllowedHost: () => true, blockedNavigation: "stay", visit: AGENT_VISIT });
      await window.dialogs.during(async () => {
        for (const type of ["alert", "confirm", "prompt", "beforeunload"]) {
          cdp.emit({ method: "Page.javascriptDialogOpening", params: { url: "https://nid.naver.com/", message: "나갈까요?", type }, sessionId });
          await new Promise((resolve) => setImmediate(resolve));
        }
      });
    });
    expect(cdp.methods()).not.toContain("Page.handleJavaScriptDialog");
  });

  it("페이지가 열리지 못하면(errorText) failed", async () => {
    // The handler is planted when Chrome launches.
    const failing = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
      cdp.handlers.set("Page.navigate", async () => ({ errorText: "net::ERR_NAME_NOT_RESOLVED" }));
    });
    const service = new BrowserLoginService({ fleet: new BrowserFleet(failing.deps), windows: new BrowserWindows(), resolveHost: async () => ["93.184.216.34"] });
    expect(await service.openLogin("daily", "https://nid.naver.com/")).toEqual({ ok: false, reason: "failed", detail: "net::ERR_NAME_NOT_RESOLVED" });
  });

  it("Chrome 을 쓸 수 없으면 unavailable, 띄우지 않는다", async () => {
    const { service, fake } = setup({ availability: { ok: false, reason: "no-chrome" } });
    expect(await service.openLogin("daily", "https://nid.naver.com/")).toEqual({ ok: false, reason: "unavailable", detail: "no-chrome" });
    expect(fake.launched).toHaveLength(0);
  });
});

describe("BrowserLoginService.clearLogin", () => {
  it("PM-27 지우기는 fleet 에 맡기고 그 프로젝트의 창 기록을 잊는다", async () => {
    const { service, fleet, windows, fake } = setup();
    let seen: Awaited<ReturnType<typeof windows.attach>> | undefined;
    let theTab: Parameters<typeof windows.get>[0] | undefined;
    await fleet.run("daily", "s1", async (tab) => {
      theTab = tab;
      seen = await windows.attach(tab, { resolve: async () => [], isAllowedHost: () => true, blockedNavigation: "error-page", visit: AGENT_VISIT });
    });
    expect(windows.get(theTab!)).toBe(seen);
    expect(await service.clearLogin("daily")).toEqual({ ok: true });
    expect(windows.get(theTab!)).toBeUndefined();
    expect(fleet.isRunning("daily")).toBe(false);
    expect(fake.removedProfiles).toEqual(["/state/daily/browser/profile"]);
  });

  it("지우지 못하면 오류 결과를 그대로 돌려준다", async () => {
    const { service } = setup({ removeFails: true });
    expect(await service.clearLogin("daily")).toEqual({ ok: false, detail: "EBUSY" });
  });
});
