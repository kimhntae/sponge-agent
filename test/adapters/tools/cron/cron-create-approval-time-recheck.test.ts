// cron_create 의 등록 직전 지난 시각 재검사 (T-178) — 승인 창을 기다리는 사이 1회 예약 시각이 지나면
// 등록하지 않고 해석 시점 거부와 같은 timePassed 결과를 돌려준다. 반복 예약은 해당 없음.
// (A6 `every` 생략 — cron_create 의 등록 일정 타입은 `cron`·`at` 둘뿐이라 `every` 입력이 없다. P4 도 같은 이유로 `cron` 만 본다.)
import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import { recheckOneShotTime, toCronRegistrationSchedule } from "../../../../src/adapters/tools/cron/schedule.js";
import type { CronRegistrar, CronRegistrationEntry } from "../../../../src/contracts/cron/registrar.js";
import type { CronDryRunPort } from "../../../../src/contracts/cron/dry-run.js";
import type { ApprovalAnswer, ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { noRobots } from "../../../helpers/passing-dry-run.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

const SIGNAL = new AbortController().signal;
const T0 = Date.parse("2026-10-25T07:38:00Z");
const EVENT = "cron.tool.time_passed_before_register";

type Setup = {
  answer?: ApprovalAnswer;
  noApproval?: boolean;
  noDryRun?: boolean;
  /** Clock value the approval callback moves to before answering. */
  moveClockTo?: number;
  /** Clock values returned by successive `now()` calls (the last repeats) — for paths with no window. */
  clockSeq?: number[];
};

function setup(over: Setup = {}) {
  const logger = new InMemoryStructuredLogger();
  let clock = T0;
  let calls = 0;
  const now = () => {
    if (over.clockSeq) {
      const v = over.clockSeq[Math.min(calls, over.clockSeq.length - 1)]!;
      calls += 1;
      return new Date(v);
    }
    return new Date(clock);
  };
  const addJob = vi.fn<CronRegistrar["addJob"]>(() => ({ ok: true }));
  const registrar: CronRegistrar = {
    addJob,
    updateJob: () => ({ ok: false, reason: "not-found" }) as const,
    holdOneShot: () => () => {},
    removeJob: vi.fn(() => ({ ok: true }) as const),
    listJobs: vi.fn<(sessionKey?: string) => CronRegistrationEntry[]>(() => []),
  };
  const request = vi.fn(async (_req: ApprovalRequest): Promise<ApprovalAnswer> => {
    if (over.moveClockTo !== undefined) clock = over.moveClockTo;
    return over.answer ?? "once";
  });
  const dryRun = vi.fn<CronDryRunPort["inspect"]>(async () => ({
    ok: true,
    blockedTools: [{ tool: "bash", reasons: ["policy"] }],
    unavailableTools: [],
    readsExternalContent: false,
    writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false,
    
  }));
  const notice = vi.fn();
  const registry = createCronToolRegistry({
    locale: "ko",
    registrar,
    getSessionKey: () => "project:daily:cli:main",
    getOrigin: () => ({ channelType: "cli", sessionKey: "project:daily:cli:main" }),
    now,
    logger,
    getNotice: () => notice,
    ...(over.noDryRun ? {} : { dryRun: { checkRobots: noRobots, inspect: dryRun } }),
    ...(over.noApproval ? {} : { requestApproval: request }),
  });
  const create = async (input: Record<string, unknown>) => String(await registry.executeTool("cron_create", input, SIGNAL));
  const createFail = async (input: Record<string, unknown>): Promise<string> => {
    try {
      await registry.executeTool("cron_create", input, SIGNAL);
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error("expected throw");
  };
  const events = (name: string) => logger.snapshot().filter((e) => e.event === name);
  return { create, createFail, addJob, request, dryRun, notice, events };
}

const iso = (ms: number) => new Date(ms).toISOString();
/** What parsing alone would answer for this input at `nowMs` — the refusal the recheck must match. */
const parseRefusal = (when: string, nowMs: number): string => {
  const r = toCronRegistrationSchedule(when, undefined, () => new Date(nowMs));
  if (r.ok) throw new Error("expected a parse-time refusal");
  return `❌ Scheduling failed: ${r.error}`;
};

describe("recheckOneShotTime", () => {
  const T = Date.parse("2026-10-25T07:40:57Z");

  it("P1 지난 at → 해석 시점 ISO 거부와 같은 timePassed 문구", () => {
    const out = recheckOneShotTime({ kind: "at", at: iso(T) }, T + 1);
    const parsed = toCronRegistrationSchedule(iso(T), undefined, () => new Date(T + 1));
    expect(parsed.ok).toBe(false);
    expect(out).toBe(parsed.ok ? undefined : parsed.error);
    expect(out).toContain("already passed");
  });

  it("P2 at == now (경계) → 거부", () => {
    expect(recheckOneShotTime({ kind: "at", at: iso(T) }, T)).toEqual(expect.any(String));
  });

  it("P3 미래 at → undefined", () => {
    expect(recheckOneShotTime({ kind: "at", at: iso(T) }, T - 1)).toBeUndefined();
  });

  it("P4 반복 cron 은 시계가 아무리 멀어도 undefined", () => {
    expect(recheckOneShotTime({ kind: "cron", expr: "0 9 * * *" }, Date.parse("2099-01-01T00:00:00Z"))).toBeUndefined();
  });
});

describe("cron_create — 승인 대기 중 1회 예약 시각이 지나면 등록하지 않는다", () => {
  const at = T0 + 60_000;

  it("A1 ISO 1회 예약, 승인 창 안에서 시계가 at 을 지남 → 등록 0건·timePassed·점검 0회·warn 1건", async () => {
    const t = setup({ moveClockTo: T0 + 120_000 });
    const out = await t.createFail({ when: iso(at), prompt: "회의 알림" });
    expect(t.request).toHaveBeenCalledTimes(1);
    expect(t.addJob).not.toHaveBeenCalled();
    expect(out).toBe(parseRefusal(iso(at), T0 + 120_000));
    expect(t.dryRun).not.toHaveBeenCalled();
    expect(out).not.toContain("pre-check");
    expect(t.notice).not.toHaveBeenCalled();
    const ev = t.events(EVENT);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.level).toBe("warn");
  });

  it("A2 cron 식 1회 예약, 다음 발생을 지남 → 다음 발생으로 재계산하지 않고 거부", async () => {
    // "39 7 * * *" from 07:38Z → next occurrence 07:39Z today (process TZ may differ, so compute it).
    const parsed = toCronRegistrationSchedule("39 7 * * *", false, () => new Date(T0));
    if (!parsed.ok || parsed.schedule.kind !== "at") throw new Error("setup");
    const next = Date.parse(parsed.schedule.at);
    const t = setup({ moveClockTo: next + 1_000 });
    const out = await t.createFail({ when: "39 7 * * *", prompt: "한 번만", recurring: false });
    expect(t.addJob).not.toHaveBeenCalled();
    expect(out.startsWith("❌ Scheduling failed:")).toBe(true);
    expect(out).toContain("already passed");
    expect(out).toContain(iso(next));
    expect(t.events(EVENT)).toHaveLength(1);
  });

  it("A3a 사전 점검 포트 없음(창 없음) — 시계가 at 을 지나 있으면 거부, 승인 요청 0회", async () => {
    const t = setup({ noDryRun: true, clockSeq: [T0, at + 1] });
    const out = await t.createFail({ when: iso(at), prompt: "회의 알림" });
    expect(t.request).not.toHaveBeenCalled();
    expect(t.addJob).not.toHaveBeenCalled();
    expect(out).toBe(parseRefusal(iso(at), at + 1));
    expect(t.events(EVENT)).toHaveLength(1);
  });

  it("A3b 승인 포트 없음(점검 포트는 있음) — 같은 시계면 거부", async () => {
    const t = setup({ noApproval: true, clockSeq: [T0, at + 1] });
    const out = await t.createFail({ when: iso(at), prompt: "회의 알림" });
    expect(t.request).not.toHaveBeenCalled();
    expect(t.addJob).not.toHaveBeenCalled();
    expect(t.dryRun).not.toHaveBeenCalled();
    expect(out).toBe(parseRefusal(iso(at), at + 1));
    expect(t.events(EVENT)).toHaveLength(1);
  });

  it("A4 시계가 움직였지만 at 앞 → 입력 그대로 등록", async () => {
    const t = setup({ moveClockTo: at - 1_000 });
    const out = await t.create({ when: iso(at), prompt: "회의 알림" });
    expect(t.addJob).toHaveBeenCalledTimes(1);
    expect(t.addJob.mock.calls[0]![0].schedule).toEqual({ kind: "at", at: iso(at) });
    expect(out).toContain("✅");
    expect(t.events(EVENT)).toHaveLength(0);
  });

  it("A5 반복 cron 은 승인 대기 중 하루가 지나도 등록", async () => {
    const t = setup({ moveClockTo: T0 + 86_400_000 });
    const out = await t.create({ when: "0 9 * * *", prompt: "요약해줘" });
    expect(t.addJob).toHaveBeenCalledTimes(1);
    expect(out).toContain("✅");
    expect(t.events(EVENT)).toHaveLength(0);
  });

  it("A7 점검을 거부한 답(등록 뒤 점검 경로)도 시각이 지났으면 등록 0건·점검 0회", async () => {
    const t = setup({ answer: "deny", moveClockTo: T0 + 120_000 });
    const out = await t.createFail({ when: iso(at), prompt: "회의 알림" });
    expect(t.addJob).not.toHaveBeenCalled();
    expect(t.dryRun).not.toHaveBeenCalled();
    expect(out).toBe(parseRefusal(iso(at), T0 + 120_000));
    expect(out).not.toMatch(/blocked|project/i);
    expect(t.notice).not.toHaveBeenCalled();
  });
});
