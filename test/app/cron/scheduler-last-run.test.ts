// T-229 — the scheduler records how each job's last run ended, keeps it across restarts, and drops it with the job.
// Pass bar: run 20261028_cron-run-visibility design §5 LR-R1–R3, LR-E3–E4.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { buildCronSessionKey } from "../../../src/app/cron/session-key.js";
import { FileCronLastRunStore, type CronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const FIVE_MIN = 5 * 60_000;
const PROJECT = "news";
const JOB_ID = "cron:collect";
const RUN_KEY = buildCronSessionKey(PROJECT, JOB_ID);

let dataDir: string;

type Submitted = { sessionKey: string; onAccepted?: () => void };

function makeHarness(lastRunStore?: CronLastRunStore) {
  const logger = new InMemoryStructuredLogger();
  const submit = vi.fn((p: Submitted) => p.onAccepted?.());
  const store = lastRunStore ?? new FileCronLastRunStore({ dataDir, logger });
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    jobStore: new FileCronJobStore({ dataDir, logger }),
    lastRunStore: store,
  });
  return { scheduler, submit, store };
}

const job = (over: Partial<CronJob> = {}): CronJob => ({
  id: JOB_ID,
  name: "수집",
  enabled: true,
  schedule: { kind: "every", everyMs: FIVE_MIN },
  message: "collect.py 를 돌려줘",
  sessionKey: `project:${PROJECT}:cli:main`,
  ...over,
});

async function fireNext(scheduler: CronScheduler, jobId = JOB_ID): Promise<number> {
  const next = scheduler.getState(jobId)?.nextRunAtMs;
  if (next === undefined) throw new Error("no next run");
  await vi.advanceTimersByTimeAsync(next - Date.now() + 1);
  // The timer fires at `next` under fake timers, so that is the run's start time.
  return next;
}
const fileOf = () => dataLayout(dataDir).projectState(PROJECT).cronLastRunFile;
const listed = (scheduler: CronScheduler) => scheduler.listJobs().find((j) => j.id === JOB_ID);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 28, 9, 0, 0));
  dataDir = makeTempDir("sponge-cron-last-run-sched-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — 마지막 실행 (T-229)", () => {
  it("T-229 LR-E1 settle 은 발동 시각·끝난 방식·첫 줄을 기록하고 listJobs 와 파일에 보인다", async () => {
    const { scheduler, store } = makeHarness();
    scheduler.addJob(job());
    const firedAt = await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "completed", "수집 실패: URLError");
    scheduler.stop();
    const expected = { firedAtMs: firedAt, outcome: "completed", firstLine: "수집 실패: URLError" };
    expect(listed(scheduler)?.lastRun).toEqual(expected);
    expect(store.read(PROJECT, JOB_ID)).toEqual(expected);
    // The submission verdict sits in its own field, apart from how the run ended.
    expect(listed(scheduler)?.lastSubmission).toBe("ok");
  });

  it("T-229 LR-E2 failed 도 같은 자리에 기록된다", async () => {
    const { scheduler, store } = makeHarness();
    scheduler.addJob(job());
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "failed", "provider down");
    scheduler.stop();
    expect(store.read(PROJECT, JOB_ID)).toMatchObject({ outcome: "failed", firstLine: "provider down" });
  });

  it("T-229 LR-E3 같은 잡을 두 번 발동하면 기록은 두 번째 하나다", async () => {
    const { scheduler, store } = makeHarness();
    scheduler.addJob(job());
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "failed", "첫째");
    const second = await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "completed", "둘째");
    scheduler.stop();
    expect(store.read(PROJECT, JOB_ID)).toEqual({ firedAtMs: second, outcome: "completed", firstLine: "둘째" });
    const file = JSON.parse(fs.readFileSync(fileOf(), "utf-8")) as { runs: Record<string, unknown> };
    expect(Object.keys(file.runs)).toEqual([JOB_ID]);
  });

  it("T-229 LR-R1·E4 재시작한 스케줄러가 복원한 잡의 마지막 실행을 다시 보인다", async () => {
    const first = makeHarness();
    first.scheduler.addJob(job());
    const firedAt = await fireNext(first.scheduler);
    first.scheduler.settleRun(RUN_KEY, "completed", "본문 첫 줄");
    first.scheduler.stop();

    const second = makeHarness();
    second.scheduler.start([]);
    second.scheduler.stop();
    expect(listed(second.scheduler)?.lastRun).toEqual({ firedAtMs: firedAt, outcome: "completed", firstLine: "본문 첫 줄" });
    // The submission verdict is in memory only: a fresh process has none.
    expect(listed(second.scheduler)?.lastSubmission).toBeUndefined();
  });

  it("T-229 LR-R2 removeJob 은 기록을 지우고, dropProjectJobs 는 건드리지 않는다", async () => {
    const forget = vi.fn();
    const inner = new FileCronLastRunStore({ dataDir });
    const spy: CronLastRunStore = {
      read: (p, j) => inner.read(p, j),
      readState: (p, j) => inner.readState(p, j),
      write: (p, j, r) => inner.write(p, j, r),
      forget: (p, j) => {
        forget(p, j);
        inner.forget(p, j);
      },
      readMissedNoticed: (p, j) => inner.readMissedNoticed(p, j),
      writeMissedNoticed: (p, j, t) => inner.writeMissedNoticed(p, j, t),
      readNoNextRunNoticed: (p, j) => inner.readNoNextRunNoticed(p, j),
      writeNoNextRunNoticed: (p, j, n) => inner.writeNoNextRunNoticed(p, j, n),
    };
    const { scheduler } = makeHarness(spy);
    scheduler.addJob(job());
    scheduler.addJob(job({ id: "cron:other" }));
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "completed", "x");

    scheduler.dropProjectJobs(PROJECT);
    expect(forget).not.toHaveBeenCalled();
    expect(inner.read(PROJECT, JOB_ID)?.outcome).toBe("completed");

    scheduler.addJob(job());
    scheduler.removeJob(JOB_ID);
    scheduler.stop();
    expect(forget).toHaveBeenCalledExactlyOnceWith(PROJECT, JOB_ID);
    expect(inner.read(PROJECT, JOB_ID)).toBeUndefined();
    expect(listed(scheduler)).toBeUndefined();
  });

  it("T-229 LR-R3 실행 중 지운 잡의 늦은 settle 은 기록을 되살리지 않는다", async () => {
    const write = vi.fn();
    const inner = new FileCronLastRunStore({ dataDir });
    const spy: CronLastRunStore = {
      read: (p, j) => inner.read(p, j),
      readState: (p, j) => inner.readState(p, j),
      write: (p, j, r) => {
        write(p, j, r);
        inner.write(p, j, r);
      },
      forget: (p, j) => inner.forget(p, j),
      readMissedNoticed: (p, j) => inner.readMissedNoticed(p, j),
      writeMissedNoticed: (p, j, t) => inner.writeMissedNoticed(p, j, t),
      readNoNextRunNoticed: (p, j) => inner.readNoNextRunNoticed(p, j),
      writeNoNextRunNoticed: (p, j, n) => inner.writeNoNextRunNoticed(p, j, n),
    };
    const { scheduler } = makeHarness(spy);
    scheduler.addJob(job());
    await fireNext(scheduler);
    // T-1220: acceptance writes the `started` mark; what must not happen is a write after the removal.
    write.mockClear();
    scheduler.removeJob(JOB_ID);
    scheduler.settleRun(RUN_KEY, "completed", "늦은 끝");
    scheduler.stop();
    expect(write).not.toHaveBeenCalled();
    expect(fs.existsSync(fileOf()) ? (JSON.parse(fs.readFileSync(fileOf(), "utf-8")) as { runs: object }).runs : {}).not.toHaveProperty(JOB_ID);
  });

  it("T-229 LR-D 발동 조회는 받아들여진 회차의 시작 시각을 싣는다", async () => {
    const { scheduler } = makeHarness();
    scheduler.addJob(job());
    const firedAt = await fireNext(scheduler);
    scheduler.stop();
    expect(scheduler.getJobBySessionKey(RUN_KEY)?.firedAtMs).toBe(firedAt);
  });
});

describe("CronScheduler — 배달을 잃은 실행 (T-1549)", () => {
  it("T-1549 E1 completed 인데 배달이 lost 면 기록은 undelivered, 첫 줄은 그대로", async () => {
    const { scheduler, store } = makeHarness();
    scheduler.addJob(job());
    const firedAt = await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "completed", "요약 첫 줄", "lost");
    scheduler.stop();
    const expected = { firedAtMs: firedAt, outcome: "undelivered", firstLine: "요약 첫 줄" };
    expect(listed(scheduler)?.lastRun).toEqual(expected);
    expect(store.read(PROJECT, JOB_ID)).toEqual(expected);
  });

  it("T-1549 E2 배달 결과가 없으면(lost 아님) completed 그대로", async () => {
    const { scheduler, store } = makeHarness();
    scheduler.addJob(job());
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "completed", "ok", undefined);
    scheduler.stop();
    expect(store.read(PROJECT, JOB_ID)?.outcome).toBe("completed");
  });

  it.each(["failed", "aborted"] as const)("T-1549 E3 %s 는 배달이 lost 여도 그대로 적는다", async (outcome) => {
    const { scheduler, store } = makeHarness();
    scheduler.addJob(job());
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, outcome, "boom", "lost");
    scheduler.stop();
    expect(store.read(PROJECT, JOB_ID)?.outcome).toBe(outcome);
  });

  it("T-1549 E6 undelivered 기록은 재시작 뒤에도 다시 보인다", async () => {
    const first = makeHarness();
    first.scheduler.addJob(job());
    const firedAt = await fireNext(first.scheduler);
    first.scheduler.settleRun(RUN_KEY, "completed", "본문", "lost");
    first.scheduler.stop();

    const second = makeHarness();
    second.scheduler.start([]);
    second.scheduler.stop();
    expect(listed(second.scheduler)?.lastRun).toEqual({ firedAtMs: firedAt, outcome: "undelivered", firstLine: "본문" });
  });

  it("T-1549 E7 1회성 예약이 정산 대기 중 배달을 잃어도 설정 파일 예약의 기록은 undelivered", async () => {
    const { scheduler, store } = makeHarness();
    const at = new Date(Date.now() + 60_000).toISOString();
    scheduler.start([job({ schedule: { kind: "at", at } })]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.settleRun(RUN_KEY, "completed", "보냄", "lost");
    scheduler.stop();
    expect(store.read(PROJECT, JOB_ID)?.outcome).toBe("undelivered");
  });
});
