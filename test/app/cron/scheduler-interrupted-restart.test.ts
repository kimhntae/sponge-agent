// T-1220 — a run accepted but never settled (the Gateway stopped mid-run) is not fired again at the next start;
// the owner is told once that it may have been cut off. Pass bar: run 20261112_cron-run-reliability design §5 IR-*.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler, type CronMissedAtOptions } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { buildCronSessionKey } from "../../../src/app/cron/session-key.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const PROJECT = "mail";
const ORIGIN = { channelType: "cli", sessionKey: `project:${PROJECT}:cli:main` } as const;
const AT_ID = "cron:send";
const REC_ID = "cron:hourly";
const AT_TEXT = "2026-11-12T10:00:00";
const CUT_OFF = "재시작되어 끊겼을 수 있습니다";

let dataDir: string;

type Submitted = { sessionKey: string; onAccepted?: () => void };

function makeScheduler(options: CronMissedAtOptions = {}) {
  const logger = new InMemoryStructuredLogger();
  const submit = vi.fn((p: Submitted) => p.onAccepted?.());
  const lastRunStore = new FileCronLastRunStore({ dataDir, logger });
  const jobStore = new FileCronJobStore({ dataDir, logger });
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    jobStore,
    lastRunStore,
    ...options,
  } as never);
  return { scheduler, submit, logger, lastRunStore, jobStore };
}

const atJob = (over: Partial<CronJob> = {}): CronJob => ({
  id: AT_ID,
  name: "메일 보내기",
  enabled: true,
  schedule: { kind: "at", at: AT_TEXT },
  message: "메일을 보내줘",
  sessionKey: ORIGIN.sessionKey,
  origin: ORIGIN,
  ...over,
});

const hourlyJob = (over: Partial<CronJob> = {}): CronJob => ({
  id: REC_ID,
  name: "매시 점검",
  enabled: true,
  schedule: { kind: "every", everyMs: HOUR, anchorMs: new Date(2026, 10, 12, 9, 0, 0).getTime() },
  message: "점검해줘",
  sessionKey: ORIGIN.sessionKey,
  origin: ORIGIN,
  ...over,
});

async function fireNext(scheduler: CronScheduler, jobId: string): Promise<number> {
  const next = scheduler.getState(jobId)?.nextRunAtMs;
  if (next === undefined) throw new Error("no next run");
  await vi.advanceTimersByTimeAsync(next - Date.now() + 1);
  return next;
}

/** The previous process: adds `job`, lets its next occurrence be accepted, and stops without a settle. */
async function cutOffMidRun(job: CronJob): Promise<number> {
  const { scheduler } = makeScheduler();
  scheduler.addJob(job);
  const firedAt = await fireNext(scheduler, job.id);
  scheduler.stop();
  return firedAt;
}

/** The next process: started a little later, with a notifier attached like the assembly does. */
function restart(options: CronMissedAtOptions = {}, at = new Date(2026, 10, 12, 10, 5, 0)) {
  vi.setSystemTime(at);
  const harness = makeScheduler(options);
  harness.scheduler.start([]);
  const notify = vi.fn(async (_target: unknown, _text: string) => {});
  harness.scheduler.setMissedRunNotifier(notify);
  return { ...harness, notify };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 12, 9, 30, 0));
  dataDir = makeTempDir("sponge-cron-interrupted-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — 접수 기록 (T-1220)", () => {
  it("T-1220 IR-L1 반복 예약이 접수되면 파일에 started 와 그 회차 시작 시각이 남는다", async () => {
    const { scheduler, lastRunStore } = makeScheduler();
    scheduler.addJob(hourlyJob());
    const firedAt = await fireNext(scheduler, REC_ID);
    expect(lastRunStore.read(PROJECT, REC_ID)).toEqual({ firedAtMs: firedAt, outcome: "started" });
    scheduler.stop();
  });

  it("T-1220 IR-L2 settle 하면 끝난 결과로 덮어쓴다", async () => {
    const { scheduler, lastRunStore } = makeScheduler();
    scheduler.addJob(hourlyJob());
    const firedAt = await fireNext(scheduler, REC_ID);
    scheduler.settleRun(buildCronSessionKey(PROJECT, REC_ID), "failed", "provider down");
    expect(lastRunStore.read(PROJECT, REC_ID)).toEqual({ firedAtMs: firedAt, outcome: "failed", firstLine: "provider down" });
    scheduler.stop();
  });

  it("T-1220 IR-L3 1회성은 접수 직후 started, settle 뒤 예약과 기록이 모두 없다", async () => {
    const { scheduler, lastRunStore, jobStore } = makeScheduler();
    scheduler.addJob(atJob());
    await fireNext(scheduler, AT_ID);
    expect(lastRunStore.read(PROJECT, AT_ID)?.outcome).toBe("started");
    scheduler.settleRun(buildCronSessionKey(PROJECT, AT_ID), "completed", "보냈다");
    expect(lastRunStore.read(PROJECT, AT_ID)).toBeUndefined();
    expect(scheduler.listJobs().find((j) => j.id === AT_ID)).toBeUndefined();
    const loaded = jobStore.load();
    expect(loaded.ok && loaded.jobs.some((j) => j.id === AT_ID)).toBe(false);
    scheduler.stop();
  });

  it("T-1220 IR-L4 진행 중에도 메모리 lastRun 은 마지막으로 끝난 run 그대로다", async () => {
    const { scheduler } = makeScheduler();
    scheduler.addJob(hourlyJob());
    const firstAt = await fireNext(scheduler, REC_ID);
    scheduler.settleRun(buildCronSessionKey(PROJECT, REC_ID), "completed", "첫 회차");
    await fireNext(scheduler, REC_ID);
    const listed = scheduler.listJobs().find((j) => j.id === REC_ID);
    expect(listed?.lastRun).toEqual({ firedAtMs: firstAt, outcome: "completed", firstLine: "첫 회차" });
    expect(scheduler.jobSnapshotsFor(PROJECT).find((s) => s.jobId === REC_ID)?.running).toBe(true);
    scheduler.stop();
  });
});

describe("CronScheduler — 끊긴 1회성 예약을 다시 실행하지 않는다 (T-1220)", () => {
  it("T-1220 IR-A1·N1·O1 정책 run 에서도 발화하지 않고, 예약을 지우고, 만든 대화로 한 번 알린다", async () => {
    await cutOffMidRun(atJob());
    const { scheduler, submit, notify, logger, jobStore, lastRunStore } = restart();
    await vi.advanceTimersByTimeAsync(5 * MIN);

    expect(submit).not.toHaveBeenCalled();
    expect(scheduler.getState(AT_ID)).toBeUndefined();
    const loaded = jobStore.load();
    expect(loaded.ok && loaded.jobs.length).toBe(0);
    expect(lastRunStore.read(PROJECT, AT_ID)).toBeUndefined();
    expect(lastRunStore.readMissedNoticed(PROJECT, AT_ID)).toBeUndefined();

    expect(notify).toHaveBeenCalledTimes(1);
    const [address, text] = notify.mock.calls[0]!;
    expect(address).toEqual({ kind: "origin", target: ORIGIN });
    expect(text).toContain('"메일 보내기"');
    expect(text).toContain(CUT_OFF);

    const events = logger.snapshot();
    const cut = events.filter((e) => e.event === "cron.at.interrupted_restart");
    expect(cut).toHaveLength(1);
    expect(cut[0]).toMatchObject({ level: "warn", jobId: AT_ID });
    expect(events.find((e) => e.event === "cron.persist.restored")).toMatchObject({ restored: 0 });
    scheduler.stop();
  });

  it("T-1220 IR-A2 정책 notify 여도 끊김 안내 하나만 — missedAt 안내와 겹치지 않는다", async () => {
    await cutOffMidRun(atJob());
    const { scheduler, submit, notify } = restart({ atMissedPolicy: "notify" });
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(submit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![1]).not.toContain("다운타임 중 지나갔습니다");
    expect(notify.mock.calls[0]![1]).toContain(CUT_OFF);
    scheduler.stop();
  });

  it("T-1220 IR-A3 started 가 예약 시각보다 앞이면 지난 규칙의 기록이라 지금 정책대로 복구 발화한다", async () => {
    // The job file holds the rule as it is now; the record predates it (a `cron_update` moved the time).
    const { scheduler: setup, lastRunStore } = makeScheduler();
    setup.addJob(atJob());
    setup.stop();
    lastRunStore.write(PROJECT, AT_ID, { firedAtMs: new Date(2026, 10, 12, 8, 0, 0).getTime(), outcome: "started" });

    const { scheduler, submit, notify } = restart();
    await vi.advanceTimersByTimeAsync(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("T-1220 IR-A4 origin 없는 설정 예약은 실행하지 않고 소유자 주소로 한 번만 알린다", async () => {
    const config = atJob({ origin: undefined });
    vi.setSystemTime(new Date(2026, 10, 12, 9, 59, 0));
    const first = makeScheduler();
    first.scheduler.start([config]);
    await fireNext(first.scheduler, AT_ID);
    first.scheduler.stop();

    vi.setSystemTime(new Date(2026, 10, 12, 10, 5, 0));
    const second = makeScheduler();
    second.scheduler.start([config]);
    const notify = vi.fn(async (_address: unknown, _text: string) => {});
    second.scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(second.submit).not.toHaveBeenCalled();
    expect(notify.mock.calls.filter(([a]) => (a as { kind: string }).kind === "origin")).toHaveLength(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toEqual({ kind: "owner", projectId: PROJECT });
    expect(notify.mock.calls[0]![1]).toContain(CUT_OFF);
    second.scheduler.stop();

    // The settings file brings the job back on every start; the cut-off is told once, and it never runs again.
    const third = makeScheduler();
    third.scheduler.start([config]);
    third.scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(third.submit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    third.scheduler.stop();
  });

  it("T-1220 IR-A5 아직 오지 않은 1회성은 기록도 안내도 없이 예정대로 남는다", async () => {
    const { scheduler: setup } = makeScheduler();
    setup.addJob(atJob({ schedule: { kind: "at", at: "2026-11-12T12:00:00" } }));
    setup.stop();
    const { scheduler, notify, submit } = restart();
    expect(scheduler.getState(AT_ID)?.nextRunAtMs).toBe(new Date(2026, 10, 12, 12, 0, 0).getTime());
    expect(notify).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    scheduler.stop();
  });
});

describe("CronScheduler — 끊김 안내 (T-1220)", () => {
  it("T-1220 IR-N2 같은 대화의 놓친 회차와 끊김은 한 메시지로 간다", async () => {
    // The hourly job ran (and settled) at 10:00; the one-shot was cut off at 10:00.
    const { scheduler: prev } = makeScheduler();
    prev.addJob(hourlyJob({ schedule: { kind: "every", everyMs: HOUR, anchorMs: new Date(2026, 10, 12, 10, 0, 0).getTime() } }));
    prev.addJob(atJob());
    await fireNext(prev, AT_ID);
    prev.settleRun(buildCronSessionKey(PROJECT, REC_ID), "completed", "ok");
    prev.stop();

    const { scheduler, notify } = restart({}, new Date(2026, 10, 12, 13, 30, 0));
    expect(notify).toHaveBeenCalledTimes(1);
    const text = notify.mock.calls[0]![1];
    expect(text).toContain("꺼져 있던 동안 아래 예약이 돌지 않았습니다");
    expect(text).toContain('"매시 점검"');
    expect(text).toContain('"메일 보내기"');
    expect(text).toContain(CUT_OFF);
    scheduler.stop();
  });

  it("T-1220 IR-N3·N4 반복 예약의 started 는 한 번만 알리고, 기록은 started 그대로 둔다", async () => {
    vi.setSystemTime(new Date(2026, 10, 12, 9, 59, 0));
    const firedAt = await cutOffMidRun(hourlyJob());

    const second = restart({}, new Date(2026, 10, 12, 10, 5, 0));
    expect(second.notify).toHaveBeenCalledTimes(1);
    expect(second.notify.mock.calls[0]![1]).toContain('"매시 점검"');
    expect(second.notify.mock.calls[0]![1]).toContain(CUT_OFF);
    expect(second.lastRunStore.read(PROJECT, REC_ID)).toEqual({ firedAtMs: firedAt, outcome: "started" });
    second.scheduler.stop();

    const third = restart({}, new Date(2026, 10, 12, 10, 10, 0));
    expect(third.notify).not.toHaveBeenCalled();
    third.scheduler.stop();
  });

  it("T-1220 IR-N5 알림 함수가 던져도 시작은 이어지고 예약은 다시 실행되지 않는다", async () => {
    await cutOffMidRun(atJob());
    vi.setSystemTime(new Date(2026, 10, 12, 10, 5, 0));
    const { scheduler, submit, logger } = makeScheduler();
    scheduler.start([]);
    scheduler.setMissedRunNotifier(async () => {
      throw new Error("channel down");
    });
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(submit).not.toHaveBeenCalled();
    expect(logger.snapshot().some((e) => e.event === "cron.notice.notify_failed" && e.level === "warn")).toBe(true);
    scheduler.stop();
  });
});

describe("CronScheduler — 끊긴 반복 예약의 다음 회차 (T-1220)", () => {
  it("T-1220 IR-R1·R2 다음 정규 회차는 예정대로 돌고 기록을 새로 쓴다", async () => {
    vi.setSystemTime(new Date(2026, 10, 12, 9, 59, 0));
    await cutOffMidRun(hourlyJob());

    const { scheduler, submit, lastRunStore } = restart({}, new Date(2026, 10, 12, 10, 5, 0));
    const elevenAm = new Date(2026, 10, 12, 11, 0, 0).getTime();
    expect(scheduler.getState(REC_ID)?.nextRunAtMs).toBe(elevenAm);
    expect(submit).not.toHaveBeenCalled();

    await fireNext(scheduler, REC_ID);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(lastRunStore.read(PROJECT, REC_ID)).toEqual({ firedAtMs: elevenAm, outcome: "started" });
    scheduler.settleRun(buildCronSessionKey(PROJECT, REC_ID), "completed", "ok");
    expect(lastRunStore.read(PROJECT, REC_ID)).toEqual({ firedAtMs: elevenAm, outcome: "completed", firstLine: "ok" });
    scheduler.stop();
  });
});
