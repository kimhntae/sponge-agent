/**
 * `browser_open` 이 창을 열기 전에 거절한 때의 접속 기록 (T-1501 §5 T-01~T-08, D4).
 * 열림 줄은 창 판정 쪽(`browser-windows-visit-log.test.ts`)이 적는다 — 여기서는 거절 줄만 본다.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools, type BrowserToolOptions } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { READ_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import type { BrowserVisitLogPort, VisitEntry } from "../../../../src/contracts/browser/visit-log.js";
import type { BrowserSiteGrant } from "../../../../src/contracts/security/browser-grants.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { SCHEDULED_PAGE_LIMIT } from "../../../../src/core/security/browser-pace.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { FakeCdp, fakeFleetDeps } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest, type TestToolRegistry } from "../../../helpers/test-tool-registry.js";

const KEY = normalizeStoreSessionKey("project:daily:cli");
const SITE = "a.com";
const SIGNAL = new AbortController().signal;

function answerPage(cdp: FakeCdp) {
  cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: "https://a.com/" } } }));
  cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: 1 }));
  cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
  cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: "https://a.com/", title: "A" }] }));
  cdp.handlers.set("Runtime.evaluate", async (params) =>
    String(params["expression"]).startsWith(READ_SCRIPT)
      ? { result: { value: { title: "A", url: "https://a.com/", text: "본문", elements: [], more: 0 } } }
      : { result: {} },
  );
}

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-visits-");
});
afterEach(() => cleanupDir(home));

type Over = Partial<BrowserToolOptions> & {
  trust?: SessionTrust["trust"];
  persistent?: BrowserSiteGrant[];
  session?: BrowserSiteGrant[];
  failingLog?: boolean;
  noApproval?: boolean;
  answer?: string;
};

function setup(over: Over = {}) {
  const lines: Array<{ projectId: string; entry: VisitEntry }> = [];
  const visits: BrowserVisitLogPort = {
    record: (projectId, entry) => {
      if (over.failingLog) throw new Error("disk full");
      lines.push({ projectId, entry });
    },
  };
  const logger = new InMemoryStructuredLogger();
  const trust = over.trust ?? "live-owner";
  const fake = fakeFleetDeps({ spacingMs: 0 }, answerPage);
  const registry = toolRegistryForTest(createBrowserTools({
    fleet: new BrowserFleet(fake.deps),
    windows: new BrowserWindows(),
    grants: { view: () => ({ session: over.session ?? [], persistent: over.persistent ?? [] }), add: () => ({ ok: true }) },
    sessionKey: KEY,
    getTrust: () => ({ reach: trust === "third-party" ? "third-party" : "owner-only", trust }),
    getRunId: () => "r1",
    channelType: () => "cli",
    ...(over.noApproval ? {} : { requestApproval: async () => (over.answer ?? "once") as never }),
    homeDir: home,
    resolveHost: async () => ["93.184.216.34"],
    wait: async () => undefined,
    visits,
    logger,
  }));
  return { registry, lines, logger, fake };
}

const PERSISTENT: BrowserSiteGrant[] = [{ site: SITE, domain: false, window: "anonymous" }];
const open = (registry: TestToolRegistry, url = "https://a.com/p?q=secret#x", window?: string) =>
  registry.executeTool("browser_open", { url, ...(window ? { window } : {}) });

describe("browser_open 거절의 접속 기록 (T-1501 D4)", () => {
  it("T-01 승인 있는 사이트를 열면 open() 쪽 거절 줄은 없다", async () => {
    const { registry, lines } = setup({ session: PERSISTENT });
    await open(registry);
    expect(lines).toEqual([]);
  });

  it.each([
    ["inner-address", { url: "http://127.0.0.1/" }, { addressReason: "loopback" }],
    ["third-party", { trust: "third-party" as const }, {}],
    ["scheduled-logged-in", { trust: "deferred-owner" as const, window: "logged-in" }, {}],
    ["scheduled-not-persistent", { trust: "deferred-owner" as const }, {}],
    ["no-surface", { noApproval: true }, {}],
  ] as Array<[string, Over & { url?: string; window?: string }, Record<string, string>]>)("T-02 판정 거부 %s → blocked 한 줄, 창은 열리지 않는다", async (reason, over, extra) => {
    const { registry, lines, fake } = setup(over);
    await open(registry, over.url, over.window);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.entry).toMatchObject({ outcome: "blocked", reason, ...extra });
    expect(fake.launched).toHaveLength(0);
  });

  it.each([
    ["deny", "user-denied"],
    ["unavailable", "approval-unavailable"],
    // T-1929 D3: no answer is refused like a denial and keeps the persisted value — only the model's sentence differs.
    ["unanswered", "user-denied"],
  ])("T-03 승인 창의 답 %s → %s 한 줄", async (answer, reason) => {
    const { registry, lines, fake } = setup({ answer });
    await open(registry);
    expect(lines.map((l) => l.entry.reason)).toEqual([reason]);
    expect(fake.launched).toHaveLength(0);
  });

  it("T-04 예약 실행(deferred-owner)의 거절은 run scheduled, 대화는 conversation", async () => {
    const scheduled = setup({ trust: "deferred-owner" });
    await open(scheduled.registry);
    expect(scheduled.lines[0]?.entry.run).toBe("scheduled");
    const live = setup({ answer: "deny" });
    await open(live.registry);
    expect(live.lines[0]?.entry.run).toBe("conversation");
  });

  it("T-05 예약 실행의 쪽 상한에 닿으면 scheduled-page-limit 한 줄", async () => {
    const { registry, lines } = setup({ trust: "deferred-owner", persistent: PERSISTENT });
    for (let i = 0; i < SCHEDULED_PAGE_LIMIT; i++) await open(registry);
    expect(lines).toEqual([]);
    await open(registry);
    expect(lines.map((l) => l.entry.reason)).toEqual(["scheduled-page-limit"]);
  });

  it("T-06 등록 사전 점검은 거부를 받아도 적지 않는다", async () => {
    const { registry, lines } = setup({ trust: "deferred-owner" });
    await registry.executeProbe("browser_open", { url: "https://a.com/" }, SIGNAL, {});
    await registry.executeProbe("browser_open", { url: "http://localhost/" }, SIGNAL, {});
    expect(lines).toEqual([]);
  });

  it("T-07 거절 줄의 주소는 질의·# 를 뗀 호스트+경로, 대화 키·창 종류가 함께", async () => {
    const { registry, lines } = setup({ answer: "deny" });
    await open(registry);
    expect(lines).toEqual([
      {
        projectId: "daily",
        entry: { sessionKey: KEY, window: "anonymous", run: "conversation", address: "a.com/p", outcome: "blocked", reason: "user-denied" },
      },
    ]);
  });

  it("T-08 기록 포트가 throw 해도 도구 결과·browser.denied 로그는 같다", async () => {
    const ok = setup({ trust: "third-party" });
    const broken = setup({ trust: "third-party", failingLog: true });
    const expected = await open(ok.registry);
    expect(await open(broken.registry)).toBe(expected);
    const denied = (logger: InMemoryStructuredLogger) => logger.snapshot().filter((e) => e.event === "browser.denied").map((e) => e["reason"]);
    expect(denied(broken.logger)).toEqual(denied(ok.logger));
    expect(denied(ok.logger)).toEqual(["third-party"]);
    expect(broken.logger.snapshot().some((e) => e.event === "browser.visit_record_failed")).toBe(true);
  });
});
