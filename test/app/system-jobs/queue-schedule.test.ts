import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nextRunAfter } from "../../../src/app/cron/schedule.js";
import { SystemJobQueue } from "../../../src/app/system-jobs/queue.js";
import { WEEKLY_MAINTENANCE_CRON } from "../../../src/app/system-jobs/jobs/distill.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import type {
  SystemJob,
  SystemJobResult,
  SystemJobRunLine,
  SystemJobState,
} from "../../../src/contracts/system-jobs/job.js";

// The queue's schedule path through the real cron evaluation. Local time zone is pinned to Seoul:
// Monday 04:00 KST is Sunday 19:00 UTC, so a day-boundary mistake shows up as a wrong answer.
let originalTz: string | undefined;
beforeAll(() => {
  originalTz = process.env.TZ;
  process.env.TZ = "Asia/Seoul";
});
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const kst = (text: string): number => Date.parse(`${text}+09:00`);
// 2026-10-19 and 2026-10-26 are Mondays.
const LAST_MONDAY_RUN = kst("2026-10-19T04:00:05");
const SLOT = kst("2026-10-26T04:00:00");

const queues: SystemJobQueue[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const queue of queues.splice(0)) queue.stop();
  vi.useRealTimers();
});

function makeReview(run: SystemJob<undefined>["run"]): SystemJob<undefined> {
  return {
    id: "structure-review",
    scope: "project",
    schedule: { kind: "cron", expr: WEEKLY_MAINTENANCE_CRON },
    needs: "none",
    timeoutMs: 10_000,
    run,
  };
}

function setup(lastRunAtMs: number | undefined, run?: SystemJob<undefined>["run"]) {
  const calls = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
  const history: SystemJobRunLine[] = [];
  let stored: Record<string, SystemJobState> =
    lastRunAtMs === undefined
      ? {}
      : { "structure-review": { lastRunAt: new Date(lastRunAtMs).toISOString(), consecutiveFailures: 0 } };
  const queue = new SystemJobQueue({
    stateStore: {
      read: () => structuredClone(stored),
      write: (_projectId, jobs) => {
        stored = structuredClone(jobs);
      },
    },
    historyStore: { append: (_projectId, line) => history.push(line) },
    executor: vi.fn<AttemptExecutor>(async () => ({})),
    nextSlotAfter: (expr, afterMs) => nextRunAfter({ kind: "cron", expr }, afterMs),
    isProjectBusy: () => false,
    isAnyBusy: () => false,
    listProjects: () => ["p"],
  });
  queues.push(queue);
  queue.register(makeReview(run ?? calls));
  return { queue, calls, history };
}

async function firstTickAt(lastRunAtMs: number, nowMs: number) {
  vi.setSystemTime(nowMs);
  const s = setup(lastRunAtMs);
  s.queue.start();
  await vi.advanceTimersByTimeAsync(0);
  return s;
}

describe("SystemJobQueue — cron 회차 판정 (R2, TZ=Asia/Seoul)", () => {
  it("지난주 월 04:00:05 에 돈 작업은 이번 주 월 04:00:30 에 due 이다", async () => {
    const { calls } = await firstTickAt(LAST_MONDAY_RUN, kst("2026-10-26T04:00:30"));
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("일 23:59 KST 에는 due 가 아니다", async () => {
    const { calls } = await firstTickAt(LAST_MONDAY_RUN, kst("2026-10-25T23:59:00"));
    expect(calls).not.toHaveBeenCalled();
  });

  it("일 20:00 KST (UTC 로는 일 11:00) 에도 due 가 아니다", async () => {
    const { calls } = await firstTickAt(LAST_MONDAY_RUN, kst("2026-10-25T20:00:00"));
    expect(calls).not.toHaveBeenCalled();
  });

  it("경계: 다음 회차 시각과 now 가 같으면 due, 1ms 전이면 due 가 아니다", async () => {
    const before = await firstTickAt(LAST_MONDAY_RUN, SLOT - 1);
    expect(before.calls).not.toHaveBeenCalled();
    before.queue.stop();

    const at = await firstTickAt(LAST_MONDAY_RUN, SLOT);
    expect(at.calls).toHaveBeenCalledTimes(1);
  });

  it("회차에서 2틱 미만 지났으면 scheduled, 2틱 이상이면 missed", async () => {
    const fresh = await firstTickAt(LAST_MONDAY_RUN, SLOT + 119_999);
    expect(fresh.history.map((l) => l.trigger)).toEqual(["scheduled"]);
    fresh.queue.stop();

    const late = await firstTickAt(LAST_MONDAY_RUN, SLOT + 120_000);
    expect(late.history.map((l) => l.trigger)).toEqual(["missed"]);
  });

  it("잠든 기기: 월 03:59 에서 수 10:00 으로 시계가 건너뛰면 다음 틱에 missed 로 한 번 돈다", async () => {
    const { calls, history } = await firstTickAt(LAST_MONDAY_RUN, kst("2026-10-26T03:59:00"));
    expect(calls).not.toHaveBeenCalled();

    vi.setSystemTime(kst("2026-10-28T10:00:00"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(history.map((l) => l.trigger)).toEqual(["missed"]);
  });
});

describe("SystemJobQueue — WM-04 주 1회", () => {
  it("WM-04 구조 점검 작업은 월 04:00 회차에 한 번 돈다", async () => {
    const { calls, history } = await firstTickAt(LAST_MONDAY_RUN, kst("2026-10-25T23:59:00"));
    expect(calls).not.toHaveBeenCalled();

    vi.setSystemTime(kst("2026-10-26T04:00:30"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(history.map((l) => l.trigger)).toEqual(["scheduled"]);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("WM-04 놓친 회차가 여러 주여도 한 번만 돈다", async () => {
    const threeWeeksAgo = kst("2026-10-05T04:00:05");
    const { calls, history } = await firstTickAt(threeWeeksAgo, kst("2026-10-26T10:00:00"));
    expect(calls).toHaveBeenCalledTimes(1);
    expect(history.map((l) => l.trigger)).toEqual(["missed"]);

    // After the record, the same week does not run again.
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(calls).toHaveBeenCalledTimes(1);
  });
});
