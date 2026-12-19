/**
 * BrowserFleet 의 안쪽 네트워크 차단 (T-1480, 명세 PM-28): 컨텍스트마다 Chrome 의 Local Network Access 권한 셋을
 * denied 로 둔다 — 페이지가 스스로 여는 WebSocket·이름이 안쪽으로 풀리는 하위 요청은 Fetch 가드가 못 본다.
 * 케이스 번호 L1~L11 은 T-1480 설계의 합격선 번호다.
 */
import { describe, expect, it } from "vitest";
import { BrowserFleet } from "../../../src/platform/browser/fleet.js";
import { CdpError } from "../../../src/platform/browser/cdp.js";
import { fakeFleetDeps, type FakeCdp, type SentCommand } from "../../helpers/fake-browser.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";

const NAMES = ["local-network-access", "local-network", "loopback-network"];
const EVENT = "browser.local_network_deny_unavailable";

const permissions = (cdp: FakeCdp): SentCommand[] => cdp.sent.filter((c) => c.method === "Browser.setPermission");
const defaultContext = (cdp: FakeCdp): SentCommand[] => permissions(cdp).filter((c) => c.params["browserContextId"] === undefined);
const nameOf = (c: SentCommand): unknown => (c.params["permission"] as { name?: unknown } | undefined)?.name;
const warned = (logger: MockLogger): unknown[][] => logger.warn.mock.calls.filter((call) => call[0] === EVENT);

/** Refuses `Browser.setPermission` as Chrome does for a name it does not know, where `refuse` says so. */
function refusing(refuse: (params: Record<string, unknown>) => CdpError | undefined): (cdp: FakeCdp) => void {
  return (cdp) => {
    cdp.handlers.set("Browser.setPermission", async (params) => {
      const error = refuse(params);
      if (error) throw error;
      return {};
    });
  };
}

describe("BrowserFleet — 안쪽 네트워크 권한 deny (T-1480, PM-28)", () => {
  it("PM-28 L1 Chrome 을 띄울 때 기본 컨텍스트에 안쪽 네트워크 권한 셋을 denied 로 둔다", async () => {
    const { deps, launched } = fakeFleetDeps();
    await new BrowserFleet(deps).run("daily", "s1", async () => 1);
    const sent = defaultContext(launched[0]!.cdp);
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map(nameOf))).toEqual(new Set(NAMES));
    for (const c of sent) {
      expect(c.params["setting"]).toBe("denied");
      expect("origin" in c.params).toBe(false);
    }
  });

  it("PM-28 L2·L3b 익명 컨텍스트를 만들 때마다 그 컨텍스트에 권한 셋을 denied 로 둔다 — 창을 만들기 전에", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const a = await fleet.run("daily", "s1", async (tab) => tab.contextId);
    await clock.advance(2_000);
    const b = await fleet.run("daily", "s2", async (tab) => tab.contextId);
    await clock.advance(2_000);
    await fleet.run("daily", "s1", async () => 1);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    const cdp = launched[0]!.cdp;
    for (const id of [a.value, b.value]) {
      const own = permissions(cdp).filter((c) => c.params["browserContextId"] === id);
      expect(new Set(own.map(nameOf))).toEqual(new Set(NAMES));
      expect(own).toHaveLength(3);
      expect(own.every((c) => c.params["setting"] === "denied")).toBe(true);
      const created = cdp.sent.findIndex((c) => c.method === "Target.createTarget" && c.params["browserContextId"] === id);
      for (const c of own) expect(cdp.sent.indexOf(c)).toBeLessThan(created);
    }
    // The same conversation again reuses its context: nothing more is sent.
    expect(permissions(cdp).filter((c) => c.params["browserContextId"] !== undefined)).toHaveLength(6);
  });

  it("PM-28 L3 로그인한 창·로그인 창은 기본 컨텍스트의 설정을 받는다 — 창마다 다시 보내지 않는다", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    expect((await fleet.run("daily", "s1", async () => 1, { window: "logged-in" })).ok).toBe(true);
    await clock.advance(2_000);
    expect((await fleet.openLoginWindow("daily", async () => 1)).ok).toBe(true);
    const cdp = launched[0]!.cdp;
    expect(defaultContext(cdp)).toHaveLength(3);
    const firstTarget = cdp.sent.findIndex((c) => c.method === "Target.createTarget");
    for (const c of defaultContext(cdp)) expect(cdp.sent.indexOf(c)).toBeLessThan(firstTarget);
  });

  it("PM-28 L4 Chrome 이 다시 뜨면 새 Chrome 에도 다시 건다", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    await fleet.closeProject("daily");
    await clock.advance(2_000);
    await fleet.run("daily", "s1", async () => 1);
    expect(launched).toHaveLength(2);
    expect(defaultContext(launched[1]!.cdp)).toHaveLength(3);
  });

  it("PM-28 L5 이름 하나를 모르는 Chrome — 그 이름만 경고하고 나머지도 보내고 연다", async () => {
    const logger = makeLogger();
    const { deps, launched } = fakeFleetDeps(
      { logger },
      refusing((p) => ((p["permission"] as { name: string }).name === "local-network" ? new CdpError("protocol", "Browser.setPermission", "Invalid PermissionDescriptor name") : undefined)),
    );
    const result = await new BrowserFleet(deps).run("daily", "s1", async () => 1);
    expect(result).toEqual({ ok: true, value: 1 });
    const cdp = launched[0]!.cdp;
    expect(cdp.methods()).not.toContain("Browser.close");
    expect(defaultContext(cdp)).toHaveLength(3);
    // The anonymous context refuses the same name: one warning per context.
    expect(warned(logger)).toEqual([
      [EVENT, { projectId: "daily", permission: "local-network" }],
      [EVENT, { projectId: "daily", permission: "local-network" }],
    ]);
  });

  it("PM-28 L6 세 이름을 모두 모르는 Chrome(LNA 이전) — 이름마다 경고, 내려받기 deny 는 그대로, 창은 열린다", async () => {
    const logger = makeLogger();
    const { deps, launched } = fakeFleetDeps(
      { logger },
      refusing(() => new CdpError("protocol", "Browser.setPermission", "Invalid PermissionDescriptor name")),
    );
    const fleet = new BrowserFleet(deps);
    expect((await fleet.run("daily", "s1", async () => 1, { window: "logged-in" })).ok).toBe(true);
    const cdp = launched[0]!.cdp;
    expect(cdp.methods()).not.toContain("Browser.close");
    expect(fleet.isRunning("daily")).toBe(true);
    expect(warned(logger).map((call) => (call[1] as { permission: string }).permission)).toEqual(NAMES);
    expect(cdp.sent.filter((c) => c.method === "Browser.setDownloadBehavior")).toHaveLength(1);
  });

  it("PM-28 L7 익명 컨텍스트에서만 거절 — 창은 열리고 컨텍스트는 버리지 않는다", async () => {
    const logger = makeLogger();
    const { deps, launched } = fakeFleetDeps(
      { logger },
      refusing((p) => (p["browserContextId"] !== undefined ? new CdpError("protocol", "Browser.setPermission", "refused") : undefined)),
    );
    expect((await new BrowserFleet(deps).run("daily", "s1", async () => 1)).ok).toBe(true);
    expect(launched[0]!.cdp.methods()).not.toContain("Target.disposeBrowserContext");
    expect(warned(logger)).toHaveLength(3);
  });

  it("PM-28 L8 모두 받아들이면 경고가 없다", async () => {
    const logger = makeLogger();
    const { deps } = fakeFleetDeps({ logger });
    await new BrowserFleet(deps).run("daily", "s1", async () => 1);
    expect(warned(logger)).toHaveLength(0);
  });

  for (const kind of ["timeout", "closed"] as const) {
    it(`PM-28 L9·L10 시작 때 setPermission ${kind} 는 내려받기 deny 실패와 같은 길 — Chrome 을 닫고 실패, 칸 반납`, async () => {
      const logger = makeLogger();
      const { deps, clock, launched } = fakeFleetDeps(
        { logger },
        refusing((p) => (p["browserContextId"] === undefined ? new CdpError(kind, "Browser.setPermission", kind) : undefined)),
      );
      const fleet = new BrowserFleet(deps);
      const result = await fleet.run("daily", "s1", async () => 1);
      expect(result.ok).toBe(false);
      expect(fleet.isRunning("daily")).toBe(false);
      expect(launched[0]!.cdp.isClosed()).toBe(true);
      expect(logger.info.mock.calls.some((call) => call[0] === "browser.closed" && (call[1] as { reason?: string }).reason === "setup-failed")).toBe(true);
      expect(warned(logger)).toHaveLength(0);
      await clock.advance(2_000);
      await fleet.run("daily", "s1", async () => 1);
      // The slot came back: the next action launches a new Chrome.
      expect(launched).toHaveLength(2);
    });
  }

  it("PM-28 L11 익명 컨텍스트에서 timeout — 그 창만 실패하고 다음 동작은 돈다", async () => {
    const logger = makeLogger();
    let refuse = true;
    const { deps, clock } = fakeFleetDeps(
      { logger },
      refusing((p) => (refuse && p["browserContextId"] !== undefined ? new CdpError("timeout", "Browser.setPermission", "timeout") : undefined)),
    );
    const fleet = new BrowserFleet(deps);
    expect((await fleet.run("daily", "s1", async () => 1)).ok).toBe(false);
    expect(warned(logger)).toHaveLength(0);
    refuse = false;
    await clock.advance(2_000);
    expect(await fleet.run("daily", "s1", async () => 2)).toEqual({ ok: true, value: 2 });
  });
});
