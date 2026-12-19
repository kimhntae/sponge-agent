/**
 * 브라우저 도구의 사이트 경험 기록 시점 (T-1473 design §5 R-5·R-6 · B1~B12).
 * 페이지 글을 읽을 때(열기·읽기)만 승인된 호스트·창 종류로 적고, 거부·실패·누르기는 적지 않는다.
 * 기록이 실패해도 도구 결과는 그대로다.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools, type BrowserToolOptions } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { READ_SCRIPT, SCROLL_SCRIPT, TARGET_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { CdpError } from "../../../../src/platform/browser/cdp.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { SiteExperiencePort, SiteExperienceRecordResult, SiteVisit } from "../../../../src/contracts/browser/site-experience.js";
import type { BrowserSiteGrant } from "../../../../src/contracts/security/browser-grants.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { FakeCdp, fakeFleetDeps, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

const KEY = normalizeStoreSessionKey("project:daily:cli");

type PageSpec = {
  title: string;
  url: string;
  text: string;
  navigateError?: string;
  status?: number;
  elements?: Array<{ n: number; kind: string; label: string; href?: string }>;
  /** The read fails as it does when the document went away. */
  unreadable?: boolean;
};
const PAGE: PageSpec = { title: "매물", url: "https://fin.land.naver.com/complexes/1", text: "아파트 매물 목록" };

function answerPage(cdp: FakeCdp, page: PageSpec) {
  let world = 100;
  cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: page.url } } }));
  cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
  cdp.handlers.set("Page.navigate", async () => ({ frameId: "F", ...(page.navigateError ? { errorText: page.navigateError } : {}) }));
  cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: page.url, title: page.title }] }));
  cdp.handlers.set("Runtime.evaluate", async (params) => {
    const expression = String(params["expression"]);
    const settle = quietSettleAnswer(expression);
    if (settle !== undefined) return settle;
    if (expression.startsWith(READ_SCRIPT)) {
      if (page.unreadable) throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
      // Cut as the read script cuts: one character past what was asked for.
      const { maxChars } = JSON.parse(expression.slice(READ_SCRIPT.length + 1, -1)) as { maxChars: number };
      const elements = page.elements ?? [{ n: 1, kind: "button", label: "더보기" }];
      return { result: { value: { title: page.title, url: page.url, text: page.text.slice(0, maxChars + 1), textLength: page.text.trim().length, elements, more: 0, ...(page.status !== undefined ? { status: page.status } : {}) } } };
    }
    if (expression.startsWith(TARGET_SCRIPT)) return { result: { value: { ok: true, x: 10, y: 20, kind: "button" } } };
    if (expression.startsWith(SCROLL_SCRIPT)) return { result: { value: { y: 640, max: 4000 } } };
    return { result: {} };
  });
}

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-exp-");
});
afterEach(() => cleanupDir(home));

type Recorder = SiteExperiencePort & { visits: Array<{ projectId: string; visit: SiteVisit }> };
function recorder(result: () => SiteExperienceRecordResult = () => ({ ok: true })): Recorder {
  const visits: Recorder["visits"] = [];
  return {
    visits,
    record: (projectId, visit) => {
      visits.push({ projectId, visit });
      return result();
    },
    read: () => ({ version: 1, sites: [] }),
  };
}

function setup(over: Partial<BrowserToolOptions> & { answer?: string; page?: PageSpec; persistent?: BrowserSiteGrant[] } = {}) {
  const experience = recorder();
  const logger = new InMemoryStructuredLogger();
  const asked: unknown[] = [];
  const session: BrowserSiteGrant[] = [];
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => answerPage(cdp, over.page ?? PAGE));
  const registry = toolRegistryForTest(createBrowserTools({
    fleet: new BrowserFleet(fake.deps),
    windows: new BrowserWindows(),
    grants: {
      view: () => ({ session, persistent: over.persistent ?? [] }),
      add: (_key, grant) => {
        session.push(grant);
        return { ok: true };
      },
    },
    sessionKey: KEY,
    getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
    channelType: () => "cli",
    requestApproval: async (request) => {
      asked.push(request);
      return (over.answer ?? "session") as never;
    },
    homeDir: home,
    resolveHost: async () => ["93.184.216.34"],
    wait: async () => undefined,
    experience,
    logger,
    ...over,
  }));
  return { registry, experience, logger, asked, cdp: () => fake.launched[0]!.cdp };
}

describe("BrowserToolRegistry — site memory (T-1473)", () => {
  it("B1 승인된 호스트를 열면 그 호스트·익명 창·통함으로 한 번 적는다", async () => {
    const { registry, experience } = setup();
    await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/complexes/1" });
    expect(experience.visits).toEqual([
      { projectId: "daily", visit: { site: "fin.land.naver.com", window: "anonymous", outcome: { kind: "worked" } } },
    ]);
  });

  it("B2 CAPTCHA 표지가 있으면 차단 + 고정 신호 이름(페이지 글이 아니다)", async () => {
    const { registry, experience } = setup({ page: { ...PAGE, text: "Please complete the recaptcha to continue" } });
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    expect(experience.visits.map((v) => v.visit.outcome)).toEqual([{ kind: "blocked", signal: "recaptcha" }]);
  });

  it("B3 열린 창의 browser_read 도 한 번씩 적는다", async () => {
    const { registry, experience } = setup();
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    await registry.executeTool("browser_read", {});
    expect(experience.visits).toHaveLength(2);
    expect(experience.visits[1]!.visit.site).toBe("a.com");
  });

  it("PM-28 B4 거부된 내부·파일 주소는 기록되지 않는다", async () => {
    const { registry, experience } = setup();
    await registry.executeTool("browser_open", { url: "file:///etc/passwd" });
    await registry.executeTool("browser_open", { url: "http://127.0.0.1:3992/" });
    expect(experience.visits).toEqual([]);
  });

  it("B5 승인 거부 → 기록 없음", async () => {
    const { registry, experience } = setup({ answer: "deny" });
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    expect(experience.visits).toEqual([]);
  });

  it("B6 열기 실패(errorText) → 기록 없음", async () => {
    const { registry, experience } = setup({ page: { ...PAGE, navigateError: "net::ERR_NAME_NOT_RESOLVED" } });
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    expect(experience.visits).toEqual([]);
  });

  it("B7 누르기·스크롤은 적지 않는다", async () => {
    const { registry, experience } = setup();
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    await registry.executeTool("browser_click", { element: 1 });
    await registry.executeTool("browser_scroll", { direction: "down" });
    expect(experience.visits).toHaveLength(1);
  });

  it("K14 (T-1864) 누르기 결과는 같은 화면이든 이동한 새 화면 읽기든 사이트 기억에 적지 않는다", async () => {
    const { registry, experience, cdp } = setup();
    await registry.executeTool("browser_open", { url: "https://fin.land.naver.com/complexes/1" });
    expect(experience.visits).toHaveLength(1);
    // Same page: every read returns the same page.
    await registry.executeTool("browser_click", { element: 1 });
    expect(experience.visits).toHaveLength(1);
    // The address moves (a single-page app): the press answers with the new page read whole.
    let reads = 0;
    const base = cdp().handlers.get("Runtime.evaluate")!;
    cdp().handlers.set("Runtime.evaluate", async (params, sessionId) => {
      const expression = String(params["expression"]);
      if (!expression.startsWith(READ_SCRIPT)) return base(params, sessionId);
      reads += 1;
      const url = reads === 1 ? PAGE.url : "https://fin.land.naver.com/complexes/2";
      return { result: { value: { title: "다음", url, text: "다음 단지", elements: [{ n: 1, kind: "button", label: "더보기" }], more: 0 } } };
    });
    const moved = String(await registry.executeTool("browser_click", { element: 1 }));
    expect(moved).toContain("https://fin.land.naver.com/complexes/2");
    expect(experience.visits).toHaveLength(1);
    // A new document: the main frame navigates while the press waits.
    const sessionId = cdp().sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
    cdp().handlers.set("Input.dispatchMouseEvent", async (params) => {
      if (params["type"] === "mouseReleased") {
        cdp().emit({ method: "Page.frameNavigated", params: { frame: { id: "F", url: "https://fin.land.naver.com/complexes/3" } }, sessionId });
      }
      return {};
    });
    await registry.executeTool("browser_click", { element: 1 });
    expect(experience.visits).toHaveLength(1);
    await registry.executeTool("browser_read", {});
    expect(experience.visits).toHaveLength(2);
  });

  it("B8·B9·B10 기록 포트가 없거나 실패하거나 던져도 결과 글은 같고, 실패는 경고 한 건", async () => {
    const plain = setup({ experience: undefined });
    const expected = await plain.registry.executeTool("browser_open", { url: "https://a.com/" });

    const failing = setup({ experience: recorder(() => ({ ok: false, reason: "io", detail: "EACCES" })) });
    expect(await failing.registry.executeTool("browser_open", { url: "https://a.com/" })).toBe(expected);
    const warnings = failing.logger.snapshot().filter((e) => e.event === "browser.site_record_failed");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ projectId: "daily", site: "a.com", reason: "io" });
    expect(JSON.stringify(warnings[0])).not.toContain("아파트 매물 목록");

    const throwing = setup({
      experience: recorder(() => {
        throw new Error("boom");
      }),
    });
    expect(await throwing.registry.executeTool("browser_open", { url: "https://a.com/" })).toBe(expected);
    expect(throwing.logger.snapshot().filter((e) => e.event === "browser.site_record_failed")).toHaveLength(1);
  });

  it("PM-26 B11 사이트 경험 기록이 있어도 승인 없는 사이트는 묻는다", async () => {
    const { registry, experience, asked } = setup({ answer: "deny" });
    experience.read = () => ({ version: 1, sites: [{ site: "a.com", lastVisit: "2026-11-24T00:00:00.000Z", worked: { anonymous: "2026-11-24T00:00:00.000Z" } }] });
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    expect(asked).toHaveLength(1);
    expect(experience.visits).toEqual([]);
  });

  it("PM-30 B12 예약 실행의 기록은 익명 창 종류로 적힌다", async () => {
    const { registry, experience } = setup({
      getTrust: () => ({ reach: "owner-only", trust: "deferred-owner" }),
      requestApproval: undefined,
      persistent: [{ site: "a.com", domain: false, window: "anonymous" }],
    });
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    expect(experience.visits.map((v) => v.visit.window)).toEqual(["anonymous"]);
  });
});

describe("사이트가 거절한 화면 (T-2007)", () => {
  const COPY = MODEL_COPY.results.browser;
  const refused = (status: number) => COPY.refused.replace("{{status}}", String(status));
  const unclear = (status: number) => COPY.refusedUnclear.replace("{{status}}", String(status));
  const NOTICES = (status: number) => ({ refused: refused(status), unclear: unclear(status), captcha: COPY.captcha, deniedInWords: COPY.deniedInWords });
  const DENIED: PageSpec = { ...PAGE, title: "막힘", text: "Forbidden" };

  type Seen = { out: string; outcomes: unknown[]; notices: string[]; ctx: ReturnType<typeof setup> };
  async function open(page: PageSpec, input: Record<string, unknown> = {}, over: Parameters<typeof setup>[0] = {}): Promise<Seen> {
    const ctx = setup({ ...over, page });
    const out = String(await ctx.registry.executeTool("browser_open", { url: "https://a.com/", ...input }));
    const notices = Object.entries(NOTICES(page.status ?? 0)).filter(([, text]) => out.includes(text)).map(([name]) => name);
    return { out, notices, outcomes: ctx.experience.visits.map((v) => v.visit.outcome), ctx };
  }
  const withoutNotice = (out: string) => out.split("\n").slice(0, -1).join("\n");

  it.each([403, 429])("R1·R2 표지 글 없는 %i 화면은 차단으로 알리고 기록하며, 페이지 글은 그대로 남는다", async (status) => {
    const seen = await open({ ...DENIED, status });
    expect(seen.notices).toEqual(["refused"]);
    expect(withoutNotice(seen.out)).toBe((await open({ ...DENIED, status: 200 })).out);
    const blocked = { kind: "blocked", signal: `http-${String(status)}` };
    expect(seen.outcomes).toEqual([blocked]);
    expect(String(await seen.ctx.registry.executeTool("browser_read", {}))).toContain(refused(status));
    expect(seen.ctx.experience.visits.map((v) => v.visit.outcome)).toEqual([blocked, blocked]);
  });

  it("R3 로그인한 창의 403 은 차단이라고 하지 않고 기록하지 않는다", async () => {
    const seen = await open({ ...DENIED, status: 403 }, { window: "logged-in" });
    expect(seen.notices).toEqual(["unclear"]);
    expect(seen.outcomes).toEqual([]);
    expect(withoutNotice(seen.out)).toBe((await open({ ...DENIED, status: 200 }, { window: "logged-in" })).out);
  });

  it.each([
    ["403 + 로그인 칸", { status: 403, elements: [{ n: 1, kind: "input:password", label: "비밀번호" }] }],
    ["403 + 로그인 링크", { status: 403, elements: [{ n: 1, kind: "link", label: "로그인", href: "https://a.com/login" }] }],
    ["401", { status: 401 }],
  ])("R4 %s 은 차단이라고 하지 않고 기록하지 않는다", async (_name, over) => {
    const seen = await open({ ...DENIED, ...over });
    expect(seen.notices).toEqual(["unclear"]);
    expect(seen.outcomes).toEqual([]);
  });

  it("R5 본문이 정상으로 나온 403 은 안내 없이 읽힘이다", async () => {
    const seen = await open({ ...DENIED, text: "가".repeat(5_001), status: 403 });
    expect(seen.notices).toEqual([]);
    expect(seen.outcomes).toEqual([{ kind: "worked" }]);
  });

  it.each([200, undefined, 404, 500])("R6 상태 %s 은 지금처럼 안내 없이 읽힘이다", async (status) => {
    const seen = await open({ ...DENIED, ...(status !== undefined ? { status } : {}) });
    expect(seen.notices).toEqual([]);
    expect(seen.out).not.toContain("HTTP");
    expect(seen.outcomes).toEqual([{ kind: "worked" }]);
  });

  it("R7 로봇 확인 화면은 403 이어도 CAPTCHA 안내 하나뿐이다", async () => {
    const seen = await open({ ...DENIED, text: "solve the recaptcha", status: 403 });
    expect(seen.notices).toEqual(["captcha"]);
    expect(seen.outcomes).toEqual([{ kind: "blocked", signal: "recaptcha" }]);
  });

  it("R8 누른 뒤 열린 403 화면도 알리되 기록하지 않는다", async () => {
    const { registry, experience, cdp } = setup();
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    answerPage(cdp(), { ...DENIED, status: 403 });
    const sessionId = cdp().sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
    cdp().handlers.set("Input.dispatchMouseEvent", async (params) => {
      if (params["type"] === "mouseReleased") cdp().emit({ method: "Page.frameNavigated", params: { frame: { id: "F", url: PAGE.url } }, sessionId });
      return {};
    });
    expect(String(await registry.executeTool("browser_click", { element: 1 }))).toContain(refused(403));
    expect(experience.visits).toHaveLength(1);
  });

  it("R9 기록이 실패하거나 던져도 결과 글은 같고 경고에 페이지 글이 없다", async () => {
    const expected = (await open({ ...DENIED, status: 403 })).out;
    const fail = recorder(() => ({ ok: false, reason: "io" }));
    const boom = recorder(() => {
      throw new Error("boom");
    });
    for (const experience of [fail, boom]) {
      const seen = await open({ ...DENIED, status: 403 }, {}, { experience });
      expect(seen.out).toBe(expected);
      const warnings = seen.ctx.logger.snapshot().filter((e) => e.event === "browser.site_record_failed");
      expect(warnings).toHaveLength(1);
      expect(JSON.stringify(warnings[0])).not.toContain("Forbidden");
    }
  });

  it("PM-30 R10 예약 실행의 막힘도 익명 창으로 적힌다", async () => {
    const seen = await open({ ...DENIED, status: 403 }, {}, {
      getTrust: () => ({ reach: "owner-only", trust: "deferred-owner" }),
      requestApproval: undefined,
      persistent: [{ site: "a.com", domain: false, window: "anonymous" }],
    });
    expect(seen.notices).toEqual(["refused"]);
    expect(seen.ctx.experience.visits.map((v) => v.visit)).toEqual([{ site: "a.com", window: "anonymous", outcome: { kind: "blocked", signal: "http-403" } }]);
  });

  it("R11·R12 Access Denied 글은 어느 화면에서도 CAPTCHA 안내가 아니다 (T-2015)", async () => {
    const page = { ...DENIED, text: "Access Denied" };
    const own = await open({ ...page, status: 403 }, { window: "logged-in" });
    expect([own.notices, own.outcomes]).toEqual([["unclear"], []]);
    const anonymous = await open({ ...page, status: 403 });
    expect([anonymous.notices, anonymous.outcomes]).toEqual([["refused"], [{ kind: "blocked", signal: "http-403" }]]);
    const ok = await open({ ...page, status: 200 });
    expect([ok.notices, ok.outcomes]).toEqual([["deniedInWords"], []]);
  });

  describe("본문이 빈 거절 — Chrome 이 열기를 실패로 답한다", () => {
    const EMPTY = "net::ERR_HTTP_RESPONSE_CODE_FAILURE";
    const failed = (error: string) => COPY.openFailed.replace("{{detail}}", error);
    const ERROR_PAGE: PageSpec = { title: "a.com", url: "chrome-error://chromewebdata/", text: "오류 화면 글", navigateError: EMPTY };

    it.each([403, 429])("E1·E7 %i 는 실패 문장에 차단 안내를 더하고, 연 사이트로 기록한다", async (status) => {
      const seen = await open({ ...ERROR_PAGE, status });
      expect(seen.out).toBe(`${failed(EMPTY)}\n${refused(status)}`);
      expect(seen.ctx.experience.visits.map((v) => v.visit)).toEqual([{ site: "a.com", window: "anonymous", outcome: { kind: "blocked", signal: `http-${String(status)}` } }]);
    });

    it("E2 로그인한 창의 403 과 401 은 차단이라고 하지 않고 기록하지 않는다", async () => {
      const own = await open({ ...ERROR_PAGE, status: 403 }, { window: "logged-in" });
      const login = await open({ ...ERROR_PAGE, status: 401 });
      expect([own.out, login.out]).toEqual([`${failed(EMPTY)}\n${unclear(403)}`, `${failed(EMPTY)}\n${unclear(401)}`]);
      expect([...own.outcomes, ...login.outcomes]).toEqual([]);
    });

    it.each([
      ["E3 500", { status: 500 }],
      ["E4 상태 없음", {}],
      ["E4 읽기 실패", { status: 403, unreadable: true }],
      ["E6 이름 못 찾음", { status: 403, navigateError: "net::ERR_NAME_NOT_RESOLVED" }],
      ["E6 이동 취소", { status: 403, navigateError: "net::ERR_ABORTED" }],
    ])("%s — 지금 문장 그대로, 기록 없음", async (_name, over) => {
      const page: PageSpec = { ...ERROR_PAGE, ...over };
      const seen = await open(page);
      expect(seen.out).toBe(failed(page.navigateError!));
      expect(seen.outcomes).toEqual([]);
    });

    it.each([
      { text: "Access Denied" },
      { text: "solve the recaptcha" },
      { text: "가".repeat(5_001) },
      { elements: [{ n: 1, kind: "input:password", label: "비밀번호" }, { n: 2, kind: "link", label: "로그인", href: "https://a.com/login" }] },
    ])("E5 Chrome 오류 화면의 글·요소는 판정에도 결과에도 쓰지 않는다 — %#", async (over) => {
      const seen = await open({ ...ERROR_PAGE, status: 403, ...over });
      expect(seen.out).toBe(`${failed(EMPTY)}\n${refused(403)}`);
      expect(seen.outcomes).toEqual([{ kind: "blocked", signal: "http-403" }]);
    });
  });

  describe("짧은 maxChars", () => {
    const cut = COPY.textCut.replace("{{maxChars}}", "500");

    it.each([
      ["L1", "가".repeat(6_000)],
      ["L5 공백으로 시작", `${" \n".repeat(50)}${"가".repeat(6_000)}`],
    ])("%s 긴 정상 본문의 403 은 잘라 보여도 차단이 아니다", async (_name, text) => {
      const seen = await open({ ...DENIED, text, status: 403 }, { maxChars: 500 });
      expect(seen.notices).toEqual([]);
      expect(seen.outcomes).toEqual([{ kind: "worked" }]);
      expect(seen.out).toContain(`\n${text.slice(0, 500)}\n${cut}\n`);
    });

    it("L2 짧은 403 은 잘라 보여도 차단이다", async () => {
      const seen = await open({ ...DENIED, text: "가".repeat(600), status: 403 }, { maxChars: 500 });
      expect(seen.notices).toEqual(["refused"]);
      expect(seen.out).toContain(`\n${"가".repeat(500)}\n${cut}\n`);
    });

    it("L3 200 화면의 글은 지금처럼 maxChars 에서 잘린다", async () => {
      const seen = await open({ ...DENIED, text: "가".repeat(6_000), status: 200 }, { maxChars: 500 });
      expect(seen.out.split("\n").slice(3, 5)).toEqual(["가".repeat(500), cut]);
    });
  });
});
