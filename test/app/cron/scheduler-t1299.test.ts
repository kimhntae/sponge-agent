// T-1299 — a last-run record that cannot be read is not "never ran": a past one-shot job is not run again and the
// owner is told. "No record" keeps the old missed-job behaviour.
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler, type CronMissedAtOptions } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { cronText } from "../../../src/app/cron/cron-text.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const MIN = 60_000;
const PROJECT = "mail";
const AT_ID = "cron:send";
const NAME = "메일 보내기";
const UNREADABLE = cronText("ko").lastRunUnreadable(NAME);

let dataDir: string;
type Notify = ReturnType<typeof vi.fn<(address: unknown, text: string) => Promise<void>>>;

const configAt = (): CronJob => ({
  id: AT_ID,
  name: NAME,
  enabled: true,
  schedule: { kind: "at", at: "2026-11-12T10:00:00" },
  message: "메일을 보내줘",
  sessionKey: `project:${PROJECT}:cli:main`,
});

function boot(options: CronMissedAtOptions = {}) {
  const logger = new InMemoryStructuredLogger();
  const submit = vi.fn();
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    jobStore: new FileCronJobStore({ dataDir, logger }),
    lastRunStore: new FileCronLastRunStore({ dataDir, logger }),
    ...options,
  } as never);
  scheduler.start([configAt()]);
  const notify: Notify = vi.fn(async (_address: unknown, _text: string) => {});
  scheduler.setMissedRunNotifier(notify);
  return { scheduler, submit, logger, notify };
}

const recordFile = (): string => dataLayout(dataDir).projectState(PROJECT).cronLastRunFile;
const texts = (notify: Notify): string[] => notify.mock.calls.map(([, text]) => text);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 12, 10, 30, 0));
  dataDir = makeTempDir("sponge-cron-t1299-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("FileCronLastRunStore.readState (T-1299)", () => {
  it("T-1299 RS-1 기록 없음·기록 있음·손상을 구분하고 read 는 손상을 undefined 로 둔다", () => {
    const store = new FileCronLastRunStore({ dataDir });
    expect(store.readState(PROJECT, AT_ID)).toEqual({ kind: "none" });
    store.write(PROJECT, AT_ID, { firedAtMs: 5, outcome: "completed" });
    expect(store.readState(PROJECT, AT_ID)).toEqual({ kind: "ok", run: { firedAtMs: 5, outcome: "completed" } });
    expect(store.readState(PROJECT, "cron:other")).toEqual({ kind: "none" });
    fs.writeFileSync(recordFile(), "{ broken");
    expect(store.readState(PROJECT, AT_ID).kind).toBe("unreadable");
    expect(store.read(PROJECT, AT_ID)).toBeUndefined();
  });
});

describe("CronScheduler — 못 읽은 실행 기록 (T-1299)", () => {
  for (const policy of ["run", "notify"] as const) {
    it(`T-1299 UR-1 정책 ${policy}: 손상된 기록이면 지난 1회성은 실행하지 않고 소유자에게 알린다`, async () => {
      new FileCronLastRunStore({ dataDir }).write(PROJECT, AT_ID, { firedAtMs: 1, outcome: "completed" });
      fs.writeFileSync(recordFile(), "{ broken");
      const { scheduler, submit, logger, notify } = boot({ atMissedPolicy: policy });
      await vi.advanceTimersByTimeAsync(5 * MIN);
      expect(submit).not.toHaveBeenCalled();
      expect(texts(notify)).toEqual([UNREADABLE]);
      expect(notify.mock.calls[0]![0]).toEqual({ kind: "owner", projectId: PROJECT });
      expect(logger.snapshot().filter((e) => e.event === "cron.at.last_run_unreadable")).toHaveLength(1);
      scheduler.stop();
    });
  }

  it("T-1299 UR-2 기록 파일 자체가 없으면 기존대로 놓친 예약이다(정책 run 은 실행)", async () => {
    const { scheduler, submit, notify } = boot({ atMissedPolicy: "run" });
    await vi.advanceTimersByTimeAsync(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(texts(notify)).not.toContain(UNREADABLE);
    scheduler.stop();
  });

  it("T-1299 UR-3 읽을 수 없는 파일은 알림 표시를 못 남기므로 기동마다 알린다", async () => {
    fs.mkdirSync(dataLayout(dataDir).projectState(PROJECT).cronLastRunFile.replace(/[^/]+$/, ""), { recursive: true });
    fs.writeFileSync(recordFile(), "{ broken");
    const first = boot();
    first.scheduler.stop();
    const second = boot();
    expect(texts(first.notify)).toEqual([UNREADABLE]);
    expect(texts(second.notify)).toEqual([UNREADABLE]);
    expect(second.submit).not.toHaveBeenCalled();
    second.scheduler.stop();
  });
});
