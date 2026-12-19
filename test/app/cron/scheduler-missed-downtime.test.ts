// T-873 — at startup the scheduler finds recurring runs that passed while the Gateway was down, tells the
// conversation that made the job once, and runs nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { buildCronSessionKey } from "../../../src/app/cron/session-key.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const HOUR = 3_600_000;
const PROJECT = "crawl";
const ORIGIN = { channelType: "cli", sessionKey: `project:${PROJECT}:cli:main` } as const;

let dataDir: string;

function makeScheduler() {
  const logger = new InMemoryStructuredLogger();
  const submit = vi.fn();
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    jobStore: new FileCronJobStore({ dataDir, logger }),
    lastRunStore: new FileCronLastRunStore({ dataDir, logger }),
  });
  return { scheduler, submit, logger };
}

const job = (id: string, name: string, over: Partial<CronJob> = {}): CronJob => ({
  id,
  name,
  enabled: true,
  schedule: { kind: "every", everyMs: 6 * HOUR },
  message: "run",
  sessionKey: ORIGIN.sessionKey,
  origin: ORIGIN,
  ...over,
});

/** A scheduler that ran `jobs` once at `ranAt`, then is stopped — what the previous process left on disk. */
async function previousProcess(jobs: CronJob[], ranAt: Date, ran: string[]): Promise<void> {
  vi.setSystemTime(ranAt);
  const { scheduler } = makeScheduler();
  for (const j of jobs) scheduler.addJob({ ...j, schedule: { kind: "every", everyMs: 6 * HOUR, anchorMs: ranAt.getTime() } });
  for (const id of ran) {
    const next = scheduler.getState(id)?.nextRunAtMs;
    if (next === undefined) throw new Error("no next run");
    await vi.advanceTimersByTimeAsync(next - Date.now() + 1);
    scheduler.settleRun(buildCronSessionKey(PROJECT, id), "completed", "ok");
  }
  scheduler.stop();
}

beforeEach(() => {
  vi.useFakeTimers();
  dataDir = makeTempDir("sponge-cron-missed-downtime-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — 꺼져 있던 동안 놓친 반복 예약 (T-873)", () => {
  it("T-873 놓친 회차가 있으면 만든 대화로 한 번 알리고, 실행은 하지 않는다", async () => {
    await previousProcess([job("cron:a", "crawl")], new Date(2026, 10, 7, 9, 0, 0), ["cron:a"]);
    vi.setSystemTime(new Date(2026, 10, 8, 12, 0, 0));
    const { scheduler, submit } = makeScheduler();
    scheduler.start([]);
    const notify = vi.fn(async () => {});
    scheduler.setMissedRunNotifier(notify);
    scheduler.stop();

    expect(notify).toHaveBeenCalledTimes(1);
    const [address, text] = notify.mock.calls[0] as unknown as [unknown, string];
    expect(address).toEqual({ kind: "origin", target: ORIGIN });
    expect(text).toContain("꺼져 있던 동안 아래 예약이 돌지 않았습니다");
    expect(text).toContain('"crawl"');
    expect(submit).not.toHaveBeenCalled();
  });

  it("T-873 같은 대화에서 만든 예약 둘은 알림 하나에 줄 둘로 묶인다", async () => {
    await previousProcess([job("cron:a", "first"), job("cron:b", "second")], new Date(2026, 10, 7, 9, 0, 0), ["cron:a", "cron:b"]);
    vi.setSystemTime(new Date(2026, 10, 8, 12, 0, 0));
    const { scheduler } = makeScheduler();
    scheduler.start([]);
    const notify = vi.fn(async () => {});
    scheduler.setMissedRunNotifier(notify);
    scheduler.stop();

    expect(notify).toHaveBeenCalledTimes(1);
    const text = (notify.mock.calls[0] as unknown as [unknown, string])[1];
    expect(text).toContain('"first"');
    expect(text).toContain('"second"');
  });

  it("T-873 / T-1221 한 번도 돌지 않은 예약은 만든 시각부터 놓친 회차를 센다", async () => {
    await previousProcess([job("cron:a", "crawl")], new Date(2026, 10, 7, 9, 0, 0), []);
    vi.setSystemTime(new Date(2026, 10, 8, 12, 0, 0));
    const { scheduler, submit } = makeScheduler();
    scheduler.start([]);
    const notify = vi.fn(async () => {});
    scheduler.setMissedRunNotifier(notify);
    scheduler.stop();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it("T-873 마지막 실행 뒤 지나간 회차가 없으면 알리지 않는다", async () => {
    await previousProcess([job("cron:a", "crawl")], new Date(2026, 10, 7, 9, 0, 0), ["cron:a"]);
    // The last run was 6 h after 09:00; one minute later no occurrence has passed.
    vi.setSystemTime(new Date(2026, 10, 7, 15, 1, 0));
    const { scheduler } = makeScheduler();
    scheduler.start([]);
    const notify = vi.fn(async () => {});
    scheduler.setMissedRunNotifier(notify);
    scheduler.stop();
    expect(notify).not.toHaveBeenCalled();
  });

  it("T-969 이미 알린 회차는 다음 시작의 알림에서 다시 세지 않고, 그 뒤 회차만 센다", async () => {
    await previousProcess([job("cron:a", "crawl")], new Date(2026, 10, 7, 9, 0, 0), ["cron:a"]);
    const startOnce = (at: Date) => {
      vi.setSystemTime(at);
      const { scheduler } = makeScheduler();
      scheduler.start([]);
      const notify = vi.fn(async () => {});
      scheduler.setMissedRunNotifier(notify);
      scheduler.stop();
      return notify;
    };
    const countOf = (notify: ReturnType<typeof vi.fn>): string => (notify.mock.calls[0] as unknown as [unknown, string])[1];

    // First restart: 21:00, 03:00 and 09:00 passed after the 15:00 firing.
    const first = startOnce(new Date(2026, 10, 8, 12, 0, 0));
    expect(first).toHaveBeenCalledTimes(1);
    expect(countOf(first)).toContain("3");
    // Second restart, nothing new has passed: the three already told are not counted again.
    expect(startOnce(new Date(2026, 10, 8, 13, 0, 0))).not.toHaveBeenCalled();
    // Third restart: only the 15:00 occurrence is new.
    const third = startOnce(new Date(2026, 10, 8, 16, 0, 0));
    expect(third).toHaveBeenCalledTimes(1);
    expect(countOf(third)).not.toContain("3");
  });

  it("T-969 알린 시각은 마지막 발화 기록을 바꾸지 않는다", async () => {
    await previousProcess([job("cron:a", "crawl")], new Date(2026, 10, 7, 9, 0, 0), ["cron:a"]);
    const store = new FileCronLastRunStore({ dataDir });
    const before = store.read(PROJECT, "cron:a");
    vi.setSystemTime(new Date(2026, 10, 8, 12, 0, 0));
    const { scheduler } = makeScheduler();
    scheduler.start([]);
    scheduler.setMissedRunNotifier(async () => {});
    scheduler.stop();
    expect(store.read(PROJECT, "cron:a")).toEqual(before);
    expect(store.readMissedNoticed(PROJECT, "cron:a")).toBe(new Date(2026, 10, 8, 12, 0, 0).getTime());
  });

  it("T-873 알림이 던져도 시작은 계속되고 경고만 남는다", async () => {
    await previousProcess([job("cron:a", "crawl")], new Date(2026, 10, 7, 9, 0, 0), ["cron:a"]);
    vi.setSystemTime(new Date(2026, 10, 8, 12, 0, 0));
    const { scheduler, logger } = makeScheduler();
    scheduler.start([]);
    scheduler.setMissedRunNotifier(async () => {
      throw new Error("no window");
    });
    await vi.advanceTimersByTimeAsync(0);
    scheduler.stop();
    expect(logger.snapshot().some((e) => e.event ==="cron.notice.notify_failed")).toBe(true);
  });
});
