// T-1247 — a settings-file one-shot job that already ran is not fired again at every start; the owner is asked
// once to remove it from the settings. Pass bar: run 20261112_t1247-cron-stale-run design §5 AR-*.
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler, type CronMissedAtOptions } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { buildCronSessionKey } from "../../../src/app/cron/session-key.js";
import { cronText } from "../../../src/app/cron/cron-text.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const MIN = 60_000;
const PROJECT = "mail";
const AT_ID = "cron:send";
const AT_TEXT = "2026-11-12T10:00:00";
const AT_MS = new Date(2026, 10, 12, 10, 0, 0).getTime();
const NAME = "메일 보내기";
const SESSION = buildCronSessionKey(PROJECT, AT_ID);
const ALREADY_RAN = cronText("ko").alreadyRanAt(NAME);
const MISSED_AT = cronText("ko").missedAt(NAME);
const CUT_OFF = "재시작되어 끊겼을 수 있습니다";

let dataDir: string;

type Submitted = { sessionKey: string; onAccepted?: () => void };
type Notify = ReturnType<typeof vi.fn<(address: unknown, text: string) => Promise<void>>>;

/** `endsAt`: "late" — the run ends after the one-shot bookkeeping (settling); "early" — inside the submission. */
function makeScheduler(options: CronMissedAtOptions = {}, endsAt: "late" | "early" = "late") {
  const logger = new InMemoryStructuredLogger();
  const lastRunStore = new FileCronLastRunStore({ dataDir, logger });
  const jobStore = new FileCronJobStore({ dataDir, logger });
  let scheduler: CronScheduler | undefined;
  const submit = vi.fn((p: Submitted) => {
    p.onAccepted?.();
    if (endsAt === "early") scheduler?.settleRun(p.sessionKey, "completed", "보냈다");
  });
  scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    jobStore,
    lastRunStore,
    ...options,
  } as never);
  return { scheduler, submit, logger, lastRunStore, jobStore };
}

/** A settings-file job: no origin, given to `start`. */
const configAt = (over: Partial<CronJob> = {}): CronJob => ({
  id: AT_ID,
  name: NAME,
  enabled: true,
  schedule: { kind: "at", at: AT_TEXT },
  message: "메일을 보내줘",
  sessionKey: `project:${PROJECT}:cli:main`,
  ...over,
});

/** A start with the settings jobs and, unless `attach` is false, the notifier connected like the assembly does. */
function boot(jobs: CronJob[], options: CronMissedAtOptions = {}, notify?: Notify, attach = true) {
  const harness = makeScheduler(options);
  harness.scheduler.start(jobs);
  const n: Notify = notify ?? vi.fn(async (_address: unknown, _text: string) => {});
  if (attach) harness.scheduler.setMissedRunNotifier(n);
  return { ...harness, notify: n };
}

const texts = (notify: Notify): string[] => notify.mock.calls.map(([, text]) => text);
const countOf = (notify: Notify, text: string): number => texts(notify).filter((t) => t === text).length;
const events = (logger: InMemoryStructuredLogger, name: string) => logger.snapshot().filter((e) => e.event === name);

function writeRecord(outcome: "completed" | "failed" | "started", firedAtMs: number): void {
  new FileCronLastRunStore({ dataDir }).write(PROJECT, AT_ID, { firedAtMs, outcome });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 12, 10, 30, 0));
  dataDir = makeTempDir("sponge-cron-t1247-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — 이미 돈 설정 1회성 예약 (T-1247)", () => {
  it("T-1247 AR-1 정책 run: 끝난 기록이 있으면 두 기동 합쳐 발화 0·안내 1·warn 1", async () => {
    writeRecord("completed", AT_MS + 1_000);
    const first = boot([configAt()]);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(first.submit).not.toHaveBeenCalled();
    expect(events(first.logger, "cron.at.already_ran")).toHaveLength(1);
    expect(events(first.logger, "cron.at.already_ran")[0]).toMatchObject({ level: "warn", jobId: AT_ID });
    expect(events(first.logger, "cron.at.missed_recovery")).toHaveLength(0);
    first.scheduler.stop();

    const second = boot([configAt()], {}, first.notify);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(second.submit).not.toHaveBeenCalled();
    expect(first.notify).toHaveBeenCalledTimes(1);
    expect(first.notify.mock.calls[0]![0]).toEqual({ kind: "owner", projectId: PROJECT });
    expect(first.notify.mock.calls[0]![1]).toBe(ALREADY_RAN);
    expect(countOf(first.notify, MISSED_AT)).toBe(0);
    second.scheduler.stop();
  });

  it("T-1247 AR-2 정책 notify: 이미 돈 안내 1회, missedAt 안내 0", async () => {
    writeRecord("completed", AT_MS);
    const first = boot([configAt()], { atMissedPolicy: "notify" });
    first.scheduler.stop();
    const second = boot([configAt()], { atMissedPolicy: "notify" }, first.notify);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(first.submit).not.toHaveBeenCalled();
    expect(second.submit).not.toHaveBeenCalled();
    expect(countOf(first.notify, ALREADY_RAN)).toBe(1);
    expect(countOf(first.notify, MISSED_AT)).toBe(0);
    expect(events(first.logger, "cron.at.already_ran")).toHaveLength(1);
    second.scheduler.stop();
  });

  it("T-1247 AR-3 기록이 없으면 지금 정책대로 — run 은 발화 1, notify 는 missedAt 1", async () => {
    const run = boot([configAt()]);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.submit).toHaveBeenCalledTimes(1);
    expect(countOf(run.notify, ALREADY_RAN)).toBe(0);
    expect(events(run.logger, "cron.at.already_ran")).toHaveLength(0);
    run.scheduler.stop();

    cleanupDir(dataDir);
    dataDir = makeTempDir("sponge-cron-t1247-");
    const notify = boot([configAt()], { atMissedPolicy: "notify" });
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(notify.submit).not.toHaveBeenCalled();
    expect(countOf(notify.notify, MISSED_AT)).toBe(1);
    expect(countOf(notify.notify, ALREADY_RAN)).toBe(0);
    expect(events(notify.logger, "cron.at.already_ran")).toHaveLength(0);
    notify.scheduler.stop();
  });

  it("T-1247 AR-4 예약 시각보다 앞선 기록은 옛 규칙의 것 — 기록 없음과 같다", async () => {
    writeRecord("completed", AT_MS - 60 * MIN);
    const { scheduler, submit, notify, logger } = boot([configAt()]);
    await vi.advanceTimersByTimeAsync(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(countOf(notify, ALREADY_RAN)).toBe(0);
    expect(events(logger, "cron.at.already_ran")).toHaveLength(0);
    scheduler.stop();
  });

  it("T-1247 AR-5 started 기록은 T-1220 끊김 안내 1회만 — 이미 돈 안내는 없다", async () => {
    writeRecord("started", AT_MS);
    const first = boot([configAt()]);
    first.scheduler.stop();
    const second = boot([configAt()], {}, first.notify);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(first.submit).not.toHaveBeenCalled();
    expect(second.submit).not.toHaveBeenCalled();
    expect(first.notify).toHaveBeenCalledTimes(1);
    expect(first.notify.mock.calls[0]![1]).toContain(CUT_OFF);
    expect(countOf(first.notify, ALREADY_RAN)).toBe(0);
    expect(events(first.logger, "cron.at.already_ran")).toHaveLength(0);
    expect(events(second.logger, "cron.at.already_ran")).toHaveLength(0);
    second.scheduler.stop();
  });

  it("T-1247 AR-6 아직 오지 않은 1회성은 예정대로 남고 시각이 되면 발화한다", async () => {
    vi.setSystemTime(new Date(2026, 10, 12, 9, 30, 0));
    const { scheduler, submit, notify } = boot([configAt()]);
    expect(scheduler.getState(AT_ID)?.nextRunAtMs).toBe(AT_MS);
    expect(notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(submit).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });
});

describe("CronScheduler — 설정 1회성의 기록이 완료 뒤 남는다 (T-1247)", () => {
  it("T-1247 AR-K1 run 이 접수 안에서 끝나도 기록이 남고, 재기동은 발화 0·안내 1", async () => {
    vi.setSystemTime(new Date(2026, 10, 12, 9, 59, 0));
    const first = makeScheduler({}, "early");
    first.scheduler.start([configAt()]);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(first.submit).toHaveBeenCalledTimes(1);
    expect(first.scheduler.getState(AT_ID)).toBeUndefined();
    const kept = first.lastRunStore.read(PROJECT, AT_ID);
    expect(kept?.outcome).toBe("completed");
    first.scheduler.stop();

    vi.setSystemTime(new Date(2026, 10, 12, 10, 30, 0));
    const second = boot([configAt()]);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(second.submit).not.toHaveBeenCalled();
    expect(second.notify).toHaveBeenCalledTimes(1);
    expect(second.notify.mock.calls[0]![1]).toBe(ALREADY_RAN);
    second.scheduler.stop();
  });

  it("T-1247 AR-K2 run 이 나중에 끝나도(settling) 기록은 끝난 결과이고, 재기동에 끊김 안내가 없다", async () => {
    vi.setSystemTime(new Date(2026, 10, 12, 9, 59, 0));
    const first = makeScheduler({}, "late");
    first.scheduler.start([configAt()]);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(first.lastRunStore.read(PROJECT, AT_ID)?.outcome).toBe("started");
    first.scheduler.settleRun(SESSION, "failed", "provider down");
    expect(first.scheduler.getState(AT_ID)).toBeUndefined();
    expect(first.lastRunStore.read(PROJECT, AT_ID)).toMatchObject({ outcome: "failed", firstLine: "provider down" });
    first.scheduler.stop();

    vi.setSystemTime(new Date(2026, 10, 12, 10, 30, 0));
    const second = boot([configAt()]);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(second.submit).not.toHaveBeenCalled();
    expect(texts(second.notify).some((t) => t.includes(CUT_OFF))).toBe(false);
    expect(countOf(second.notify, ALREADY_RAN)).toBe(1);
    second.scheduler.stop();
  });
});

describe("CronScheduler — 이미 돈 안내는 한 번 (T-1247)", () => {
  it("T-1247 AR-N1 알림기가 붙기 전에 멈추면 기록하지 않고 다음 기동에서 알린다", async () => {
    writeRecord("completed", AT_MS);
    const first = boot([configAt()], {}, undefined, false);
    first.scheduler.stop();
    expect(first.notify).not.toHaveBeenCalled();
    expect(first.lastRunStore.readMissedNoticed(PROJECT, AT_ID)).toBeUndefined();

    const second = boot([configAt()]);
    expect(countOf(second.notify, ALREADY_RAN)).toBe(1);
    second.scheduler.stop();
  });

  it("T-1247 AR-N2 넘긴 뒤 커서 ≥ firedAtMs, 발화 기록은 그대로, 파일에 새 필드 없음", async () => {
    const firedAtMs = AT_MS + 1_000;
    writeRecord("completed", firedAtMs);
    const { scheduler, lastRunStore } = boot([configAt()]);
    expect(lastRunStore.readMissedNoticed(PROJECT, AT_ID)).toBeGreaterThanOrEqual(firedAtMs);
    expect(lastRunStore.read(PROJECT, AT_ID)).toEqual({ firedAtMs, outcome: "completed" });
    const file = JSON.parse(fs.readFileSync(dataLayout(dataDir).projectState(PROJECT).cronLastRunFile, "utf8")) as object;
    expect(Object.keys(file).sort()).toEqual(["missedNoticedThroughMs", "runs", "version"]);
    scheduler.stop();
  });

  it("T-1247 AR-N3 커서 뒤의 새 실행 기록이면 다시 알린다", async () => {
    writeRecord("completed", AT_MS);
    const first = boot([configAt()]);
    first.scheduler.stop();
    expect(countOf(first.notify, ALREADY_RAN)).toBe(1);

    // The user moved `at` later, it ran again, and its time passed — the record is newer than the cursor.
    const laterAt = "2026-11-12T11:00:00";
    const laterMs = new Date(2026, 10, 12, 11, 0, 0).getTime();
    vi.setSystemTime(new Date(2026, 10, 12, 11, 30, 0));
    writeRecord("completed", laterMs);
    const second = boot([configAt({ schedule: { kind: "at", at: laterAt } })]);
    expect(second.submit).not.toHaveBeenCalled();
    expect(countOf(second.notify, ALREADY_RAN)).toBe(1);
    second.scheduler.stop();
  });
});

describe("CronScheduler — 저장 1회성 경로는 그대로 (T-1247)", () => {
  it("T-1247 AR-P1 저장 1회성은 즉시 완료·settling 두 길 모두 정의와 기록이 없다", async () => {
    vi.setSystemTime(new Date(2026, 10, 12, 9, 59, 0));
    for (const endsAt of ["early", "late"] as const) {
      const { scheduler, lastRunStore, jobStore } = makeScheduler({}, endsAt);
      scheduler.start([]);
      scheduler.addJob(configAt({ schedule: { kind: "at", at: new Date(Date.now() + MIN).toISOString() } }));
      await vi.advanceTimersByTimeAsync(2 * MIN);
      if (endsAt === "late") scheduler.settleRun(SESSION, "completed", "보냈다");
      expect(scheduler.getState(AT_ID)).toBeUndefined();
      expect(lastRunStore.read(PROJECT, AT_ID)).toBeUndefined();
      const loaded = jobStore.load();
      expect(loaded.ok && loaded.jobs.some((j) => j.id === AT_ID)).toBe(false);
      scheduler.stop();
    }
  });

  it("T-1247 AR-P2 저장 잡의 지난 at 은 끝난 기록이 있어도 지금 정책대로 복원된다", async () => {
    const setup = makeScheduler();
    setup.scheduler.start([]);
    vi.setSystemTime(new Date(2026, 10, 12, 9, 0, 0));
    setup.scheduler.addJob(configAt());
    setup.scheduler.stop();
    writeRecord("completed", AT_MS);

    vi.setSystemTime(new Date(2026, 10, 12, 10, 30, 0));
    const { scheduler, submit, notify, logger } = boot([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(countOf(notify, ALREADY_RAN)).toBe(0);
    expect(events(logger, "cron.at.already_ran")).toHaveLength(0);
    scheduler.stop();
  });
});

describe("cronText.alreadyRanAt (T-1247)", () => {
  it("T-1247 AR-T1 ko·en 문구가 잡 이름과 cron.jobs 를 담고 missedAt 과 다르다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = cronText(locale).alreadyRanAt("잡이름");
      expect(text).toContain("잡이름");
      expect(text).toContain("cron.jobs");
      expect(text).not.toBe(cronText(locale).missedAt("잡이름"));
    }
  });
});
