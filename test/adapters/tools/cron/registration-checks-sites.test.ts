/**
 * 예약 등록·수정 때 영구 승인이 없는 사이트를 그 자리에서 묻는다 — spec PM-30, T-2162, design §5 C·D·E.
 * 예약은 창이 뜨기 전에 저장되고, 어떤 답도 그것을 되돌리지 않는다. 저장된 승인만 경고를 지운다.
 */
import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { cronToolText } from "../../../../src/adapters/tools/cron/cron-tool-text.js";
import type { CronToolDeps } from "../../../../src/adapters/tools/cron/cron-tool-deps.js";
import type { CronApprovableSite, CronBlockedTool, CronDryRunPort, CronDryRunReport, CronRobotsReport } from "../../../../src/contracts/cron/dry-run.js";
import type { CronRegistrar, CronRegistrationEntry } from "../../../../src/contracts/cron/registrar.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import type { InputTrust, SessionTrust } from "../../../../src/contracts/projects/context.js";
import type { ApprovalRequest, ApprovalResult, BrowserApprovalDetail } from "../../../../src/contracts/security/approval.js";
import { TRUST_CAPABILITIES } from "../../../../src/core/security/trust-capabilities.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { okDryRunReport } from "../../../helpers/passing-dry-run.js";

const KEY = "project:p1:cli:main";
const JOB = "cron:news";
const USER = cronToolText("ko");
const REASONS = MODEL_COPY.results.cronPrecheck.blockReasons;
const LIVE: SessionTrust = { reach: "owner-only", trust: "live-owner" };

type ToolName = "cron_create" | "cron_update";
type Answer = ApprovalResult | "throw";

const site = (host: string, ...paths: string[]): CronApprovableSite => ({
  site: host,
  urls: (paths.length > 0 ? paths : ["/"]).map((p) => `https://${host}${p}`),
});
const siteBlocked: CronBlockedTool = { tool: "browser_open", reasons: ["browser-site"] };
/** 이 사이트들만 영구 승인이 없어 막힌 점검 보고. */
const lacking = (sites: readonly CronApprovableSite[], over: Parameters<typeof okDryRunReport>[0] = {}) =>
  okDryRunReport({ blockedTools: [siteBlocked], approvableSites: sites, ...over });

type Over = {
  report?: CronDryRunReport;
  answers?: readonly Answer[];
  save?: (target: { site: string; domain: boolean }) => boolean | "throw";
  robots?: (urls: readonly string[]) => CronRobotsReport;
  getTrust?: (() => SessionTrust) | null;
  noApproval?: true;
  noStore?: true;
  /** 창이 뜰 때·점검이 끝날 때 부른다. */
  onSiteAsk?: (nth: number) => void;
  onInspect?: () => void;
  skipCheck?: true;
  signal?: AbortSignal;
};

function setup(over: Over = {}) {
  const jobs = new Map<string, CronRegistrationEntry>([
    [JOB, { id: JOB, name: "뉴스", sessionKey: KEY, prompt: "옛 지시", schedule: { kind: "cron", expr: "0 9 * * *" }, nextRunAtMs: 0 }],
  ]);
  /** 일어난 순서 — 저장·창·승인 기록·robots. */
  const order: string[] = [];
  const removeJob = vi.fn<CronRegistrar["removeJob"]>(() => ({ ok: true }));
  const registrar: CronRegistrar = {
    addJob: (job) => {
      order.push("job");
      jobs.set(job.id, { id: job.id, name: job.name, sessionKey: job.sessionKey, prompt: job.message, schedule: job.schedule, nextRunAtMs: 0 });
      return { ok: true };
    },
    updateJob: (id, patch) => {
      order.push("job");
      const next = { ...jobs.get(id)!, prompt: patch.message ?? "" };
      jobs.set(id, next);
      return { ok: true, entry: next };
    },
    holdOneShot: () => () => {},
    removeJob,
    listJobs: () => [...jobs.values()],
  };
  const windows: ApprovalRequest[] = [];
  const requestApproval = vi.fn(async (request: ApprovalRequest): Promise<ApprovalResult> => {
    if (request.kind === "cron") return over.skipCheck ? "once" : "deny";
    windows.push(request);
    order.push("ask");
    over.onSiteAsk?.(windows.length);
    const answer = over.answers?.[windows.length - 1] ?? "deny";
    if (answer === "throw") throw new Error("window broke");
    return answer;
  });
  const saves: Array<{ site: string; domain: boolean }> = [];
  const approveSiteAlways: NonNullable<CronToolDeps["approveSiteAlways"]> = (target) => {
    saves.push({ ...target });
    order.push(`save:${target.site}`);
    const outcome = over.save?.(target) ?? true;
    if (outcome === "throw") throw new Error("disk gone");
    return { ok: outcome };
  };
  const inspect = vi.fn<CronDryRunPort["inspect"]>(async () => {
    over.onInspect?.();
    return over.report ?? okDryRunReport();
  });
  const checkRobots = vi.fn<CronDryRunPort["checkRobots"]>(async (urls) => {
    order.push("robots");
    return over.robots?.(urls) ?? { robotsDisallowed: [], robotsUnchecked: [] };
  });
  const notice = vi.fn();
  const getTrust = over.getTrust === null ? undefined : (over.getTrust ?? (() => LIVE));
  const registry = new CompositeToolRegistry(
    createCronTools({
      locale: "ko",
      registrar,
      getSessionKey: () => KEY,
      now: () => new Date("2026-12-22T00:00:00Z"),
      timeZone: "Asia/Seoul",
      logger: new InMemoryStructuredLogger(),
      getNotice: () => notice,
      dryRun: { inspect, checkRobots },
      ...(getTrust ? { getTrust } : {}),
      ...(over.noApproval ? {} : { requestApproval }),
      ...(over.noStore ? {} : { approveSiteAlways }),
    }),
  );
  /** 도구를 부른다. `out` 은 모델이 읽는 글, `user` 는 사용자 경고. 예약이 저장돼 있고 지워지지 않았음을 늘 본다. */
  const call = async (tool: ToolName) => {
    const input = tool === "cron_create" ? { when: "0 9 * * *", prompt: "매물 확인" } : { id: JOB, prompt: "매물 확인" };
    const out = String(await registry.executeTool(tool, input, over.signal ?? new AbortController().signal));
    expect(out.startsWith("✅")).toBe(true);
    expect([...jobs.values()].some((job) => job.prompt === "매물 확인")).toBe(true);
    expect(removeJob).not.toHaveBeenCalled();
    const user = String(notice.mock.calls.find(([kind]) => kind === "cron_dry_run")?.[1] ?? "");
    return { out, user };
  };
  return { call, windows, saves, order, inspect, checkRobots, notice };
}

const browserOf = (request: ApprovalRequest | undefined): BrowserApprovalDetail => {
  if (request?.kind !== "browser") throw new Error("expected a browser window");
  return request.browser;
};
const siteWarning = USER.blocked(`browser_open — ${USER.blockReasons["browser-site"]}`);

describe.each<ToolName>(["cron_create", "cron_update"])("%s — 영구 승인이 없는 사이트를 묻는다 (T-2162)", (tool) => {
  it("PM-30 C1 예약을 저장한 뒤 사이트 하나에 창 하나 — 익명 창·예약용·부른 도구 이름", async () => {
    const h = setup({ report: lacking([site("land.example.com")]) });
    await h.call(tool);
    expect(h.windows).toHaveLength(1);
    expect(h.windows[0]).toMatchObject({ kind: "browser", mode: "read", toolName: tool });
    expect(browserOf(h.windows[0])).toMatchObject({ site: "land.example.com", window: "anonymous", purpose: "schedule" });
    expect(h.order.slice(0, 2)).toEqual(["job", "ask"]);
  });

  it("PM-30 C2 도메인 후보가 있으면 선택지는 영구·영구 도메인뿐이다", async () => {
    const h = setup({ report: lacking([site("land.example.com")]) });
    await h.call(tool);
    expect(h.windows[0]?.scopes).toEqual(["persistent", "persistent-domain"]);
    expect(browserOf(h.windows[0]).domain).toBe("example.com");
  });

  it("PM-30 C3 후보가 없으면 영구 하나뿐이고 도메인 칸이 없다", async () => {
    const h = setup({ report: lacking([site("me.github.io")]) });
    await h.call(tool);
    expect(h.windows[0]?.scopes).toEqual(["persistent"]);
    expect("domain" in browserOf(h.windows[0])).toBe(false);
  });

  it("PM-30 PM-26 C4 도메인 전체는 고른 때만 넓어진다 — 고르면 뒤 사이트를 덮고, 영구만 고르면 다시 묻는다", async () => {
    const sites = [site("a.example.com"), site("b.example.com")];
    const wide = setup({ report: lacking(sites), answers: ["persistent-domain"] });
    const { user } = await wide.call(tool);
    expect(wide.windows).toHaveLength(1);
    expect(wide.saves).toEqual([{ site: "example.com", domain: true }]);
    expect(user).toBe(USER.sitesApproved("a.example.com, b.example.com"));
    const narrow = setup({ report: lacking(sites), answers: ["persistent", "persistent"] });
    await narrow.call(tool);
    expect(narrow.windows).toHaveLength(2);
    expect(narrow.saves).toEqual([
      { site: "a.example.com", domain: false },
      { site: "b.example.com", domain: false },
    ]);
  });

  it("PM-30 C5 모두 허용하면 막힘 경고가 사라지고 '뒤 단계는 확인 못 함'이 남는다 — 점검은 한 번", async () => {
    const h = setup({ report: lacking([site("a.example.com")]), answers: ["persistent"] });
    const { out, user } = await h.call(tool);
    expect(user).toBe(USER.sitesApproved("a.example.com"));
    expect(user).toContain("그 뒤 단계는 확인하지 못했습니다");
    expect(out).toContain("the steps after that were not checked");
    expect(out).not.toContain(REASONS["browser-site"]);
    expect(h.inspect).toHaveBeenCalledTimes(1);
  });

  it("PM-30 C6 승인이 못 푸는 막힘은 그대로 남는다 — 다른 주소·로그인한 창·다른 도구", async () => {
    const sites = [site("a.example.com")];
    const userOf = async (over: Parameters<typeof okDryRunReport>[0]) =>
      (await setup({ report: lacking(sites, over), answers: ["persistent"] }).call(tool)).user;
    expect(await userOf({ otherSiteBlocked: true })).toBe([siteWarning, USER.sitesApproved("a.example.com")].join("\n"));
    expect(await userOf({ blockedTools: [{ tool: "browser_open", reasons: ["browser-site", "browser-logged-in"] }] })).toBe(
      [USER.blocked(`browser_open — ${USER.blockReasons["browser-logged-in"]}`), USER.sitesApproved("a.example.com")].join("\n"),
    );
    expect(await userOf({ blockedTools: [{ tool: "bash", reasons: ["policy"] }, siteBlocked] })).toBe(
      [USER.blocked(`bash — ${USER.blockReasons.policy}`), USER.sitesApproved("a.example.com")].join("\n"),
    );
  });

  it("PM-30 C7 하나를 거부해도 다음 사이트를 묻고, 허용한 것만 저장한다 — 막힘 경고는 남는다", async () => {
    const h = setup({ report: lacking([site("a.example.com"), site("b.example.com")]), answers: ["deny", "persistent"] });
    const { user } = await h.call(tool);
    expect(h.windows).toHaveLength(2);
    expect(h.saves).toEqual([{ site: "b.example.com", domain: false }]);
    expect(user).toBe([siteWarning, USER.sitesApproved("b.example.com")].join("\n"));
  });

  it.each<Answer>(["unanswered", "unavailable", "throw"])("PM-30 PM-11 C8 첫 창이 %s 이면 거기서 그친다", async (answer) => {
    const h = setup({ report: lacking([site("a.example.com"), site("b.test"), site("c.test")]), answers: [answer] });
    const { user } = await h.call(tool);
    expect(h.windows).toHaveLength(1);
    expect(h.saves).toEqual([]);
    expect(user).toBe(siteWarning);
  });

  it("PM-30 C9 하나를 허용한 뒤 답이 없으면 허용한 것은 남고 나머지는 묻지 않는다", async () => {
    const h = setup({ report: lacking([site("a.test"), site("b.test"), site("c.test")]), answers: ["persistent", "unanswered"] });
    const { user } = await h.call(tool);
    expect(h.windows).toHaveLength(2);
    expect(h.saves).toEqual([{ site: "a.test", domain: false }]);
    expect(user).toBe([siteWarning, USER.sitesApproved("a.test")].join("\n"));
  });

  it("PM-30 C10 실행이 멈추면 더 묻지 않는다 — 점검 중에 멈추면 0번, 첫 창 뒤면 1번", async () => {
    const report = lacking([site("a.test"), site("b.test")]);
    const before = new AbortController();
    const none = setup({ report, signal: before.signal, onInspect: () => before.abort() });
    await none.call(tool);
    expect(none.windows).toHaveLength(0);
    const during = new AbortController();
    const one = setup({ report, signal: during.signal, onSiteAsk: () => during.abort() });
    await one.call(tool);
    expect(one.windows).toHaveLength(1);
  });

  it.each([
    ["실패를 돌려줌", false],
    ["던짐", "throw"],
  ] as const)("PM-30 C11 허용했는데 저장이 안 되면(%s) 승인했다고 말하지 않는다", async (_label, outcome) => {
    const h = setup({ report: lacking([site("a.test")]), answers: ["persistent"], save: () => outcome });
    const { out, user } = await h.call(tool);
    expect(user).toBe([siteWarning, USER.sitesUnsaved("a.test")].join("\n"));
    expect(out).toContain("could not be saved");
    expect(out).not.toContain("the user just approved");
    expect(h.checkRobots).not.toHaveBeenCalled();
  });

  it("PM-30 C12 저장하지 못한 도메인 승인은 뒤 사이트를 덮지 않는다 — 묻는다", async () => {
    const h = setup({
      report: lacking([site("a.example.com"), site("b.example.com")]),
      answers: ["persistent-domain", "deny"],
      save: () => false,
    });
    await h.call(tool);
    expect(h.windows.map((w) => browserOf(w).site)).toEqual(["a.example.com", "b.example.com"]);
  });

  it("PM-30 C13 저장된 것과 못 한 것을 두 문장이 각자 말한다", async () => {
    const h = setup({
      report: lacking([site("a.test"), site("b.test")]),
      answers: ["persistent", "persistent"],
      save: (target) => target.site === "a.test",
    });
    const { user } = await h.call(tool);
    expect(user).toBe([siteWarning, USER.sitesApproved("a.test"), USER.sitesUnsaved("b.test")].join("\n"));
  });
});

describe("제시하지 않은 답과 거부 뒤의 글 (T-2162)", () => {
  it.each<[ApprovalResult, string]>([
    ["once", "a.example.com"],
    ["session", "a.example.com"],
    ["session-domain", "a.example.com"],
    ["persistent-domain", "me.github.io"],
  ])("PM-30 C14 %s 답은 허용이 아니다 (%s)", async (answer, host) => {
    const h = setup({ report: lacking([site(host)]), answers: [answer] });
    const { user } = await h.call("cron_create");
    expect(h.windows).toHaveLength(1);
    expect(h.saves).toEqual([]);
    expect(user).toBe(siteWarning);
  });

  it("PM-30 C15 모두 거부하면 묻지 않은 세션과 같은 글이다", async () => {
    const report = lacking([site("a.test"), site("b.test")], { robotsUnchecked: ["https://c.test/"] });
    const denied = await setup({ report }).call("cron_update");
    const notAsked = await setup({ report, getTrust: null }).call("cron_update");
    expect(denied).toEqual(notAsked);
  });
});

describe("허용한 주소의 robots.txt (T-2162)", () => {
  const a = site("a.test", "/1", "/2");

  it("PM-30 D1 허용하고 저장한 사이트의 주소만, 저장한 뒤에 확인한다", async () => {
    const h = setup({ report: lacking([a, site("b.test")]), answers: ["persistent", "deny"] });
    await h.call("cron_create");
    expect(h.checkRobots.mock.calls).toEqual([[a.urls]]);
    expect(h.order.indexOf("robots")).toBeGreaterThan(h.order.indexOf("save:a.test"));
  });

  it("PM-30 D2·D3 막힌 주소는 점검에서 찾은 것과 한 문장에, 중복 없이", async () => {
    const h = setup({
      report: lacking([a], { robotsDisallowed: ["https://c.test/", a.urls[0]!] }),
      answers: ["persistent"],
      robots: (urls) => ({ robotsDisallowed: urls, robotsUnchecked: [] }),
    });
    const { user } = await h.call("cron_create");
    expect(user).toBe(
      [USER.sitesApproved("a.test"), USER.robotsDisallowed(["https://c.test/", ...a.urls].join(", "))].join("\n"),
    );
  });

  it("PM-30 D4 확인하지 못했거나 포트가 던지면 '확인 못 함'이고 등록은 성공이다", async () => {
    const unchecked = [USER.sitesApproved("a.test"), USER.robotsUnchecked(a.urls.join(", "))].join("\n");
    const told = setup({ report: lacking([a]), answers: ["persistent"], robots: (urls) => ({ robotsDisallowed: [], robotsUnchecked: urls }) });
    expect((await told.call("cron_create")).user).toBe(unchecked);
    const threw = setup({
      report: lacking([a]),
      answers: ["persistent"],
      robots: () => {
        throw new Error("boom");
      },
    });
    expect((await threw.call("cron_create")).user).toBe(unchecked);
  });

  it("PM-30 D5 허용한 사이트가 없으면 확인할 주소가 나가지 않는다", async () => {
    const h = setup({ report: lacking([a]) });
    await h.call("cron_create");
    expect(h.checkRobots).not.toHaveBeenCalled();
  });
});

describe("묻지 않는 경우 (T-2162)", () => {
  const expectNotAsked = (h: ReturnType<typeof setup>) => {
    expect(h.windows).toHaveLength(0);
    expect(h.saves).toEqual([]);
  };
  const cannotGrant = (Object.keys(TRUST_CAPABILITIES) as InputTrust[]).filter((trust) => !TRUST_CAPABILITIES[trust].persistentGrant);

  it("영구 승인을 줄 수 없는 신뢰가 표에 있다", () => expect(cannotGrant.length).toBeGreaterThan(0));

  it.each(cannotGrant)("PM-30 PM-26 E1 %s 세션에서는 묻지 않고 지금 경고를 낸다", async (trust) => {
    const h = setup({
      report: lacking([site("a.test")]),
      answers: ["persistent"],
      getTrust: () => ({ reach: trust === "third-party" ? "third-party" : "owner-only", trust }),
    });
    expect((await h.call("cron_create")).user).toBe(siteWarning);
    expectNotAsked(h);
  });

  it.each<[string, Over]>([
    ["신뢰를 모름", { getTrust: null }],
    ["창구 없음", { noApproval: true }],
    ["승인 저장소 없음", { noStore: true }],
  ])("PM-30 PM-11 E2 %s — 묻지 않고 지금 경고", async (_label, over) => {
    const h = setup({ report: lacking([site("a.test")]), answers: ["persistent"], ...over });
    expect((await h.call("cron_create")).user).toBe(siteWarning);
    expectNotAsked(h);
  });

  it("PM-30 PM-28 E3 로그인한 창·안쪽 주소만 막히면 묻지 않는다", async () => {
    const loggedIn = setup({ report: okDryRunReport({ blockedTools: [{ tool: "browser_open", reasons: ["browser-logged-in"] }] }) });
    expect((await loggedIn.call("cron_create")).user).toBe(USER.blocked(`browser_open — ${USER.blockReasons["browser-logged-in"]}`));
    expectNotAsked(loggedIn);
    const inner = setup({ report: okDryRunReport({ blockedTools: [siteBlocked], otherSiteBlocked: true }) });
    expect((await inner.call("cron_create")).user).toBe(siteWarning);
    expectNotAsked(inner);
  });

  it("PM-30 E4 막힌 것이 없으면 창도 새 문장도 없다", async () => {
    const h = setup();
    expect((await h.call("cron_create")).user).toBe("");
    expectNotAsked(h);
  });

  it("PM-30 E5 점검을 건너뛰었거나 끝내지 못하면 묻지 않는다", async () => {
    const skipped = setup({ report: lacking([site("a.test")]), skipCheck: true });
    await skipped.call("cron_create");
    expectNotAsked(skipped);
    expect(skipped.inspect).not.toHaveBeenCalled();
    const failed = setup({ report: { ok: false, reason: "x" } });
    expect((await failed.call("cron_create")).user).toBe(USER.checkFailed);
    expectNotAsked(failed);
    const late = setup({ report: { ok: false, reason: "x", timedOut: true } });
    expect((await late.call("cron_create")).user).toBe(USER.checkTimedOut);
    expectNotAsked(late);
  });

  it("PM-30 E7 신뢰는 도구를 만든 때가 아니라 부른 때의 값이다", async () => {
    let trust: SessionTrust = LIVE;
    const h = setup({ report: lacking([site("a.test")]), getTrust: () => trust });
    trust = { reach: "third-party", trust: "third-party" };
    await h.call("cron_create");
    expectNotAsked(h);
    trust = LIVE;
    await h.call("cron_update");
    expect(h.windows).toHaveLength(1);
  });
});
