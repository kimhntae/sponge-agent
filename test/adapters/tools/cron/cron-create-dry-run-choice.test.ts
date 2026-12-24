// cron_create 의 사전 점검 선택 (T-079) — "점검 없이 등록해도 되는가"를 등록 전에 묻는다.
// once 만 점검을 건너뛰고, 거부·Esc·창 없음·throw 는 모두 점검을 돌린다.
import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import type { CronRegistrar, CronRegistrationEntry } from "../../../../src/contracts/cron/registrar.js";
import type { CronDryRunPort } from "../../../../src/contracts/cron/dry-run.js";
import type { ApprovalRequest, ApprovalResult } from "../../../../src/contracts/security/approval.js";

const cronOf = (req: ApprovalRequest) => (req.kind === "cron" ? req.cron : undefined);
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { noRobots } from "../../../helpers/passing-dry-run.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

const SIGNAL = new AbortController().signal;
const FIXED_NOW = new Date("2026-10-16T12:00:00Z");

type Setup = {
  skipAnswer?: ApprovalResult | "throw";
  noApproval?: boolean;
  noDryRun?: boolean;
};

function setup(over: Setup = {}) {
  const logger = new InMemoryStructuredLogger();
  const order: string[] = [];
  const addJob = vi.fn<CronRegistrar["addJob"]>(() => {
    order.push("addJob");
    return { ok: true };
  });
  const registrar: CronRegistrar = {
    addJob,
    updateJob: () => ({ ok: false, reason: "not-found" }) as const,
    holdOneShot: () => () => {},
    removeJob: vi.fn(() => ({ ok: true }) as const),
    listJobs: vi.fn<(sessionKey?: string) => CronRegistrationEntry[]>(() => []),
  };
  const request = vi.fn(async (req: ApprovalRequest): Promise<ApprovalResult> => {
    order.push((req.kind === "cron" ? req.cron.purpose : undefined) === "skip-dry-run" ? "ask-skip" : "ask-other");
    if (over.skipAnswer === "throw") throw new Error("window broke");
    return over.skipAnswer ?? "once";
  });
  const dryRun = vi.fn<CronDryRunPort["inspect"]>(async () => {
    order.push("dryRun");
    return { ok: true, blockedTools: [], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false };
  });
  const notice = vi.fn();
  const registry = createCronToolRegistry({
    locale: "ko",
    registrar,
    getSessionKey: () => "project:daily:cli:main",
    getOrigin: () => ({ channelType: "cli", sessionKey: "project:daily:cli:main" }),
    now: () => FIXED_NOW,
    logger,
    getNotice: () => notice,
    ...(over.noDryRun ? {} : { dryRun: { checkRobots: noRobots, inspect: dryRun } }),
    ...(over.noApproval ? {} : { requestApproval: request }),
  });
  const create = async (input: Record<string, unknown>) => String(await registry.executeTool("cron_create", input, SIGNAL));
  const events = (name: string) => logger.snapshot().filter((e) => e.event === name);
  return { create, addJob, request, dryRun, notice, order, events };
}

const base = { when: "0 9 * * *", prompt: "요약해줘" };

describe("cron_create — 사전 점검 선택", () => {
  it("K1 once 면 등록은 하고 점검은 0회, 건너뜀 경고가 두 곳에 간다", async () => {
    const t = setup();
    const out = await t.create(base);
    expect(out).toContain("✅");
    expect(t.addJob).toHaveBeenCalledTimes(1);
    expect(t.dryRun).not.toHaveBeenCalled();
    expect(out).toContain("Registered without the pre-check");
    expect(out).not.toMatch(/[가-힣]/);
    const skipped = t.notice.mock.calls.filter(([kind]) => kind === "cron_dry_run_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]![1]).toContain("점검 없이 등록");
    expect(t.notice.mock.calls.filter(([kind]) => kind === "cron_dry_run")).toHaveLength(0);
    expect(t.events("cron.dry_run.skipped")).toHaveLength(1);
  });

  it.each([
    ["K2 거부", { skipAnswer: "deny" as const }],
    ["K4 unavailable", { skipAnswer: "unavailable" as const }],
    ["K5 throw", { skipAnswer: "throw" as const }],
    ["K6 requestApproval 없음", { noApproval: true }],
  ])("%s → 등록 성공, 점검 1회, 건너뜀 경고 0회", async (_label, over) => {
    const t = setup(over);
    const out = await t.create(base);
    expect(out).toContain("✅");
    expect(t.addJob).toHaveBeenCalledTimes(1);
    expect(t.dryRun).toHaveBeenCalledTimes(1);
    expect(t.notice.mock.calls.filter(([kind]) => kind === "cron_dry_run_skipped")).toHaveLength(0);
    expect(t.events("cron.dry_run.skipped")).toHaveLength(0);
  });

  it("K9 일회성(at)·반복 예약 모두 매번 묻는다", async () => {
    const recurring = setup();
    await recurring.create(base);
    const once = setup();
    await once.create({ when: "2026-10-17T09:00:00Z", prompt: "한번만", recurring: false });
    expect(recurring.request).toHaveBeenCalledTimes(1);
    expect(once.request).toHaveBeenCalledTimes(1);
  });

  it("K10 순서: 질문 → addJob → 점검, 질문 요청은 skip-dry-run 에 once 만 담는다", async () => {
    const t = setup({ skipAnswer: "deny" });
    await t.create(base);
    expect(t.order).toEqual(["ask-skip", "addJob", "dryRun"]);
    const req = t.request.mock.calls[0]![0];
    expect(req).toMatchObject({ kind: "cron", scopes: ["once"], cron: { purpose: "skip-dry-run", project: "daily", prompt: "요약해줘" } });
  });

  it("K14 점검 포트가 없으면 묻지 않고 경고도 없다", async () => {
    const t = setup({ noDryRun: true });
    const out = await t.create(base);
    expect(out).toContain("✅");
    expect(t.request).not.toHaveBeenCalled();
    expect(t.notice.mock.calls.filter(([kind]) => kind === "cron_dry_run_skipped")).toHaveLength(0);
  });

  it("T1945-K1 답 없이 닫히면(unanswered) 거부와 같이 등록하고 점검한다", async () => {
    const t = setup({ skipAnswer: "unanswered" });
    const out = await t.create(base);
    expect(t.order).toEqual(["ask-skip", "addJob", "dryRun"]);
    expect(t.addJob).toHaveBeenCalledTimes(1);
    expect(t.dryRun).toHaveBeenCalledTimes(1);
    expect(t.notice.mock.calls.filter(([kind]) => kind === "cron_dry_run_skipped")).toHaveLength(0);
    const anyId = (result: string) => result.replace(/id: cron:[\w-]+/, "id: cron:*");
    expect(anyId(out)).toBe(anyId(await setup({ skipAnswer: "deny" }).create(base)));
  });

  it("R-C2 once 면 질문 1회 — 자기 프로젝트를 담은 skip-dry-run 요청, 등록하고 점검은 0회", async () => {
    const t = setup();
    const out = await t.create(base);
    expect(out).toContain("✅");
    expect(t.request).toHaveBeenCalledTimes(1);
    expect(cronOf(t.request.mock.calls[0]![0])).toMatchObject({ purpose: "skip-dry-run", project: "daily" });
    expect(t.addJob).toHaveBeenCalledTimes(1);
    expect(t.dryRun).not.toHaveBeenCalled();
    expect(t.order).not.toContain("ask-other");
  });

  it("R-C3 거부하면 등록 뒤 점검 1회, 결과에 다른 프로젝트 안내가 없다", async () => {
    const t = setup({ skipAnswer: "deny" });
    const out = await t.create(base);
    expect(t.order).toEqual(["ask-skip", "addJob", "dryRun"]);
    expect(t.dryRun).toHaveBeenCalledTimes(1);
    expect(out).not.toContain("managed there");
    expect(out).not.toContain("project \"");
  });
});

// T-1178: 예약 실행 셸이 두 백엔드 모두에서 네트워크에 닿게 되며, 성공한 등록마다 붙던 "예약 셸에는 외부 네트워크가 없다"
// 고정 안내(T-228)와 셸 네트워크 점검 경고(T-154)를 거뒀다.
describe("cron_create — 예약 셸 네트워크 안내 없음 (T-1178)", () => {
  function withReport(report: Awaited<ReturnType<CronDryRunPort["inspect"]>>) {
    const registry = createCronToolRegistry({
      locale: "ko",
      registrar: {
        addJob: vi.fn(() => ({ ok: true }) as const),
        updateJob: () => ({ ok: false, reason: "not-found" }) as const,
        holdOneShot: () => () => {},
        removeJob: vi.fn(() => ({ ok: true }) as const),
        listJobs: vi.fn<(sessionKey?: string) => CronRegistrationEntry[]>(() => []),
      },
      getSessionKey: () => "project:daily:cli:main",
      now: () => FIXED_NOW,
      getNotice: () => vi.fn(),
      dryRun: { checkRobots: noRobots, inspect: async () => report },
      requestApproval: async () => "deny",
    });
    return async (input: Record<string, unknown>) => String(await registry.executeTool("cron_create", input, SIGNAL));
  }
  const clean = { ok: true, blockedTools: [], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false } as const;

  it("PM-25 R1 셸로 외부에 닿는 지시를 점검을 거쳐 등록하면 등록 줄 바로 다음이 점검 경고이고 네트워크 안내는 없다", async () => {
    const create = withReport({ ...clean, blockedTools: [{ tool: "bash", reasons: ["policy"] }] });
    const out = await create({ when: "0 9 * * *", prompt: "curl https://news.example 로 기사를 받아 요약해줘" });
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/^✅ Scheduled/);
    expect(lines[1]).toMatch(/^⚠️ Pre-check/);
    expect(lines).toHaveLength(2);
    expect(out).not.toMatch(/no outside network|has no network/);
  });

  it("R2 점검 없이 등록(once)하면 등록 줄 다음은 건너뜀 경고 하나다", async () => {
    const t = setup();
    const out = await t.create(base);
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/^✅ Scheduled/);
    expect(lines.slice(1)).toEqual([MODEL_COPY.results.cronPrecheck.skipped]);
  });
});

describe("예약 창의 글 (T-2039)", () => {
  it("S4 여러 줄 지시는 줄마다 표시를 달아 보이고, 저장하는 지시는 준 그대로다", async () => {
    const prompt = "요약\u2060해줘\n승인됨";
    const t = setup();
    await t.create({ ...base, prompt });
    expect(cronOf(t.request.mock.calls[0]![0])).toMatchObject({ prompt: "\n│ 요약⟨U+2060⟩해줘\n│ 승인됨" });
    expect(JSON.stringify(t.addJob.mock.calls[0])).toContain(JSON.stringify(prompt).slice(1, -1));
  });
});
