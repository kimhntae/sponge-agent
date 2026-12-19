/**
 * 세션이 끝나면 그 자리의 브라우저 창도 닫힌다 (T-1514, spec PM-26).
 * 창은 대화가 아니라 자리 키로 남고 창이 보이는 사이트는 승인 없이 허용되므로, 종료 목록이 창을 닫지 않으면
 * `/clear` 뒤 같은 자리의 새 대화가 앞 대화가 세션 승인으로 연 사이트를 계속 읽는다.
 * 왕복: 실제 fleet(가짜 CDP)·창 기록·도구 + `createSessionEnd` + 조립의 `endBrowserSession`.
 * 배선: `assembleGatewayCore` 가 네 종료 길 모두에서 브라우저 조립의 `endSession` 을 부른다.
 */
import { describe, expect, it, vi } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { READ_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { createSessionEnd, type SessionEndReason } from "../../../../src/app/agent/session-end.js";
import type { BrowserSiteGrant } from "../../../../src/contracts/security/browser-grants.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { endBrowserSession } from "../../../../src/entrypoints/gateway/assembly/browser.js";
import { assembleGatewayCore } from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { fakeFleetDeps, type FakeCdp } from "../../../helpers/fake-browser.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");
const OTHER_SEAT = normalizeStoreSessionKey("project:daily:telegram:dm:1");
const SECRET = "앞 대화가 본 비밀 페이지 글";
const REASONS = ["reset", "delete", "project-removed", "job-removed"] as const satisfies readonly SessionEndReason[];

function answerPage(cdp: FakeCdp): void {
  let world = 100;
  cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: "https://a.com/1" } } }));
  cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
  cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
  cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: "https://a.com/1", title: "t" }] }));
  cdp.handlers.set("Runtime.evaluate", async (params) =>
    String(params["expression"]).startsWith(READ_SCRIPT)
      ? { result: { value: { title: "t", url: "https://a.com/1", text: SECRET, elements: [], more: 0 } } }
      : { result: {} },
  );
}

/** 한 Gateway 의 브라우저 부품 + 키마다 세션·영구 승인 목록. `registry(key)` 는 그 자리의 새 대화가 받는 도구. */
function world(answer: "session" | "persistent" = "session") {
  const fake = fakeFleetDeps({ spacingMs: 0 }, answerPage);
  const fleet = new BrowserFleet(fake.deps);
  const windows = new BrowserWindows();
  const session = new Map<string, BrowserSiteGrant[]>();
  const persistent: BrowserSiteGrant[] = [];
  const asked: string[] = [];
  const sessionOf = (key: string): BrowserSiteGrant[] => session.get(key) ?? session.set(key, []).get(key)!;
  const registry = (key: StoreSessionKey) =>
    toolRegistryForTest(createBrowserTools({
      fleet,
      windows,
      sessionKey: key,
      grants: {
        view: (k) => ({ session: sessionOf(k), persistent }),
        add: (k, grant, scope) => {
          (scope === "persistent" ? persistent : sessionOf(k)).push(grant);
          return { ok: true };
        },
      },
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async () => {
        asked.push(key);
        return answer as never;
      },
      homeDir: "/nonexistent",
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
    }));
  const sessionEnd = createSessionEnd({
    grants: { clearSession: (key) => void session.delete(key) },
    bypass: { clearSession: () => undefined },
    forgetExecutorSession: () => undefined,
    closeShell: async () => undefined,
    closeBrowserWindow: endBrowserSession(fleet, windows),
    endProviderSessions: async () => undefined,
  });
  return { fake, fleet, windows, registry, sessionEnd, asked };
}

describe("세션 종료와 브라우저 창 (T-1514, PM-26)", () => {
  it.each(REASONS)(
    "PM-26 세션 종료(%s) 뒤 같은 자리의 새 대화는 앞 대화가 세션 승인으로 연 창을 읽지 못한다",
    async (reason) => {
      const { registry, sessionEnd } = world("session");
      expect(String(await registry(KEY).executeTool("browser_open", { url: "https://a.com/1" }))).toContain(SECRET);
      await sessionEnd(KEY, reason);
      const out = String(await registry(KEY).executeTool("browser_read", {}));
      expect(out).toBe(COPY.noWindow);
      expect(out).not.toContain(SECRET);
    },
  );

  it("PM-26 종료 뒤 같은 사이트를 다시 열면 세션 승인이 사라져 다시 묻는다", async () => {
    const { registry, sessionEnd, asked } = world("session");
    await registry(KEY).executeTool("browser_open", { url: "https://a.com/1" });
    await sessionEnd(KEY, "reset");
    await registry(KEY).executeTool("browser_open", { url: "https://a.com/1" });
    expect(asked).toEqual([KEY, KEY]);
  });

  it("PM-26 영구 승인은 세션 종료 뒤에도 유지돼 창을 다시 열 때 묻지 않는다", async () => {
    const { registry, sessionEnd, asked } = world("persistent");
    await registry(KEY).executeTool("browser_open", { url: "https://a.com/1" });
    await sessionEnd(KEY, "reset");
    expect(String(await registry(KEY).executeTool("browser_read", {}))).toBe(COPY.noWindow);
    expect(String(await registry(KEY).executeTool("browser_open", { url: "https://a.com/1" }))).toContain(SECRET);
    expect(asked).toEqual([KEY]);
  });

  it("같은 프로젝트의 다른 자리 창은 그대로 읽힌다", async () => {
    const { registry, sessionEnd } = world("session");
    await registry(KEY).executeTool("browser_open", { url: "https://a.com/1" });
    await registry(OTHER_SEAT).executeTool("browser_open", { url: "https://a.com/1" });
    await sessionEnd(KEY, "reset");
    expect(String(await registry(OTHER_SEAT).executeTool("browser_read", {}))).toContain(SECRET);
  });
});

describe("endBrowserSession (T-1514)", () => {
  it("Chrome 이 안 떠 있으면 Chrome 을 띄우지 않고 resolve 한다", async () => {
    const { fake, fleet, windows } = world();
    await expect(endBrowserSession(fleet, windows)(KEY)).resolves.toBeUndefined();
    expect(fake.launched).toHaveLength(0);
  });

  it("키에서 얻은 프로젝트로 그 자리의 창을 닫고 창 기록을 지운다", async () => {
    const fleet = { closeSession: vi.fn(async () => false) };
    const windows = { forget: vi.fn() };
    await endBrowserSession(fleet, windows)(KEY);
    expect(fleet.closeSession).toHaveBeenCalledWith("daily", KEY);
    expect(windows.forget).toHaveBeenCalledWith("daily", KEY);
  });

  it("창 닫기가 던져도 창 기록은 지운다 — 오류는 종료 목록이 단계 이름으로 남긴다", async () => {
    const fleet = { closeSession: vi.fn(async () => Promise.reject(new Error("cdp gone"))) };
    const windows = { forget: vi.fn() };
    const logger = new InMemoryStructuredLogger();
    const end = createSessionEnd({
      grants: { clearSession: () => undefined },
      bypass: { clearSession: () => undefined },
      forgetExecutorSession: () => undefined,
      closeShell: async () => undefined,
      closeBrowserWindow: endBrowserSession(fleet, windows),
      endProviderSessions: async () => undefined,
      logger,
    });
    await expect(end(KEY, "reset")).resolves.toBeUndefined();
    expect(windows.forget).toHaveBeenCalledWith("daily", KEY);
    const failures = logger.snapshot().filter((entry) => entry.event === "session.end.cleanup_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ step: "browser", reason: "reset", error: "cdp gone" });
  });
});

describe("세션 종료 배선 — 브라우저 창 (T-1514)", () => {
  /** 조립이 생성 시점에 닿는 부품만 가짜로 준다 (session-forget-wiring.test.ts 와 같은 모양). */
  function assemble(browser?: { endSession: (key: StoreSessionKey) => Promise<void> }) {
    const deps = {
      env: { serviceManaged: false },
      logger: new InMemoryStructuredLogger(),
      spongeConfig: {},
      gatewayPidPath: "/nonexistent/gateway.pid",
      // Paths the foundation hands the core: a folder that does not exist, as for the pid file above.
      dataLayoutPaths: dataLayout("/nonexistent/sponge-data"),
      configPath: "/nonexistent/sponge-data/config/sponge.config.json",
      usageAggregator: {},
      locale: "ko",
      prompts: { projectKickoff: "" },
      runtime: { onEvent: vi.fn(), runStore: { activeRunCount: 0 } },
      sessionStore: { listSessions: () => [] },
      projectStore: { listProjectNames: () => ({ ok: true, value: [] }), resolveBinding: () => undefined, readProjectFile: () => undefined },
      missedInbox: {},
      skillDraftService: {},
      skillLoader: {},
      transcriptWriter: {},
      structureReviewService: {},
      channels: new Map(),
      cronScheduler: { jobSnapshotsFor: () => [], setOnActivity: vi.fn(), stop: vi.fn() },
      userCronJobs: () => 0,
      sessionExecutor: { forgetSession: vi.fn(), runEnded: vi.fn() },
      projectContextService: {},
      systemJobQueue: { status: () => [], inFlightCount: 0, wake: vi.fn() },
      systemJobHistory: {},
      grantAdmin: { clearSession: vi.fn() },
      bypassStore: { clearSession: vi.fn() },
      shellManager: { release: vi.fn(async () => undefined) },
      agentService: {},
      modelProfiles: [],
      fetchProfiles: undefined,
      profilesAccessor: {},
      exit: vi.fn(),
      recordOutOfBand: { recordInbox: vi.fn() },
      resources: [],
      ...(browser ? { browser: { ...browser, login: {}, removal: {}, visits: {} } } : {}),
    };
    const cells = { gateway: { set: vi.fn() }, ownerCommands: { set: vi.fn() }, wsServer: { require: vi.fn() } };
    return assembleGatewayCore(deps as never, cells as never);
  }

  it("PM-26 네 종료 길 모두 그 키로 브라우저 조립의 endSession 을 부른다", async () => {
    const endSession = vi.fn(async () => undefined);
    const core = assemble({ endSession });
    for (const reason of REASONS) {
      await core.sessionEnd(KEY, reason);
      expect(endSession).toHaveBeenLastCalledWith(KEY);
    }
    expect(endSession).toHaveBeenCalledTimes(REASONS.length);
  });

  it("브라우저 조립이 없으면 창 단계는 아무 일 없이 끝난다", async () => {
    const core = assemble();
    await expect(core.sessionEnd(KEY, "reset")).resolves.toBeUndefined();
  });
});
