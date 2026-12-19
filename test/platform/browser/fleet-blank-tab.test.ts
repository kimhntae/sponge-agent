/** 숨은 빈 탭 — 모음 그림을 그릴 자리 (T-1987, design 20261213_t1987-image-sheets §5 F1~F9, spec PM-27·PM-28). */
import { describe, expect, it } from "vitest";
import { CdpError } from "../../../src/platform/browser/cdp.js";
import { BROWSER_IDLE_MS, BrowserFleet, type BrowserTab } from "../../../src/platform/browser/fleet.js";
import { fakeFleetDeps, flush, type FakeCdp } from "../../helpers/fake-browser.js";
import { makeLogger } from "../../helpers/logger.js";

async function conversation(window: "anonymous" | "logged-in" = "anonymous", type: unknown = { targetInfo: { type: "other" } }) {
  const logger = makeLogger();
  const fake = fakeFleetDeps({ spacingMs: 0, logger }, (cdp) => {
    cdp.handlers.set("Target.getTargetInfo", async () => type as Record<string, unknown>);
  });
  const fleet = new BrowserFleet(fake.deps);
  const run = <T>(action: (tab: BrowserTab) => Promise<T>) => fleet.run("daily", "s1", action, { window });
  await run(async () => undefined);
  const cdp = fake.launched[0]!.cdp;
  const from = cdp.sent.length;
  return { ...fake, fleet, logger, run, cdp, sent: () => cdp.sent.slice(from) };
}
const contexts = (sent: FakeCdp["sent"], method: string) => sent.filter((c) => c.method === method).length;

describe("withBlankTab (T-1987)", () => {
  it("F1·F9 PM-28 빈 탭은 주소를 열지 않는다 — 자기 context 의 숨은 about:blank 하나를 만들고 닫고 버린다", async () => {
    const { run, sent } = await conversation();
    const result = await run((tab) => tab.withBlankTab(async (blank) => {
      await blank.send("Runtime.evaluate", { expression: "1" });
      return "drawn";
    }));
    expect(result).toEqual({ ok: true, value: "drawn" });
    expect(sent().map((c) => c.method)).toEqual([
      "Target.createBrowserContext",
      "Target.createTarget",
      "Target.getTargetInfo",
      "Target.attachToTarget",
      "Runtime.evaluate",
      "Target.closeTarget",
      "Target.disposeBrowserContext",
    ]);
    const created = sent().find((c) => c.method === "Target.createTarget");
    const disposed = sent().find((c) => c.method === "Target.disposeBrowserContext");
    expect(created?.params).toEqual({ url: "about:blank", browserContextId: disposed?.params["browserContextId"], hidden: true, background: true });
    expect(sent().filter((c) => c.method === "Page.navigate")).toEqual([]);
  });

  it("F2 그리기·만들기·붙기가 실패해도 context 를 버리고 원래 오류를 전한다", async () => {
    const failing = await conversation();
    await expect(failing.run((tab) => tab.withBlankTab(async () => Promise.reject(new Error("my bug"))))).rejects.toThrow("my bug");
    expect(contexts(failing.sent(), "Target.disposeBrowserContext")).toBe(1);
    for (const method of ["Target.createTarget", "Target.attachToTarget"]) {
      const { run, cdp, sent } = await conversation();
      cdp.handlers.set(method, async () => Promise.reject(new CdpError("protocol", method, "no")));
      expect(await run((tab) => tab.withBlankTab(async () => 1)), method).toMatchObject({ ok: false, reason: "cdp" });
      expect(contexts(sent(), "Target.createBrowserContext"), method).toBe(1);
      expect(contexts(sent(), "Target.disposeBrowserContext"), method).toBe(1);
    }
  });

  it.each([["보통 탭", { targetInfo: { type: "page" } }], ["모르는 답", {}]])("F3 숨은 탭이 아니면(%s) 쓰지 않고 닫고 실패한다", async (_, type) => {
    const { run, sent } = await conversation("anonymous", type);
    let used = 0;
    const result = await run((tab) => tab.withBlankTab(async () => {
      used += 1;
    }));
    expect(result).toMatchObject({ ok: false, reason: "cdp" });
    expect(used).toBe(0);
    expect(contexts(sent(), "Target.closeTarget")).toBe(1);
    expect(contexts(sent(), "Target.disposeBrowserContext")).toBe(1);
  });

  it("F4 그리는 중 Chrome 이 꺼지면 매달리지 않고 끝난다", async () => {
    const { run, cdp, launched } = await conversation();
    const result = await run((tab) => tab.withBlankTab(async (blank) => {
      cdp.close();
      launched[0]!.chrome.exit();
      await blank.send("Runtime.evaluate");
    }));
    expect(result).toMatchObject({ ok: false, reason: "browser-closed" });
  });

  it.each(["anonymous", "logged-in"] as const)("PM-27 F5 %s 창의 context 와 섞이지 않고 창은 그대로다", async (window) => {
    const { run, fleet, sent } = await conversation(window);
    const own = await run(async (tab) => {
      await tab.withBlankTab(async () => undefined);
      return tab.contextId;
    });
    const blank = sent().find((c) => c.method === "Target.createTarget")?.params["browserContextId"];
    expect(blank).toBeDefined();
    expect(blank).not.toBe(own.ok ? own.value : undefined);
    expect(fleet.windowKind("daily", "s1")).toBe(window);
    expect(await fleet.run("daily", "s1", async (_, info) => info.fresh, { window })).toEqual({ ok: true, value: false });
  });

  it("F6 빈 탭은 유휴 종료를 막거나 앞당기지 않는다", async () => {
    const { run, clock, sent } = await conversation();
    await run((tab) => tab.withBlankTab(async () => undefined));
    await clock.advance(BROWSER_IDLE_MS - 1);
    expect(contexts(sent(), "Browser.close")).toBe(0);
    await clock.advance(1);
    expect(contexts(sent(), "Browser.close")).toBe(1);
  });

  it("F7 빈 탭이 붙었다는 사건을 새 탭으로 붙잡지 않는다", async () => {
    const { run, cdp, sent, logger } = await conversation();
    await run((tab) => tab.withBlankTab(async () => {
      const browserContextId = sent().find((c) => c.method === "Target.createTarget")?.params["browserContextId"];
      for (const type of ["other", "page"]) {
        cdp.emit({
          method: "Target.attachedToTarget",
          params: { sessionId: `auto-${type}`, waitingForDebugger: true, targetInfo: { targetId: "blank", type, url: "", browserContextId } },
        });
      }
      await flush();
    }));
    expect(contexts(sent(), "Fetch.enable")).toBe(0);
    expect(contexts(sent(), "Target.closeTarget")).toBe(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("F8 Chrome 이 나간 뒤 다음 동작은 창만 새로 연다", async () => {
    const { run, launched } = await conversation();
    await run((tab) => tab.withBlankTab(async () => undefined));
    launched[0]!.cdp.close();
    launched[0]!.chrome.exit();
    await flush();
    expect(await run(async () => "ok")).toEqual({ ok: true, value: "ok" });
    const targets = launched[1]!.cdp.sent.filter((c) => c.method === "Target.createTarget");
    expect(targets).toHaveLength(1);
    expect(targets[0]?.params["hidden"]).toBeUndefined();
  });
});
