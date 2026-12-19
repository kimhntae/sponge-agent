/**
 * 숨긴 창 (T-1472 design §3 D2 · §5 F1·F2) — 예약 실행의 창은 처음부터 최소화로 만든다, 대화 창은 그대로.
 */
import { describe, expect, it, vi } from "vitest";
import { CdpError } from "../../../src/platform/browser/cdp.js";
import { BrowserFleet } from "../../../src/platform/browser/fleet.js";
import { fakeFleetDeps, type FakeCdp } from "../../helpers/fake-browser.js";
import { makeLogger } from "../../helpers/logger.js";

const createTargets = (sent: ReadonlyArray<{ method: string; params: Record<string, unknown> }>) =>
  sent.filter((c) => c.method === "Target.createTarget").map((c) => c.params);

describe("BrowserFleet — 숨긴 창", () => {
  it("F1 hidden: true 로 연 새 창은 windowState minimized 로 만든다", async () => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "cron-1", async () => "ok", { hidden: true });
    expect(createTargets(launched[0]!.cdp.sent)).toEqual([
      expect.objectContaining({ newWindow: true, windowState: "minimized" }),
    ]);
  });

  it("F2 옵션 없이(대화) 연 창에는 windowState 칸 자체가 없다", async () => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "cli", async () => "ok");
    const [params] = createTargets(launched[0]!.cdp.sent);
    expect(params).toMatchObject({ newWindow: true });
    expect(params).not.toHaveProperty("windowState");
  });

  it("F3 같은 Chrome 에서 숨긴 창과 보이는 창이 대화마다 따로 만들어진다", async () => {
    const { deps, launched } = fakeFleetDeps({ spacingMs: 0 });
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "cron-1", async () => 1, { hidden: true });
    await fleet.run("daily", "cli", async () => 2);
    await fleet.run("daily", "cron-1", async () => 3, { hidden: true });
    expect(launched).toHaveLength(1);
    expect(createTargets(launched[0]!.cdp.sent).map((p) => p["windowState"] ?? "shown")).toEqual(["minimized", "shown"]);
  });
});

/**
 * 가려져도 입력을 받는 창 (T-1489 · T-1980) — 최소화되거나 다른 창에 가려진 동안 연 페이지는 한 번도 그려지지 않아 입력이
 * 닿지 않는다. 대화·예약 창을 만들 때 그 창 세션에 포커스 에뮬레이션을 한 번 켜고, 실패하면 창을 닫고 cdp 실패 결과를 돌려준다.
 */
const FOCUS = "Emulation.setFocusEmulationEnabled";

const failFocus = (cdp: FakeCdp): void => {
  cdp.handlers.set(FOCUS, () => {
    throw new CdpError("protocol", FOCUS, "focus emulation refused");
  });
};

const detailOf = (result: { ok: boolean; detail?: string }): string => (result.ok ? "" : (result.detail ?? ""));

describe("BrowserFleet — 숨긴 창의 입력 (T-1489)", () => {
  it.each(["anonymous", "logged-in"] as const)("F4 대화 창(%s)도 만들 때 포커스 에뮬레이션을 정확히 한 번 켠다 — T-1980 E1", async (window) => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "cli", async () => "ok", { window });
    const calls = launched[0]!.cdp.sent.filter((c) => c.method === FOCUS);
    expect(calls.map((c) => c.params)).toEqual([{ enabled: true }]);
  });

  it("F5 창을 만들 때마다 한 번 — 예약 창·대화 창 모두 켜고 같은 대화 재사용 때는 보내지 않는다 (T-1980 E2)", async () => {
    const { deps, launched } = fakeFleetDeps({ spacingMs: 0 });
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "cron-1", async () => 1, { hidden: true });
    await fleet.run("daily", "cli", async () => 2);
    await fleet.run("daily", "cron-1", async () => 3, { hidden: true });
    await fleet.run("daily", "cli", async () => 4);
    expect(launched[0]!.cdp.methods().filter((m) => m === FOCUS)).toHaveLength(2);
  });

  it("F6 방금 attach 한 창의 세션으로 가고, createTarget → attach → 에뮬레이션 → 행동 순서다", async () => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "cron-1", async (tab) => tab.send("Page.enable"), { hidden: true });
    const sent = launched[0]!.cdp.sent;
    const focus = sent.find((c) => c.method === FOCUS);
    const attach = sent.find((c) => c.method === "Target.attachToTarget");
    expect(focus?.sessionId).toBeTruthy();
    expect(focus?.sessionId).toBe(`session-${String(attach!.params["targetId"])}`);
    const order = sent
      .map((c) => c.method)
      .filter((m) => ["Target.createTarget", "Target.attachToTarget", FOCUS, "Page.enable"].includes(m));
    expect(order).toEqual(["Target.createTarget", "Target.attachToTarget", FOCUS, "Page.enable"]);
  });

  it("F7 값은 { enabled: true } 이고 창 안에서 여러 번 명령해도 한 번뿐이다", async () => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run(
      "daily",
      "cron-1",
      async (tab) => {
        await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
        await tab.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 });
      },
      { hidden: true },
    );
    const calls = launched[0]!.cdp.sent.filter((c) => c.method === FOCUS);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.params).toEqual({ enabled: true });
  });

  it("F8 에뮬레이션이 실패하면 reject 없이 cdp 실패 결과를 돌려주고 행동은 실행되지 않는다", async () => {
    const { deps } = fakeFleetDeps({}, failFocus);
    const fleet = new BrowserFleet(deps);
    const fn = vi.fn(async () => "ran");
    const result = await fleet.run("daily", "cron-1", fn, { hidden: true });
    expect(result).toMatchObject({ ok: false, reason: "cdp" });
    expect(detailOf(result)).toContain(FOCUS);
    expect(fn).not.toHaveBeenCalled();
  });

  it("F9 실패한 창은 닫히고, 같은 대화로 다시 열면 새 창을 만든다", async () => {
    let failing = true;
    const { deps, launched } = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
      cdp.handlers.set(FOCUS, () => {
        if (failing) throw new CdpError("protocol", FOCUS, "focus emulation refused");
        return {};
      });
    });
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "cron-1", async () => "x", { hidden: true });
    const sent = launched[0]!.cdp.sent;
    const created = sent.find((c) => c.method === "Target.createTarget")!.params["browserContextId"];
    const disposed = sent.find((c) => c.method === "Target.disposeBrowserContext")?.params["browserContextId"];
    expect(disposed).toBe(created);
    failing = false;
    const again = await fleet.run("daily", "cron-1", async () => "ran", { hidden: true });
    expect(again).toEqual({ ok: true, value: "ran" });
    expect(launched[0]!.cdp.methods().filter((m) => m === "Target.createTarget")).toHaveLength(2);
  });

  it("F10 창 닫기도 실패하면 결과는 여전히 에뮬레이션 실패이고 닫기 실패는 로그로만 남는다", async () => {
    const logger = makeLogger();
    const { deps } = fakeFleetDeps({ logger }, (cdp) => {
      failFocus(cdp);
      cdp.handlers.set("Target.disposeBrowserContext", () => {
        throw new CdpError("protocol", "Target.disposeBrowserContext", "no such context");
      });
    });
    const fleet = new BrowserFleet(deps);
    const result = await fleet.run("daily", "cron-1", async () => "x", { hidden: true });
    expect(result).toMatchObject({ ok: false, reason: "cdp" });
    expect(detailOf(result)).toContain(FOCUS);
    expect(logger.info).toHaveBeenCalledWith("browser.context_dispose_failed", expect.objectContaining({ kind: "protocol" }));
  });

  it("E3 대화 창도 attach → 에뮬레이션 → 행동 순서이고 그 창의 세션으로 간다 · E7 창을 앞으로 꺼내지 않는다", async () => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "cli", async (tab) => tab.send("Page.enable"));
    const sent = launched[0]!.cdp.sent;
    const attach = sent.find((c) => c.method === "Target.attachToTarget");
    expect(sent.find((c) => c.method === FOCUS)?.sessionId).toBe(`session-${String(attach!.params["targetId"])}`);
    const order = sent.map((c) => c.method).filter((m) => ["Target.attachToTarget", FOCUS, "Page.enable"].includes(m));
    expect(order).toEqual(["Target.attachToTarget", FOCUS, "Page.enable"]);
    expect(sent.map((c) => c.method)).not.toContain("Page.bringToFront");
    expect(sent.map((c) => c.method)).not.toContain("Target.activateTarget");
  });

  it.each([
    ["anonymous", "Target.disposeBrowserContext"],
    ["logged-in", "Target.closeTarget"],
  ] as const)("E4·E5 대화 창(%s)에서 실패하면 행동 없이 cdp 실패, 창은 닫히고 다시 열면 새 창이다", async (window, closes) => {
    let failing = true;
    const { deps, launched } = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
      cdp.handlers.set(FOCUS, () => {
        if (failing) throw new CdpError("protocol", FOCUS, "focus emulation refused");
        return {};
      });
    });
    const fleet = new BrowserFleet(deps);
    const fn = vi.fn(async () => "ran");
    const result = await fleet.run("daily", "cli", fn, { window });
    expect(result).toMatchObject({ ok: false, reason: "cdp" });
    expect(detailOf(result)).toContain(FOCUS);
    expect(fn).not.toHaveBeenCalled();
    expect(launched[0]!.cdp.methods()).toContain(closes);
    failing = false;
    expect(await fleet.run("daily", "cli", fn, { window })).toEqual({ ok: true, value: "ran" });
    expect(createTargets(launched[0]!.cdp.sent)).toHaveLength(2);
  });

  it("E6 사용자가 쓰는 로그인 창에는 켜지 않는다", async () => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.openLoginWindow("daily", async () => "ok");
    expect(launched[0]!.cdp.methods()).not.toContain(FOCUS);
  });
});
