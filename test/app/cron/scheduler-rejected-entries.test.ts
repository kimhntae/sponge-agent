// T-1235 — saved jobs that no longer fit the schema are not run and the scheduler tells the owner. Since T-1627 (user
// decision 2026-11-26) they stay in cron.json as they are (no copy aside, no rewrite), so the owner is told at every
// start while they stay. Pass bar: run 20261112_cron-entry-salvage design §5 SCH-REJ-*, changed by
// run 20261126_t1627-persisted-newer-values §5 R-2·R-3.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import { cronText } from "../../../src/app/cron/cron-text.js";
import type { PersistedCronJob } from "../../../src/contracts/cron/persisted.js";
import type { NoticeAddress } from "../../../src/contracts/cron/delivery.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { FileCronJobStore, type CronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const HOUR = 3_600_000;
const PROJECT = "mail";
const ORIGIN = { channelType: "cli", sessionKey: `project:${PROJECT}:cli:main` } as const;
const NOW = new Date(2026, 10, 12, 10, 5, 0).getTime();

const goodJob: PersistedCronJob = {
  id: "cron:hourly",
  name: "매시 점검",
  schedule: { kind: "every", everyMs: HOUR, anchorMs: new Date(2026, 10, 12, 9, 0, 0).getTime() },
  message: "점검해줘",
  sessionKey: ORIGIN.sessionKey,
  origin: ORIGIN,
};
const badJob = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...goodJob,
  id: "cron:future",
  name: "새 빌드 예약",
  // A real mismatch, not an unknown field: since T-1542 a job with only unknown fields is a newer build's and stays.
  timeoutSeconds: "soon",
  ...over,
});

let dataDir: string;
const cronFile = (): string => dataLayout(dataDir).projectState(PROJECT).cronFile;
const projectDir = (): string => path.dirname(cronFile());
const writeCron = (jobs: unknown[]): void => {
  fs.mkdirSync(projectDir(), { recursive: true });
  fs.writeFileSync(cronFile(), JSON.stringify({ version: 2, jobs }));
};
const readCronJobs = (): Array<{ id: string }> => (JSON.parse(fs.readFileSync(cronFile(), "utf-8")) as { jobs: Array<{ id: string }> }).jobs;
const rejectedCopies = (): string[] => fs.readdirSync(projectDir()).filter((f) => f.startsWith("cron.json.rejected-"));

function start(options: { jobStore?: CronJobStore; locale?: "ko" | "en" } = {}) {
  const logger = new InMemoryStructuredLogger();
  // T-1227: one notifier carries every notice — `notify` sees the conversation (origin) ones, `notifyOwner` the owner ones.
  const notifyOwner = vi.fn(async (_text: string, _projectId: string) => {});
  const notify = vi.fn(async (_target: unknown, _text: string) => {});
  const notifier = async (address: NoticeAddress, text: string): Promise<void> => {
    if (address.kind === "origin") await notify(address.target, text);
    else await notifyOwner(text, address.projectId);
  };
  const scheduler = new CronScheduler({
    locale: options.locale ?? "ko",
    pipeline: { submit: vi.fn() } as never,
    logger,
    jobStore: options.jobStore ?? new FileCronJobStore({ dataDir, logger }),
    lastRunStore: new FileCronLastRunStore({ dataDir, logger }),
  } as never);
  scheduler.start([]);
  // The owner-channel notice must also wait for the delivery path (the adapters are attached after start).
  const beforeWiring = notifyOwner.mock.calls.length;
  scheduler.setMissedRunNotifier(notifier);
  return { scheduler, logger, notifyOwner, notify, beforeWiring };
}

const keptPathIn = (text: string): boolean => text.includes(cronFile());

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  dataDir = makeTempDir("sponge-cron-rejected-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — 읽지 못한 예약 알림 (T-1235)", () => {
  it("T-1235 SCH-REJ-1 거부 항목에 유효한 origin 이 있으면 그 대화로 한 번 알리고 소유자 채널로는 보내지 않는다", () => {
    writeCron([goodJob, badJob()]);
    const h = start();
    expect(h.notify).toHaveBeenCalledTimes(1);
    const [target, text] = h.notify.mock.calls[0]!;
    expect(target).toEqual(ORIGIN);
    expect(text).toContain("1");
    expect(keptPathIn(text)).toBe(true);
    expect(h.notifyOwner).not.toHaveBeenCalled();
    expect(h.scheduler.getState(goodJob.id)).toBeDefined();
    h.scheduler.stop();
  });

  it("T-1235 SCH-REJ-2 origin 이 없거나 무효면 알림기 연결 때 소유자 주소로 한 번 알린다", () => {
    writeCron([goodJob, badJob({ origin: { channelType: "fax", sessionKey: "x" } })]);
    const h = start();
    expect(h.beforeWiring).toBe(0);
    expect(h.notifyOwner).toHaveBeenCalledTimes(1);
    expect(keptPathIn(h.notifyOwner.mock.calls[0]![0])).toBe(true);
    expect(h.notifyOwner.mock.calls[0]![1]).toBe(PROJECT);
    expect(h.notify).not.toHaveBeenCalled();
    h.scheduler.stop();
  });

  it("T-1627 SCH-REJ-3 거부 항목은 cron.json 에 남아 다시 시작할 때마다 한 번 더 알린다 — 사본은 생기지 않는다", () => {
    writeCron([goodJob, badJob()]);
    const first = start();
    expect(first.notify).toHaveBeenCalledTimes(1);
    first.scheduler.stop();
    expect(readCronJobs().map((j) => j.id)).toEqual([goodJob.id, "cron:future"]);
    expect(rejectedCopies()).toHaveLength(0);

    vi.setSystemTime(NOW + 60_000);
    const again = start();
    expect(again.notify).toHaveBeenCalledTimes(1);
    expect(keptPathIn(again.notify.mock.calls[0]![1])).toBe(true);
    expect(rejectedCopies()).toHaveLength(0);
    expect(again.scheduler.getState(goodJob.id)).toBeDefined();
    again.scheduler.stop();
  });

  it("T-1627 SCH-REJ-4 모든 항목이 거부돼도 알리고 cron.json 은 그대로 둔다", () => {
    writeCron([badJob(), badJob({ id: "cron:future2" })]);
    const before = fs.readFileSync(cronFile(), "utf-8");
    const h = start();
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]![1]).toContain("2");
    expect(fs.readFileSync(cronFile(), "utf-8")).toBe(before);
    h.scheduler.stop();
  });

  it("T-1235 SCH-REJ-5 놓친 회차 안내와 거부 안내가 같은 대화로 함께 나간다", () => {
    const lastRuns = new FileCronLastRunStore({ dataDir });
    lastRuns.write(PROJECT, goodJob.id, { firedAtMs: NOW - 4 * HOUR, outcome: "completed" });
    writeCron([goodJob, badJob()]);
    const h = start();
    const texts = h.notify.mock.calls.map(([, text]) => text).join("\n");
    expect(texts).toContain(cronText("ko").missedDowntimeHeader);
    expect(keptPathIn(texts)).toBe(true);
    h.scheduler.stop();
  });

  it("T-1235 SCH-REJ-6 문구는 ko·en 모두 건수와 파일 경로를 담고, 그대로 두었다고 말한다 (T-1627)", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = cronText(locale).rejectedJobsKept(PROJECT, 2, "/tmp/x/cron.json");
      expect(text).toContain("2");
      expect(text).toContain("/tmp/x/cron.json");
      expect(text).toContain(PROJECT);
    }
    expect(cronText("ko").rejectedJobsKept(PROJECT, 1, "/p")).toContain("그대로 두었습니다");
    expect(cronText("ko").rejectedJobsKept(PROJECT, 1, "/p")).not.toContain("보관");
  });

  it("T-1627 SCH-REJ-7 거부 항목만으로는 다시 쓰지 않는다 — 저장이 불리지 않고 시작은 계속, 알림은 나간다", () => {
    writeCron([goodJob, badJob()]);
    const real = new FileCronJobStore({ dataDir });
    const save = vi.fn(() => {
      throw new Error("disk full");
    });
    const jobStore: CronJobStore = { load: () => real.load(), save };
    const h = start({ jobStore });
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.scheduler.getState(goodJob.id)).toBeDefined();
    expect(save).not.toHaveBeenCalled();
    h.scheduler.stop();
  });

  it("T-1627 SCH-REJ-8 남은 job 은 예약·실행되지 않는다 — 맞는 job 만 돈다", () => {
    const submit = vi.fn();
    writeCron([goodJob, badJob({ timeoutSeconds: "soon", schedule: goodJob.schedule })]);
    const logger = new InMemoryStructuredLogger();
    const scheduler = new CronScheduler({
      locale: "ko",
      pipeline: { submit } as never,
      logger,
      jobStore: new FileCronJobStore({ dataDir, logger }),
      lastRunStore: new FileCronLastRunStore({ dataDir, logger }),
    } as never);
    scheduler.start([]);
    expect(scheduler.getState("cron:future")).toBeUndefined();
    expect(scheduler.getState(goodJob.id)).toBeDefined();
    scheduler.stop();
  });
});
