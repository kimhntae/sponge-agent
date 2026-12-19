// T-1237 — a run that ends failed/aborted counts toward the failure streak and widens the interval; completed clears it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { buildCronSessionKey } from "../../../src/app/cron/session-key.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const MIN = 60_000;
const PROJECT = "news";
const JOB_ID = "cron:collect";
const RUN_KEY = buildCronSessionKey(PROJECT, JOB_ID);

let dataDir: string;
type Submitted = { sessionKey: string; onAccepted?: () => void };

function makeHarness(endsAt: "late" | "early" = "late", errorKind?: string) {
  const logger = new InMemoryStructuredLogger();
  let scheduler: CronScheduler | undefined;
  const submit = vi.fn((p: Submitted) => {
    p.onAccepted?.();
    if (endsAt === "early") scheduler?.settleRun(p.sessionKey, "failed", "provider down", undefined, errorKind);
  });
  scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    jobStore: new FileCronJobStore({ dataDir, logger }),
  });
  return { scheduler, submit, logger };
}

const job = (): CronJob => ({
  id: JOB_ID,
  name: "수집",
  enabled: true,
  schedule: { kind: "every", everyMs: MIN },
  message: "collect",
  sessionKey: `project:${PROJECT}:cli:main`,
});

async function fireNext(scheduler: CronScheduler): Promise<void> {
  const next = scheduler.getState(JOB_ID)?.nextRunAtMs;
  if (next === undefined) throw new Error("no next run");
  await vi.advanceTimersByTimeAsync(next - Date.now() + 1);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 12, 9, 0, 0));
  dataDir = makeTempDir("sponge-cron-streak-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — run 실패 연속 수 (T-1237)", () => {
  it("T-1237 끝난 run 이 failed 면 연속 실패가 오르고 다음 회차가 백오프만큼 밀린다", async () => {
    const { scheduler } = makeHarness();
    scheduler.addJob(job());
    await fireNext(scheduler);
    const before = scheduler.getState(JOB_ID)!;
    expect(before.consecutiveErrors).toBe(0);
    scheduler.settleRun(RUN_KEY, "failed", "provider down");
    const after = scheduler.getState(JOB_ID)!;
    expect(after.consecutiveErrors).toBe(1);
    expect(after.nextRunAtMs).toBeGreaterThanOrEqual(Date.now() + 30_000);
    scheduler.stop();
  });

  it("T-1237 연속 실패는 간격을 계속 벌리고 aborted 도 센다", async () => {
    const { scheduler } = makeHarness();
    scheduler.addJob(job());
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "failed");
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "aborted", "timeout");
    const st = scheduler.getState(JOB_ID)!;
    expect(st.consecutiveErrors).toBe(2);
    expect(st.nextRunAtMs).toBeGreaterThanOrEqual(Date.now() + 60_000);
    scheduler.stop();
  });

  it("T-1237 completed 면 연속 실패가 0 으로 돌아온다", async () => {
    const { scheduler } = makeHarness();
    scheduler.addJob(job());
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "failed");
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "completed", "ok");
    expect(scheduler.getState(JOB_ID)!.consecutiveErrors).toBe(0);
    scheduler.stop();
  });

  it("T-1549 E5 배달을 잃은 completed 도 연속 실패를 0 으로 돌리고 백오프를 붙이지 않는다", async () => {
    const { scheduler } = makeHarness();
    scheduler.addJob(job());
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "failed");
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "failed");
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "completed", "ok", "lost");
    const st = scheduler.getState(JOB_ID)!;
    expect(st.consecutiveErrors).toBe(0);
    expect(st.nextRunAtMs).toBeLessThanOrEqual(Date.now() + MIN);
    scheduler.stop();
  });

  it("T-1237 제출 접수만으로는 연속 실패가 지워지지 않는다", async () => {
    const { scheduler } = makeHarness();
    scheduler.addJob(job());
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "failed");
    await fireNext(scheduler);
    expect(scheduler.getState(JOB_ID)!.consecutiveErrors).toBe(1);
    scheduler.stop();
  });

  it("T-1237 run 이 bookkeeping 보다 먼저 끝나도 실패가 세어진다", async () => {
    const { scheduler } = makeHarness("early");
    scheduler.addJob(job());
    await fireNext(scheduler);
    const st = scheduler.getState(JOB_ID)!;
    expect(st.consecutiveErrors).toBe(1);
    expect(st.nextRunAtMs).toBeGreaterThanOrEqual(Date.now() + 30_000);
    scheduler.stop();
  });
});

describe("CronScheduler — 실패 종류 (T-1973)", () => {
  const backoffs = (logger: InMemoryStructuredLogger) => logger.snapshot().filter((l) => l.event === "cron.job.backoff");

  async function endOnce(endsAt: "late" | "early", errorKind: string | undefined) {
    const { scheduler, logger } = makeHarness(endsAt, errorKind);
    scheduler.addJob(job());
    await fireNext(scheduler);
    if (endsAt === "late") scheduler.settleRun(RUN_KEY, "failed", "provider down", undefined, errorKind);
    return { scheduler, logger };
  }

  it.each(["late", "early"] as const)("S1·S2 끝난 종류가 applyEnding 까지 닿아 backoff 로그에 남는다 (%s)", async (endsAt) => {
    const { scheduler, logger } = await endOnce(endsAt, "network");
    expect(backoffs(logger)).toHaveLength(1);
    expect(backoffs(logger)[0]).toMatchObject({ errorKind: "network", consecutiveErrors: 1 });
    scheduler.stop();
  });

  it("S3 다음 회차에 앞 회차의 종류가 남지 않는다", async () => {
    const { scheduler, logger } = await endOnce("late", "network");
    await fireNext(scheduler);
    scheduler.settleRun(RUN_KEY, "failed", "provider down");
    expect(backoffs(logger)).toHaveLength(2);
    expect(backoffs(logger)[1]).not.toHaveProperty("errorKind");
    scheduler.stop();
  });

  it.each(["late", "early"] as const)("S4 종류는 연속 실패 수와 다음 회차를 바꾸지 않고 파일에 남지 않는다 (%s)", async (endsAt) => {
    const start = Date.now();
    const plain = await endOnce(endsAt, undefined);
    const expected = { ...plain.scheduler.getState(JOB_ID)! };
    plain.scheduler.stop();
    vi.setSystemTime(start);
    cleanupDir(dataDir);
    dataDir = makeTempDir("sponge-cron-streak-");
    const network = await endOnce(endsAt, "network");
    const state = network.scheduler.getState(JOB_ID)!;
    expect(state.nextRunAtMs).toBe(expected.nextRunAtMs);
    expect(state.consecutiveErrors).toBe(expected.consecutiveErrors);
    const files = readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(readFileSync(join(file.parentPath, file.name), "utf-8")).not.toContain("errorKind");
    network.scheduler.stop();
  });
});
