// T-1253 — a recurring job whose next run cannot be computed is told to the owner once per schedule, not on every start.
// The warn log stays on every start; a changed schedule (expr or tz) is told again; delete forgets the record.
// Written from design §3·§4 contracts only (arch-tester), before the implementation.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import type { NoticeAddress } from "../../../src/contracts/cron/delivery.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const PROJECT = "crawl";
const ORIGIN = { channelType: "cli", sessionKey: `project:${PROJECT}:cli:main` } as const;
let dataDir: string;

const job = (id: string, over: Partial<CronJob> = {}): CronJob => ({
  id,
  name: id,
  enabled: true,
  schedule: { kind: "cron", expr: "0 9 * * *" },
  message: "run",
  sessionKey: ORIGIN.sessionKey,
  origin: ORIGIN,
  ...over,
});
const broken = (id: string, expr = "not a cron"): CronJob => job(id, { schedule: { kind: "cron", expr } });

/** One Gateway process: a fresh scheduler over the same data dir (a restart is a second call). */
function make(options: { withLastRunStore?: boolean } = {}) {
  const logger = new InMemoryStructuredLogger();
  // T-1227: every notice goes through the notifier; the owner-address ones are what used to go to notifyOwner.
  const notifyOwner = vi.fn(async (_text: string, _projectId: string) => {});
  const notifier = async (address: NoticeAddress, text: string): Promise<void> => {
    if (address.kind === "owner") await notifyOwner(text, address.projectId);
  };
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit: vi.fn() } as never,
    logger,
    jobStore: new FileCronJobStore({ dataDir, logger }),
    ...(options.withLastRunStore === false ? {} : { lastRunStore: new FileCronLastRunStore({ dataDir, logger }) }),
  });
  const warns = () => logger.snapshot().filter((e) => e.event === "cron.job.no_next_run");
  const texts = () => notifyOwner.mock.calls.map((c) => String(c[0]));
  return { scheduler, notifyOwner, notifier, warns, texts };
}

/** Start with these config jobs, connect the notifier (the delivery hand-off), stop. */
function bootAndDeliver(jobs: CronJob[]) {
  const p = make();
  p.scheduler.start(jobs);
  p.scheduler.setMissedRunNotifier(p.notifier);
  p.scheduler.stop();
  return p;
}

const store = () => new FileCronLastRunStore({ dataDir });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 12, 9, 0, 0));
  dataDir = makeTempDir("sponge-cron-t1253-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — no-next-run notice once per schedule (T-1253)", () => {
  it("T-1253 ON-1 같은 틀린 식으로 다시 시작하면 warn 은 남고 소유자 알림은 오지 않는다", () => {
    const first = bootAndDeliver([broken("bad")]);
    expect(first.notifyOwner).toHaveBeenCalledTimes(1);

    const second = make();
    second.scheduler.start([broken("bad")]);
    second.scheduler.setMissedRunNotifier(second.notifier);
    expect(second.warns()).toHaveLength(1);
    expect(second.warns()[0]).toMatchObject({ level: "warn", jobId: "bad" });
    expect(second.notifyOwner).not.toHaveBeenCalled();
    second.scheduler.stop();
  });

  it("T-1253 ON-2 식을 바꾸면(여전히 틀려도) 다시 알린다", () => {
    bootAndDeliver([broken("bad", "not a cron")]);
    const second = make();
    second.scheduler.start([broken("bad", "still not a cron")]);
    second.scheduler.setMissedRunNotifier(second.notifier);
    expect(second.notifyOwner).toHaveBeenCalledTimes(1);
    expect(second.texts()[0]).toContain("bad");
    second.scheduler.stop();
  });

  it("T-1253 ON-3 같은 식·시간대를 키 순서만 바꿔 써도 같은 식으로 본다", () => {
    bootAndDeliver([job("bad", { schedule: { kind: "cron", expr: "not a cron", tz: "Asia/Seoul" } })]);
    const second = make();
    second.scheduler.start([job("bad", { schedule: { kind: "cron", tz: "Asia/Seoul", expr: "not a cron" } })]);
    second.scheduler.setMissedRunNotifier(second.notifier);
    expect(second.notifyOwner).not.toHaveBeenCalled();
    second.scheduler.stop();
  });

  it("T-1253 ON-4 시간대만 바꿔도 다른 식이라 다시 알린다", () => {
    bootAndDeliver([job("bad", { schedule: { kind: "cron", expr: "not a cron", tz: "Asia/Seoul" } })]);
    const second = make();
    second.scheduler.start([job("bad", { schedule: { kind: "cron", expr: "not a cron", tz: "UTC" } })]);
    second.scheduler.setMissedRunNotifier(second.notifier);
    expect(second.notifyOwner).toHaveBeenCalledTimes(1);
    second.scheduler.stop();
  });

  it("T-1253 ON-5 알림기가 붙기 전에 멈춘 시작은 '알렸음'을 남기지 않는다 — 다음 시작에서 알린다", () => {
    const first = make();
    first.scheduler.start([broken("bad")]);
    first.scheduler.stop();
    expect(first.notifyOwner).not.toHaveBeenCalled();
    expect(store().readNoNextRunNoticed(PROJECT, "bad")).toBeUndefined();

    const second = make();
    second.scheduler.start([broken("bad")]);
    second.scheduler.setMissedRunNotifier(second.notifier);
    expect(second.notifyOwner).toHaveBeenCalledTimes(1);
    second.scheduler.stop();
  });

  it("T-1253 ON-6 배달로 넘기면 알린 식과 시각이 기록된다", () => {
    bootAndDeliver([broken("bad")]);
    const noticed = store().readNoNextRunNoticed(PROJECT, "bad");
    expect(noticed).toBeDefined();
    expect(typeof noticed?.schedule).toBe("string");
    expect(noticed?.schedule.length).toBeGreaterThan(0);
    expect(noticed?.atMs).toBe(new Date(2026, 10, 12, 9, 0, 0).getTime());
  });

  it("T-1253 ON-7 이미 알린 job 과 새 틀린 job 이 함께 있으면 새 job 만 알린다", () => {
    bootAndDeliver([broken("bad-a")]);
    const second = make();
    second.scheduler.start([broken("bad-a"), broken("bad-b")]);
    second.scheduler.setMissedRunNotifier(second.notifier);
    expect(second.warns()).toHaveLength(2);
    expect(second.notifyOwner).toHaveBeenCalledTimes(1);
    expect(second.texts()[0]).toContain("bad-b");
    expect(second.texts()[0]).not.toContain("bad-a");
    second.scheduler.stop();
  });

  it("T-1253 ON-8 알림기 연결 뒤 addJob 은 즉시 알리고 기록해, 재시작 복원에서는 다시 알리지 않는다", () => {
    const first = make();
    first.scheduler.start([]);
    first.scheduler.setMissedRunNotifier(first.notifier);
    first.scheduler.addJob(broken("late-bad"));
    expect(first.notifyOwner).toHaveBeenCalledTimes(1);
    expect(store().readNoNextRunNoticed(PROJECT, "late-bad")).toBeDefined();
    first.scheduler.stop();

    const second = make();
    second.scheduler.start([]);
    second.scheduler.setMissedRunNotifier(second.notifier);
    expect(second.warns()).toHaveLength(1);
    expect(second.notifyOwner).not.toHaveBeenCalled();
    second.scheduler.stop();
  });

  it("T-1253 ON-9 job 을 지우면 기록도 지워져, 같은 식으로 다시 만들면 다시 알린다", () => {
    const p = make();
    p.scheduler.start([]);
    p.scheduler.setMissedRunNotifier(p.notifier);
    p.scheduler.addJob(broken("gone"));
    p.scheduler.addJob(broken("kept"));
    expect(p.notifyOwner).toHaveBeenCalledTimes(2);
    expect(p.scheduler.removeJob("gone")).toEqual({ ok: true });
    expect(store().readNoNextRunNoticed(PROJECT, "gone")).toBeUndefined();
    expect(store().readNoNextRunNoticed(PROJECT, "kept")).toBeDefined();
    p.scheduler.addJob(broken("gone"));
    expect(p.notifyOwner).toHaveBeenCalledTimes(3);
    p.scheduler.stop();
  });

  it("T-1253 ON-10 lastRunStore 없는 조립은 기록할 곳이 없어도 알림을 잃지 않는다(시작마다 알림)", () => {
    for (let i = 0; i < 2; i++) {
      const p = make({ withLastRunStore: false });
      p.scheduler.start([broken("bad")]);
      p.scheduler.setMissedRunNotifier(p.notifier);
      expect(p.notifyOwner).toHaveBeenCalledTimes(1);
      p.scheduler.stop();
    }
  });

  it("T-1253 ON-11 기록은 같은 파일의 발화 기록·놓친 회차 커서를 건드리지 않는다", () => {
    const s = store();
    s.write(PROJECT, "bad", { firedAtMs: 1_000, outcome: "completed" });
    s.writeMissedNoticed(PROJECT, "bad", 2_000);
    bootAndDeliver([broken("bad")]);
    const after = store();
    expect(after.read(PROJECT, "bad")).toEqual({ firedAtMs: 1_000, outcome: "completed" });
    expect(after.readMissedNoticed(PROJECT, "bad")).toBe(2_000);
    expect(after.readNoNextRunNoticed(PROJECT, "bad")).toBeDefined();
  });
});
