/**
 * T-1515 — 브라우저 도구의 로드·정착 대기는 깨어 있던 시간으로 잰다 (journal 20261125_t1515-awake-timeouts, design §5 B1~B2).
 * Chrome 대신 가짜 CDP — `browser-tools-scheduled.test.ts` 와 같은 대역.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools, type BrowserToolOptions } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { READ_SCRIPT, TARGET_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { FakeCdp, fakeFleetDeps, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

const SITE = "fin.land.naver.com";
const URL_ = `https://${SITE}/complexes/1`;

function answerPage(cdp: FakeCdp) {
  let world = 100;
  cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_ } } }));
  cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
  cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
  cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: URL_, title: "매물" }] }));
  cdp.handlers.set("Runtime.evaluate", async (params) => {
    const settle = quietSettleAnswer(String(params["expression"]));
    if (settle !== undefined) return settle;
    if (String(params["expression"]).startsWith(TARGET_SCRIPT)) return { result: { value: { ok: true, x: 1, y: 2, kind: "button" } } };
    if (String(params["expression"]).startsWith(READ_SCRIPT)) {
      return { result: { value: { title: "매물", url: URL_, text: "목록", elements: [], more: 0 } } };
    }
    return { result: { value: { y: 0, max: 0 } } };
  });
}

type Armed = { ms: number; fire: () => void; fired: boolean };

function fakeTimer() {
  const armed: Armed[] = [];
  const timer: AwakeTimer = {
    awakeTimeout(ms, fire) {
      armed.push({ ms, fire, fired: false });
      return () => undefined;
    },
  };
  return { timer, armed };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-awake-");
});
afterEach(() => cleanupDir(home));

function registry(over: Partial<BrowserToolOptions>) {
  const fake = fakeFleetDeps({ spacingMs: 0 }, answerPage);
  return toolRegistryForTest(createBrowserTools({
    fleet: new BrowserFleet(fake.deps),
    windows: new BrowserWindows(),
    grants: { view: () => ({ session: [], persistent: [{ site: SITE, domain: false, window: "anonymous" }] }), add: () => ({ ok: true }) },
    sessionKey: normalizeStoreSessionKey("project:daily:cron:job-1"),
    getTrust: () => ({ reach: "owner-only", trust: "deferred-owner" }),
    getRunId: () => "r1",
    channelType: () => "cli",
    homeDir: home,
    resolveHost: async () => ["93.184.216.34"],
    now: () => new Date("2026-11-25T00:00:00Z"),
    ...over,
  }));
}

describe("브라우저 도구 — 깨어 있던 시간 대기 (T-1515)", () => {
  it("B1 timer 만 주면 로드·정착 대기가 그 타이머에 걸리고, 차기 전에는 도구가 끝나지 않는다", async () => {
    const { timer, armed } = fakeTimer();
    let done = false;
    const out = registry({ timer })
      .executeTool("browser_open", { url: URL_ })
      .then((value) => {
        done = true;
        return value;
      });
    for (let i = 0; i < 200 && !done; i++) {
      await settle();
      const next = armed.find((a) => !a.fired);
      if (!next) continue;
      expect(done).toBe(false);
      next.fired = true;
      next.fire();
    }
    expect(String(await out)).toContain("목록");
    expect(armed.map((a) => a.ms)).toEqual(expect.arrayContaining([15_000, 100]));
  });

  it("B2 wait 와 timer 를 둘 다 주면 대기는 모두 주입한 wait 로 가고 타이머는 쓰이지 않는다", async () => {
    const { timer, armed } = fakeTimer();
    const waits: number[] = [];
    const out = await registry({
      timer,
      wait: async (ms) => {
        waits.push(ms);
      },
    }).executeTool("browser_open", { url: URL_ });
    expect(String(out)).toContain("목록");
    expect(waits).toEqual(expect.arrayContaining([15_000, 100]));
    expect(armed).toEqual([]);
  });

  it("A1 (T-1867) 누른 뒤 잠잠함 대기도 주입한 wait 로 간다 — 100ms 단위, 타이머는 쓰이지 않는다", async () => {
    const { timer, armed } = fakeTimer();
    const waits: number[] = [];
    const tools = registry({
      timer,
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    await tools.executeTool("browser_open", { url: URL_ });
    waits.length = 0;
    await tools.executeTool("browser_click", { element: 1 });
    expect(waits).toContain(100);
    expect(waits).not.toContain(1_500);
    expect(armed).toEqual([]);
  });
});
