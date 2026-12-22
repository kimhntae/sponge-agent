/**
 * 예약 실행의 브라우저 도구 (spec PM-30·PM-11·PM-26, T-1472 design §3 D2~D4 · §5 T1~T12).
 * 숨긴 창, 쪽 사이 5초·한 번 30쪽, 실행마다 새로 세기, 사전 점검(probe)의 판정과 무부작용.
 * Chrome 대신 가짜 CDP — `browser-tools.test.ts` 와 같은 대역.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserTools, type BrowserToolOptions } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { FOCUS_SCRIPT, READ_SCRIPT, SCREEN_SCRIPT, SETTLE_PROBE_SCRIPT, TARGET_SCRIPT, WATCH_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { PROBE_RESULT } from "../../../../src/adapters/tools/probe-result.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import type { BrowserSiteGrant } from "../../../../src/contracts/security/browser-grants.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import type { ToolDenial } from "../../../../src/contracts/tools/registry.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { BROWSER_TOOL_NAMES } from "../../../../src/contracts/tools/browser.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { SCHEDULED_PAGE_GAP_MS, SCHEDULED_PAGE_LIMIT } from "../../../../src/core/security/browser-pace.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { FakeCdp, fakeFleetDeps, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest, type TestToolRegistry } from "../../../helpers/test-tool-registry.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cron:job-1");
const SITE = "fin.land.naver.com";
const URL_ = `https://${SITE}/complexes/1`;
const LIMIT_TEXT = fillTemplate(COPY.pageLimit, { limit: SCHEDULED_PAGE_LIMIT });
const SIGNAL = new AbortController().signal;

function answerPage(cdp: FakeCdp) {
  let world = 100;
  cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_ } } }));
  cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
  cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
  cdp.handlers.set("Page.captureScreenshot", async () => ({ data: Buffer.from("png").toString("base64") }));
  cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: URL_, title: "매물" }] }));
  cdp.handlers.set("Runtime.evaluate", async (params) => {
    const expression = String(params["expression"]);
    const settle = quietSettleAnswer(expression);
    if (settle !== undefined) return settle;
    if (expression.startsWith(READ_SCRIPT)) {
      return { result: { value: { title: "매물", url: URL_, text: "목록", elements: [{ n: 1, kind: "link", label: "다음" }], more: 0 } } };
    }
    if (expression.startsWith(FOCUS_SCRIPT)) return { result: { value: { ok: true } } };
    if (expression.startsWith(TARGET_SCRIPT)) return { result: { value: { ok: true, x: 1, y: 2, kind: "a" } } };
    return { result: { value: { y: 0, max: 0 } } };
  });
}

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-scheduled-");
});
afterEach(() => cleanupDir(home));

type SetupOver = Partial<BrowserToolOptions> & {
  trust?: InputTrust;
  persistent?: BrowserSiteGrant[];
  session?: BrowserSiteGrant[];
  runId?: { value: string | undefined };
  sessionKey?: typeof KEY;
};

function setup(over: SetupOver = {}) {
  const events: string[] = [];
  const asked: unknown[] = [];
  const logger = new InMemoryStructuredLogger();
  const fake = fakeFleetDeps({ spacingMs: 0 }, answerPage);
  const fleet = new BrowserFleet(fake.deps);
  const realRun = fleet.run.bind(fleet);
  const runs: Array<{ hidden?: boolean; openWindow?: boolean }> = [];
  vi.spyOn(fleet, "run").mockImplementation((projectId, sessionKey, action, options = {}) => {
    events.push("run");
    runs.push(options);
    return realRun(projectId, sessionKey, action, options);
  });
  const trust = over.trust ?? "deferred-owner";
  const runId = over.runId ?? { value: "r1" };
  const registry = toolRegistryForTest(createBrowserTools({
    fleet,
    windows: new BrowserWindows(),
    grants: {
      view: () => ({
        session: over.session ?? [],
        persistent: over.persistent ?? [{ site: SITE, domain: false, window: "anonymous" }],
      }),
      add: () => ({ ok: true }),
    },
    sessionKey: KEY,
    getTrust: () => ({ reach: trust === "third-party" ? "third-party" : "owner-only", trust }),
    getRunId: () => runId.value,
    channelType: () => "cli",
    // A scheduled run has no approval surface; a live conversation's test passes one in `over`.
    homeDir: home,
    resolveHost: async () => ["93.184.216.34"],
    wait: async (ms) => {
      events.push(`wait:${String(ms)}`);
    },
    now: () => new Date("2026-11-25T00:00:00Z"),
    logger,
    ...over,
    ...(over.requestApproval
      ? {
          requestApproval: async (request) => {
            asked.push(request);
            return over.requestApproval!(request);
          },
        }
      : {}),
  }));
  return { registry, fake, fleet, runs, events, asked, logger };
}

const pageWaits = (events: readonly string[]) => events.filter((e) => e === `wait:${String(SCHEDULED_PAGE_GAP_MS)}` || e === "run");
const open = (registry: TestToolRegistry) => registry.executeTool("browser_open", { url: URL_ });

describe("예약 실행 — 여는 사이트 (PM-30)", () => {
  it("PM-30 T1 예약 실행은 익명 창 영구 승인 사이트를 숨긴 창으로 연다", async () => {
    const { registry, runs, fake } = setup();
    const out = String(await open(registry));
    expect(out).toContain("목록");
    expect(runs).toEqual([{ hidden: true }]);
    expect(fake.launched).toHaveLength(1);
    const target = fake.launched[0]!.cdp.sent.find((c) => c.method === "Target.createTarget");
    expect(target?.params).toMatchObject({ windowState: "minimized" });
  });

  it.each([
    ["세션 승인만", [{ site: SITE, domain: false, window: "anonymous" } as BrowserSiteGrant]],
    ["승인 없음", []],
  ])("PM-30 PM-11 T2 %s 인 사이트는 묻지 않고 열리지 않는다 — 사유가 결과와 로그에", async (_label, session) => {
    const { registry, fake, asked, logger } = setup({ persistent: [], session });
    expect(await open(registry)).toBe(COPY.scheduled);
    expect(fake.launched).toHaveLength(0);
    expect(asked).toHaveLength(0);
    expect(logger.snapshot().filter((e) => e.event === "browser.denied")).toEqual([
      expect.objectContaining({ reason: "scheduled-not-persistent" }),
    ]);
  });

  const deniedLines = (logger: InMemoryStructuredLogger) => logger.snapshot().filter((e) => e.event === "browser.denied");
  const expectNoAddress = (line: unknown) => {
    for (const part of [SITE, "complexes", "https://"]) expect(JSON.stringify(line)).not.toContain(part);
  };

  it("PM-30 막힌 줄의 세션키가 어느 예약인지 가리고 주소는 싣지 않는다", async () => {
    const other = normalizeStoreSessionKey("project:daily:cron:job-2");
    const first = setup({ persistent: [] });
    const second = setup({ persistent: [], sessionKey: other });
    await open(first.registry);
    await open(second.registry);
    for (const [run, key] of [[first, KEY], [second, other]] as const) {
      const lines = deniedLines(run.logger);
      expect(lines).toEqual([expect.objectContaining({ reason: "scheduled-not-persistent", sessionKey: key })]);
      expectNoAddress(lines[0]);
    }
  });

  it("PM-30 사전 점검의 막힌 줄은 점검 키로 남는다", async () => {
    const dryRun = normalizeStoreSessionKey("project:daily:cron:dry-run");
    const { registry, logger } = setup({ persistent: [], sessionKey: dryRun });
    await registry.executeProbe("browser_open", { url: URL_ }, SIGNAL);
    const lines = deniedLines(logger);
    expect(lines).toEqual([expect.objectContaining({ reason: "scheduled-not-persistent", sessionKey: dryRun })]);
    expectNoAddress(lines[0]);
  });

  it("T3 소유자 대화는 같은 사이트를 보이는 창으로 연다 (회귀)", async () => {
    const { registry, runs, fake } = setup({ trust: "live-owner" });
    await open(registry);
    expect(runs).toEqual([{ hidden: false }]);
    const target = fake.launched[0]!.cdp.sent.find((c) => c.method === "Target.createTarget");
    expect(target?.params).not.toHaveProperty("windowState");
  });

  it("PM-26 T12 제3자 입력 세션은 승인 요청 없이 거부된다 (회귀)", async () => {
    const { registry, fake, asked } = setup({ trust: "third-party", requestApproval: async () => "once" });
    expect(await open(registry)).toBe(COPY.thirdParty);
    expect(asked).toHaveLength(0);
    expect(fake.launched).toHaveLength(0);
  });
});

describe("예약 실행 — 쪽 상한 (D3)", () => {
  it("T4 두 번째 쪽 동작은 fleet 을 부르기 전에(큐 밖) 5초를 기다린다", async () => {
    const { registry, events } = setup();
    await open(registry);
    await registry.executeTool("browser_click", { element: 1 });
    expect(pageWaits(events)).toEqual(["run", `wait:${String(SCHEDULED_PAGE_GAP_MS)}`, "run"]);
  });

  it("T5 소유자 대화는 쪽 동작 40번도 모두 실행되고 도구 안에서 기다리지 않는다", async () => {
    const { registry, events, logger } = setup({ trust: "live-owner" });
    await open(registry);
    for (let i = 0; i < 39; i += 1) await registry.executeTool("browser_click", { element: 1 });
    expect(events.filter((e) => e === "run")).toHaveLength(40);
    expect(events).not.toContain(`wait:${String(SCHEDULED_PAGE_GAP_MS)}`);
    expect(logger.snapshot().filter((e) => e.event === "browser.scheduled_page_limit")).toHaveLength(0);
  });

  it("T6 예약 실행의 31번째 쪽은 fleet 을 부르지 않고 상한 문장을 돌려준다 — 실패가 아니다", async () => {
    const { registry, events, logger } = setup();
    await open(registry);
    for (let i = 0; i < 29; i += 1) await registry.executeTool("browser_click", { element: 1 });
    expect(events.filter((e) => e === "run")).toHaveLength(30);
    const out = await registry.executeTool("browser_click", { element: 1 });
    expect(out).toBe(LIMIT_TEXT);
    expect(events.filter((e) => e === "run")).toHaveLength(30);
    expect(await open(registry)).toBe(LIMIT_TEXT);
    const limits = logger.snapshot().filter((e) => e.event === "browser.scheduled_page_limit");
    expect(limits[0]).toMatchObject({ pages: 30 });
    expect(limits[1]).toMatchObject({ pages: 30, host: SITE });
  });

  it("T7 runId 가 바뀌면 같은 레지스트리에서 쪽 수를 새로 센다", async () => {
    const runId = { value: "r1" as string | undefined };
    const { registry } = setup({ runId });
    await open(registry);
    for (let i = 0; i < 29; i += 1) await registry.executeTool("browser_click", { element: 1 });
    expect(await registry.executeTool("browser_click", { element: 1 })).toBe(LIMIT_TEXT);
    runId.value = "r2";
    expect(String(await open(registry))).toContain("목록");
  });

  it("T8 쪽을 바꾸지 않는 동작은 세지 않고 기다리지 않는다 — submit 있는 type·click 만 센다", async () => {
    const { registry, events } = setup();
    await open(registry);
    for (let i = 0; i < 29; i += 1) await registry.executeTool("browser_click", { element: 1 });
    const before = events.length;
    await registry.executeTool("browser_read", {});
    await registry.executeTool("browser_scroll", { direction: "down" });
    await registry.executeTool("browser_screenshot", {});
    await registry.executeTool("browser_responses", {});
    await registry.executeTool("browser_type", { element: 1, text: "a" });
    const after = events.slice(before);
    expect(after.filter((e) => e === "run")).toHaveLength(5);
    expect(after).not.toContain(`wait:${String(SCHEDULED_PAGE_GAP_MS)}`);
    expect(await registry.executeTool("browser_type", { element: 1, text: "a", submit: true })).toBe(LIMIT_TEXT);
    expect(await registry.executeTool("browser_click", { element: 1 })).toBe(LIMIT_TEXT);
    expect(String(await registry.executeTool("browser_close", {}))).toBe(COPY.closed);
  });
});

describe("예약 실행의 여러 화면 찍기 (T-1979)", () => {
  it("PM-30 X5 예약 실행의 여러 화면 찍기는 쪽 수를 세지 않는다", async () => {
    const { registry, events, fake } = setup();
    await open(registry);
    for (let i = 0; i < 28; i += 1) await registry.executeTool("browser_click", { element: 1 });
    const cdp = fake.launched[0]!.cdp;
    const base = cdp.handlers.get("Runtime.evaluate")!;
    let y = 0;
    cdp.handlers.set("Runtime.evaluate", async (params, sessionId) => {
      const expression = String(params["expression"]);
      if (!expression.startsWith(SCREEN_SCRIPT)) return base(params, sessionId);
      const arg = JSON.parse(expression.slice(SCREEN_SCRIPT.length + 1, -1)) as { to?: number };
      y = arg.to ?? y;
      return { result: { value: { y, max: 90_000, view: 1000, page: 91_000, top: 0, bottom: 0, pending: 0 } } };
    });
    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(13, 8);
    png.write("IHDR", 12, "latin1");
    png.writeUInt32BE(1000, 16);
    png.writeUInt32BE(1000, 20);
    cdp.handlers.set("Page.captureScreenshot", async () => ({ data: png.toString("base64") }));
    cdp.handlers.set("Page.getLayoutMetrics", async () => ({ cssVisualViewport: { pageX: 0, pageY: y, clientWidth: 1000, clientHeight: 1000 } }));
    const before = events.length;
    const shot = await registry.executeTool("browser_screenshot", { screens: 12 });
    expect((shot as PictureToolResult).pictures).toHaveLength(12);
    expect(events.slice(before)).not.toContain(`wait:${String(SCHEDULED_PAGE_GAP_MS)}`);
    expect(await registry.executeTool("browser_click", { element: 1 })).not.toBe(LIMIT_TEXT);
    expect(await registry.executeTool("browser_click", { element: 1 })).toBe(LIMIT_TEXT);
  });
});

describe("등록 사전 점검 — executeProbe (D4)", () => {
  it("T9 영구 승인 없는 사이트 → onDenied(browser-access) 1번, 거부 문장, Chrome 0번", async () => {
    const { registry, fake, runs } = setup({ persistent: [] });
    const denials: ToolDenial[] = [];
    const out = await registry.executeProbe("browser_open", { url: URL_ }, SIGNAL, { onDenied: (d) => denials.push(d) });
    expect(denials).toEqual([{ layer: "browser-access", rule: "scheduled-not-persistent" }]);
    expect(out).toBe(COPY.scheduled);
    expect(runs).toHaveLength(0);
    expect(fake.launched).toHaveLength(0);
  });

  it("PM-30 A1 세션 승인만 있는 사이트도 영구 승인 없음 규칙으로 알린다 (T-2162)", async () => {
    const { registry, fake } = setup({ persistent: [], session: [{ site: SITE, domain: false, window: "anonymous" }] });
    const denials: ToolDenial[] = [];
    await registry.executeProbe("browser_open", { url: URL_ }, SIGNAL, { onDenied: (d) => denials.push(d) });
    expect(denials).toEqual([{ layer: "browser-access", rule: "scheduled-not-persistent" }]);
    expect(fake.launched).toHaveLength(0);
  });

  it.each([
    ["루프백", "http://127.0.0.1/", ["93.184.216.34"]],
    ["사설망", "http://192.168.0.1/", ["93.184.216.34"]],
    ["file", "file:///etc/passwd", ["93.184.216.34"]],
    ["안쪽으로 풀리는 이름", "https://inner.example.com/", ["10.0.0.5"]],
  ])("PM-30 PM-28 A3·A4 안쪽 주소(%s)는 규칙 없이 알린다 — 승인하면 열릴 사이트로 읽히지 않는다", async (_label, url, resolved) => {
    for (const window of ["anonymous", "logged-in"] as const) {
      const { registry } = setup({ persistent: [], resolveHost: async () => resolved });
      const denials: ToolDenial[] = [];
      await registry.executeProbe("browser_open", { url, window }, SIGNAL, { onDenied: (d) => denials.push(d) });
      expect(denials).toEqual([{ layer: "browser-access" }]);
    }
  });

  it("T10 영구 승인 사이트·다른 도구 7개 → 거부 없음, 점검 표시, Chrome 0번", async () => {
    const { registry, fake, runs } = setup();
    const denials: ToolDenial[] = [];
    const hooks = { onDenied: (d: ToolDenial) => denials.push(d) };
    expect(await registry.executeProbe("browser_open", { url: URL_ }, SIGNAL, hooks)).toBe(PROBE_RESULT);
    for (const name of BROWSER_TOOL_NAMES.filter((n) => n !== "browser_open")) {
      expect(await registry.executeProbe(name, {}, SIGNAL, hooks)).toBe(PROBE_RESULT);
    }
    expect(denials).toEqual([]);
    expect(runs).toHaveLength(0);
    expect(fake.launched).toHaveLength(0);
  });

  it("T11 안쪽 주소 → onDenied 1번, Chrome 0번", async () => {
    const { registry, fake } = setup();
    const denials: ToolDenial[] = [];
    const out = String(await registry.executeProbe("browser_open", { url: "http://localhost/" }, SIGNAL, { onDenied: (d) => denials.push(d) }));
    expect(denials).toEqual([{ layer: "browser-access" }]);
    expect(out).toContain("localhost");
    expect(fake.launched).toHaveLength(0);
  });

  it.each<[string, BrowserSiteGrant[]]>([
    ["로그인한 창 영구 승인", [{ site: SITE, domain: false, window: "logged-in" }]],
    ["익명 창 영구 승인만", [{ site: SITE, domain: false, window: "anonymous" }]],
    ["승인 없음", []],
  ])("T-2161 PM-30 로그인한 창은 승인과 상관없이 자기 규칙으로 거부를 알린다 — %s", async (_label, persistent) => {
    const { registry, fake, runs } = setup({ persistent });
    const denials: ToolDenial[] = [];
    const out = await registry.executeProbe("browser_open", { url: URL_, window: "logged-in" }, SIGNAL, { onDenied: (d) => denials.push(d) });
    expect(denials).toEqual([{ layer: "browser-access", rule: "scheduled-logged-in" }]);
    expect(out).toBe(COPY.scheduled);
    expect(runs).toHaveLength(0);
    expect(fake.launched).toHaveLength(0);
  });

  it("T-2161 로그인한 창이라도 안쪽 주소면 주소 거부가 먼저다 — 규칙 없이 알린다", async () => {
    const { registry } = setup();
    const denials: ToolDenial[] = [];
    await registry.executeProbe("browser_open", { url: "http://localhost/", window: "logged-in" }, SIGNAL, { onDenied: (d) => denials.push(d) });
    expect(denials).toEqual([{ layer: "browser-access" }]);
  });

  it("T10 점검은 쪽 수를 쓰지 않는다 — 점검 뒤 첫 실제 쪽은 기다리지 않는다", async () => {
    const { registry, events } = setup();
    for (let i = 0; i < 40; i += 1) await registry.executeProbe("browser_open", { url: URL_ }, SIGNAL);
    await open(registry);
    expect(pageWaits(events)).toEqual(["run"]);
  });
});

describe("누른 뒤 잠잠함 대기와 예약 실행 (T-1867)", () => {
  it("A2 예약 실행의 click — 쪽 간격 대기 규칙은 그대로, 잠잠함 대기 100ms 는 쪽 간격으로 세지 않는다", async () => {
    const { registry, events } = setup();
    await open(registry);
    const before = events.length;
    await registry.executeTool("browser_click", { element: 1 });
    const after = events.slice(before);
    expect(pageWaits(after)).toEqual([`wait:${String(SCHEDULED_PAGE_GAP_MS)}`, "run"]);
    expect(after).toContain("wait:100");
    expect(after.filter((e) => e === `wait:${String(SCHEDULED_PAGE_GAP_MS)}`)).toHaveLength(1);
  });

  it("U11 (T-1872, A3 대체) 예약 실행의 제출 browser_type — 누르기처럼 쪽 하나로 세고, 잠잠함 대기는 쪽 간격이 아니며 관찰·물음 식을 보낸다", async () => {
    const { registry, events, fake } = setup();
    const cdp = () => fake.launched[0]!.cdp;
    await open(registry);
    const before = events.length;
    const sentBefore = cdp().sent.length;
    await registry.executeTool("browser_type", { element: 1, text: "a", submit: true });
    const after = events.slice(before);
    expect(pageWaits(after)).toEqual([`wait:${String(SCHEDULED_PAGE_GAP_MS)}`, "run"]);
    expect(after).toContain("wait:100");
    expect(after).not.toContain("wait:1500");
    const scripts = cdp().sent.slice(sentBefore).map((c) => String(c.params["expression"] ?? ""));
    expect(scripts.some((x) => x.startsWith(WATCH_SCRIPT))).toBe(true);
    expect(scripts.some((x) => x.startsWith(SETTLE_PROBE_SCRIPT))).toBe(true);
  });
});

describe("T-1838 신뢰 능력 칸 — 창·쪽 간격 동등성", () => {
  it("T-1838 EQ-5 예약 실행은 숨긴 창으로 열고 둘째 쪽에서 기다린다, 소유자 대화는 보이는 창에 기다림 없음", async () => {
    const scheduled = setup({ trust: "deferred-owner" });
    await open(scheduled.registry);
    await open(scheduled.registry);
    expect(scheduled.runs).toEqual([{ hidden: true }, { hidden: true }]);
    expect(pageWaits(scheduled.events)).toEqual(["run", `wait:${String(SCHEDULED_PAGE_GAP_MS)}`, "run"]);

    const live = setup({ trust: "live-owner" });
    await open(live.registry);
    await open(live.registry);
    expect(live.runs).toEqual([{ hidden: false }, { hidden: false }]);
    expect(pageWaits(live.events)).toEqual(["run", "run"]);
  });
});
