// 승인 창에 실리는 일정 줄(T-158) — 사용자 창은 현지 시각, 모델이 읽는 결과는 그대로 영어 ISO 다.
import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import { buildScheduleLine } from "../../../../src/adapters/tools/cron/schedule-line.js";
import type { CronRegistrar, CronRegistrationEntry } from "../../../../src/contracts/cron/registrar.js";
import type { CronDryRunPort } from "../../../../src/contracts/cron/dry-run.js";
import type { ApprovalAnswer, ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import type { Locale } from "../../../../src/contracts/config/locale.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { noRobots } from "../../../helpers/passing-dry-run.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

const SIGNAL = new AbortController().signal;
const FIXED_NOW = new Date("2026-10-16T12:00:00Z");
const AT = "2026-10-22T06:50:00.000Z";

function setup(over: { locale?: Locale; timeZone?: string } = {}) {
  const registrar: CronRegistrar = {
    addJob: vi.fn<CronRegistrar["addJob"]>(() => ({ ok: true })),
    updateJob: () => ({ ok: false, reason: "not-found" }) as const,
    holdOneShot: () => () => {},
    removeJob: vi.fn(() => ({ ok: true }) as const),
    listJobs: vi.fn<(sessionKey?: string) => CronRegistrationEntry[]>(() => []),
  };
  const requests: ApprovalRequest[] = [];
  const requestApproval = vi.fn(async (req: ApprovalRequest): Promise<ApprovalAnswer> => {
    requests.push(req);
    return "once";
  });
  const dryRun = vi.fn<CronDryRunPort["inspect"]>(async () => ({
    ok: true,
    blockedTools: [],
    unavailableTools: [],
    readsExternalContent: false,
    writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false,
    
  }));
  const registry = createCronToolRegistry({
    locale: over.locale ?? "ko",
    registrar,
    getSessionKey: () => "project:daily:cli:main",
    getOrigin: () => ({ channelType: "cli", sessionKey: "project:daily:cli:main" }),
    now: () => FIXED_NOW,
    dryRun: { checkRobots: noRobots, inspect: dryRun },
    requestApproval,
    ...(over.timeZone !== undefined ? { timeZone: over.timeZone } : {}),
  });
  const create = async (input: Record<string, unknown>) => String(await registry.executeTool("cron_create", input, SIGNAL));
  return { create, requests };
}

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/;

describe("cron_create — 승인 창의 일정 줄", () => {
  it("C1 승인 요청의 일정은 현지 시각으로 쓴 한 줄이고 ISO 원문이 없다", async () => {
    const { create, requests } = setup({ timeZone: "Asia/Seoul" });
    await create({ when: AT, prompt: "알람" });
    const schedule = (requests[0]?.kind === "cron" ? requests[0].cron.schedule : undefined) ?? "";
    expect(schedule).toBe(
      buildScheduleLine({ schedule: { kind: "at", at: AT }, nextRunAtMs: Date.parse(AT), locale: "ko", timeZone: "Asia/Seoul" }),
    );
    expect(schedule).toContain("2026-10-22 15:50 (Asia/Seoul)");
    expect(schedule).not.toMatch(ISO);
  });

  it("C2 모델이 읽는 결과는 영어이고 다음 실행 시각은 현지 날짜·요일·오프셋이다 (T-193)", async () => {
    const { create } = setup({ timeZone: "Asia/Seoul" });
    const result = await create({ when: AT, prompt: "알람" });
    expect(result).toContain("✅ Scheduled");
    expect(result).toContain("next run: 2026-10-22 (Thu) 15:50 UTC+09:00");
    expect(result).not.toContain("T06:50");
    expect(result).not.toMatch(/[가-힣]/);
    expect(result).not.toContain("(Asia/Seoul)");
  });

  it("C3 시간대를 주입하지 않아도 등록되고 일정 줄에 시각이 있다", async () => {
    const { create, requests } = setup();
    const result = await create({ when: AT, prompt: "알람" });
    expect(result).toContain("✅ Scheduled");
    expect((requests[0]?.kind === "cron" ? requests[0].cron.schedule : undefined)).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} \(.+\)/);
  });

  it("C4 en 로케일이면 일정 줄에 한글이 없다", async () => {
    const { create, requests } = setup({ locale: "en", timeZone: "Asia/Seoul" });
    await create({ when: AT, prompt: "alarm" });
    const schedule = (requests[0]?.kind === "cron" ? requests[0].cron.schedule : undefined) ?? "";
    expect(schedule).toContain("2026-10-22 15:50 (Asia/Seoul)");
    expect(schedule).not.toMatch(/[가-힣]/);
  });
});
