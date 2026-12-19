// T-310 — CronScheduler: nameAuto 가 저장·복원·listJobs·updateJob 을 통과한다.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const JOB_ID = "cron:j1";
const KEY = "project:alpha:cli:main";

const job = (over: Partial<CronJob> = {}): CronJob => ({
  id: JOB_ID,
  name: "브리핑",
  enabled: true,
  schedule: { kind: "cron", expr: "0 * * * *" },
  message: "OLD",
  sessionKey: KEY,
  origin: { channelType: "cli", sessionKey: KEY },
  ...over,
});

let dataDir: string;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 26, 9, 0, 0));
  dataDir = makeTempDir("sponge-cron-name-auto-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

function fresh() {
  const logger = new InMemoryStructuredLogger();
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit: vi.fn() } as never,
    logger,
    onActivity: () => undefined,
    onJobRemoved: vi.fn(),
    jobStore: new FileCronJobStore({ dataDir, logger: new InMemoryStructuredLogger() }),
  });
  scheduler.start([]);
  return { scheduler, find: () => scheduler.listJobs().find((j) => j.id === JOB_ID) };
}

describe("CronScheduler — nameAuto (T-310)", () => {
  it("C10 addJob 의 nameAuto 가 저장·복원·listJobs 에 같은 값으로 남는다", () => {
    const first = fresh();
    first.scheduler.addJob(job({ nameAuto: true }));
    expect(first.find()?.nameAuto).toBe(true);
    first.scheduler.stop();
    const second = fresh();
    expect(second.find()?.nameAuto).toBe(true);
    second.scheduler.stop();
  });

  it("C11 updateJob 의 name·nameAuto 가 저장·복원 뒤에도 남는다", () => {
    const first = fresh();
    first.scheduler.addJob(job({ nameAuto: false }));
    expect(first.scheduler.updateJob(JOB_ID, { name: "새 이름", nameAuto: true }).ok).toBe(true);
    first.scheduler.stop();
    const second = fresh();
    expect(second.find()).toMatchObject({ name: "새 이름", nameAuto: true });
    second.scheduler.stop();
  });

  it("C12 옛 예약(칸 없음)은 다른 칸만 고쳐도 nameAuto 가 생기지 않는다", () => {
    const first = fresh();
    first.scheduler.addJob(job());
    expect(first.scheduler.updateJob(JOB_ID, { message: "NEW" }).ok).toBe(true);
    first.scheduler.stop();
    const second = fresh();
    expect(second.find()).not.toHaveProperty("nameAuto");
    second.scheduler.stop();
  });
});
