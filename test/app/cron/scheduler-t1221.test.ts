// T-1221 — the scheduler no longer lets a job fail silently: a recurring job with no next run is told to the owner,
// add/remove report a job file that could not be written, and a job that never ran counts missed runs from creation.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import type { Locale } from "../../../src/contracts/config/locale.js";
import type { NoticeAddress } from "../../../src/contracts/cron/delivery.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { CronSaveRefusedError, FileCronJobStore, type CronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const ORIGIN = { channelType: "cli", sessionKey: "project:crawl:cli:main" } as const;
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
const broken = (id: string): CronJob => job(id, { schedule: { kind: "cron", expr: "not a cron" } });

function failingStore(failSaves: { value: boolean }): { store: CronJobStore; saved: unknown[][] } {
  const saved: unknown[][] = [];
  return {
    saved,
    store: {
      load: () => ({ ok: true, jobs: [] }),
      save: (jobs) => {
        if (failSaves.value) throw new Error("disk full");
        saved.push(jobs);
      },
    },
  };
}

function make(options: { jobStore?: CronJobStore; locale?: Locale } = {}) {
  const logger = new InMemoryStructuredLogger();
  // T-1227: every notice goes through the notifier; the owner-address ones are what used to go to notifyOwner.
  const notifyOwner = vi.fn(async (_text: string, _projectId: string) => {});
  const notifier = async (address: NoticeAddress, text: string): Promise<void> => {
    if (address.kind === "owner") await notifyOwner(text, address.projectId);
  };
  const submit = vi.fn();
  const scheduler = new CronScheduler({
    locale: options.locale ?? "ko",
    pipeline: { submit } as never,
    logger,
    jobStore: options.jobStore ?? new FileCronJobStore({ dataDir, logger }),
    lastRunStore: new FileCronLastRunStore({ dataDir, logger }),
  });
  const warns = (event: string) => logger.snapshot().filter((e) => e.event === event);
  return { scheduler, logger, notifyOwner, notifier, submit, warns };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 7, 23, 0, 0));
  dataDir = makeTempDir("sponge-cron-t1221-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — 다음 회차 없는 반복 예약 (T-1221)", () => {
  it("T-1221 NN-1 시작 때 틀린 식은 warn 1건, 알림은 알림기가 연결될 때 1회", () => {
    const { scheduler, notifyOwner, notifier, warns } = make();
    scheduler.start([broken("bad")]);
    expect(warns("cron.job.no_next_run")).toHaveLength(1);
    expect(warns("cron.job.no_next_run")[0]).toMatchObject({ level: "warn", jobId: "bad" });
    expect(notifyOwner).not.toHaveBeenCalled();
    scheduler.setMissedRunNotifier(notifier);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(String(notifyOwner.mock.calls[0]?.[0])).toContain("bad");
    expect(notifyOwner.mock.calls[0]?.[1]).toBe("crawl");
    scheduler.stop();
  });

  it("T-1221 NN-2 알림기 연결 뒤 addJob 은 즉시 1회 알린다", () => {
    const { scheduler, notifyOwner, notifier, warns } = make();
    scheduler.start([]);
    scheduler.setMissedRunNotifier(notifier);
    scheduler.addJob(broken("late-bad"));
    expect(warns("cron.job.no_next_run")).toHaveLength(1);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it("T-1221 NN-3 시간이 지나도 다시 알리지 않는다", async () => {
    const { scheduler, notifyOwner, notifier, warns } = make();
    scheduler.start([broken("bad")]);
    scheduler.setMissedRunNotifier(notifier);
    await vi.advanceTimersByTimeAsync(3 * 24 * 3_600_000);
    expect(warns("cron.job.no_next_run")).toHaveLength(1);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it("T-1221 NN-5 정상 반복·every·미래 at 은 알리지 않는다", () => {
    const { scheduler, notifyOwner, notifier, warns } = make();
    scheduler.start([
      job("ok-cron"),
      job("ok-every", { schedule: { kind: "every", everyMs: 3_600_000 } }),
      job("ok-at", { schedule: { kind: "at", at: new Date(2026, 10, 9, 9, 0, 0).toISOString() } }),
    ]);
    scheduler.setMissedRunNotifier(notifier);
    expect(warns("cron.job.no_next_run")).toHaveLength(0);
    expect(notifyOwner).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("T-1221 NN-6 en 설정이면 en 문구로 알린다", () => {
    const { scheduler, notifyOwner, notifier } = make({ locale: "en" });
    scheduler.start([broken("bad")]);
    scheduler.setMissedRunNotifier(notifier);
    expect(String(notifyOwner.mock.calls[0]?.[0])).toContain("next run time cannot be computed");
    scheduler.stop();
  });

  it("T-1221 NN-7 예약은 지워지거나 비활성으로 바뀌지 않는다", () => {
    const { scheduler } = make();
    scheduler.start([broken("bad")]);
    expect(scheduler.listJobs().map((j) => j.id)).toEqual(["bad"]);
    scheduler.stop();
  });
});

describe("CronScheduler — addJob·removeJob 저장 결과 (T-1221)", () => {
  it("T-1221 SR-1·SR-3 저장 성공이면 ok", () => {
    const fail = { value: false };
    const { store, saved } = failingStore(fail);
    const { scheduler } = make({ jobStore: store });
    scheduler.start([]);
    expect(scheduler.addJob(job("a"))).toEqual({ ok: true });
    expect(scheduler.removeJob("a")).toEqual({ ok: true });
    expect(saved).toHaveLength(2);
    scheduler.stop();
  });

  it("T-1221 SR-2 addJob 저장 실패는 save-failed, 메모리에는 등록되고 예외는 없다", () => {
    const { store } = failingStore({ value: true });
    const { scheduler, warns } = make({ jobStore: store });
    scheduler.start([]);
    expect(scheduler.addJob(job("a"))).toEqual({ ok: false, reason: "save-failed" });
    expect(scheduler.listJobs().map((j) => j.id)).toEqual(["a"]);
    expect(warns("cron.persist.save_failed")).toHaveLength(1);
    scheduler.stop();
  });

  it("T-1221 SR-4·SR-5 removeJob 저장 실패는 save-failed, 없는 id 는 not-found", () => {
    const fail = { value: false };
    const { store } = failingStore(fail);
    const { scheduler } = make({ jobStore: store });
    scheduler.start([]);
    scheduler.addJob(job("a"));
    fail.value = true;
    expect(scheduler.removeJob("a")).toEqual({ ok: false, reason: "save-failed" });
    expect(scheduler.listJobs()).toHaveLength(0);
    expect(scheduler.removeJob("ghost")).toEqual({ ok: false, reason: "not-found" });
    scheduler.stop();
  });
});

describe("CronScheduler — 파일 저장소가 쓰기를 거부하면 (T-1297)", () => {
  const refusedFile = (): string => {
    const file = path.join(dataDir, "state", "projects", "crawl", "cron.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 2, jobs: [] }));
    return file;
  };

  it.skipIf(process.getuid?.() === 0)("T-1297 SR-6 읽을 수 없는 cron.json 이면 addJob·removeJob 은 save-failed", () => {
    const file = refusedFile();
    fs.chmodSync(file, 0o000);
    try {
      const { scheduler, warns } = make();
      scheduler.start([]);
      expect(scheduler.addJob(job("a"))).toEqual({ ok: false, reason: "save-failed" });
      expect(scheduler.listJobs().map((j) => j.id)).toEqual(["a"]);
      expect(warns("cron.persist.save_failed")).toHaveLength(1);
      expect(warns("cron.store.write_refused").length).toBeGreaterThanOrEqual(1);
      expect(scheduler.removeJob("a")).toEqual({ ok: false, reason: "save-failed" });
      scheduler.stop();
    } finally {
      fs.chmodSync(file, 0o600);
    }
  });

  it.skipIf(process.getuid?.() === 0)("T-1297 SR-7 updateJob 도 save-failed, 던지지 않는다", () => {
    const file = refusedFile();
    const { scheduler } = make();
    scheduler.start([]);
    expect(scheduler.addJob(job("a"))).toEqual({ ok: true });
    fs.chmodSync(file, 0o000);
    try {
      expect(scheduler.updateJob("a", { schedule: { kind: "cron", expr: "0 18 * * *" } })).toEqual({
        ok: false,
        reason: "save-failed",
      });
    } finally {
      fs.chmodSync(file, 0o600);
    }
    scheduler.stop();
  });

  it.skipIf(process.getuid?.() === 0)("T-1297 SR-8 저장이 거부된 상태에서도 잡은 돌고 스케줄러는 멈추지 않는다", async () => {
    const file = refusedFile();
    fs.chmodSync(file, 0o000);
    try {
      const { scheduler, submit } = make();
      scheduler.start([]);
      scheduler.addJob(job("a"));
      await vi.advanceTimersByTimeAsync(2 * 24 * 3_600_000);
      expect(submit).toHaveBeenCalled();
      expect(scheduler.listJobs().map((j) => j.id)).toEqual(["a"]);
      scheduler.stop();
    } finally {
      fs.chmodSync(file, 0o600);
    }
  });
});

describe("CronScheduler — 다른 프로젝트만 거부되면 (T-1308)", () => {
  const B_ORIGIN = { channelType: "cli", sessionKey: "project:stocks:cli:main" } as const;
  const jobB = (id: string): CronJob => job(id, { sessionKey: B_ORIGIN.sessionKey, origin: B_ORIGIN });
  const fileOf = (projectId: string): string => path.join(dataDir, "state", "projects", projectId, "cron.json");
  const readFile = (projectId: string): Array<{ id: string; schedule: { expr?: string } }> =>
    (JSON.parse(fs.readFileSync(fileOf(projectId), "utf-8")) as { jobs: Array<{ id: string; schedule: { expr?: string } }> })
      .jobs;
  const lockA = (): string => {
    const file = fileOf("crawl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 2, jobs: [] }));
    fs.chmodSync(file, 0o000);
    return file;
  };
  const refusingStore = (refuse: { error: Error | undefined }): CronJobStore => ({
    load: () => ({ ok: true, jobs: [] }),
    save: () => {
      if (refuse.error) throw refuse.error;
    },
  });

  it.skipIf(process.getuid?.() === 0)("T-1308 PP-1·PP-2·PP-4 A 를 못 읽는 동안 B 의 등록·삭제는 성공, A 의 등록은 save-failed", () => {
    const fileA = lockA();
    try {
      const { scheduler, warns } = make();
      scheduler.start([]);
      expect(scheduler.addJob(jobB("b"))).toEqual({ ok: true });
      expect(readFile("stocks").map((j) => j.id)).toEqual(["b"]);
      expect(warns("cron.persist.save_failed")).toHaveLength(1);
      expect(warns("cron.store.write_refused").length).toBeGreaterThanOrEqual(1);

      expect(scheduler.addJob(job("a"))).toEqual({ ok: false, reason: "save-failed" });

      expect(scheduler.removeJob("b")).toEqual({ ok: true });
      expect(readFile("stocks").map((j) => j.id)).toEqual([]);
      expect(scheduler.listJobs().map((j) => j.id)).toEqual(["a"]);
      scheduler.stop();
    } finally {
      fs.chmodSync(fileA, 0o600);
    }
  });

  it.skipIf(process.getuid?.() === 0)("T-1308 PP-3 A 를 못 읽는 동안 B 의 수정은 성공하고 메모리와 B 파일이 같다", () => {
    const { scheduler } = make();
    scheduler.start([]);
    expect(scheduler.addJob(jobB("b"))).toEqual({ ok: true });
    const fileA = lockA();
    try {
      expect(scheduler.updateJob("b", { schedule: { kind: "cron", expr: "0 18 * * *" } })).toMatchObject({ ok: true });
    } finally {
      fs.chmodSync(fileA, 0o600);
    }
    const inMemory = scheduler.listJobs().find((j) => j.id === "b");
    expect(inMemory?.schedule).toEqual({ kind: "cron", expr: "0 18 * * *" });
    expect(readFile("stocks").find((j) => j.id === "b")?.schedule.expr).toBe("0 18 * * *");
    scheduler.stop();
  });

  it("T-1308 PP-5 다른 프로젝트만 거부한 저장소면 B 의 등록·수정·삭제가 성공, 경고는 호출마다 남는다", () => {
    const refuse = { error: new CronSaveRefusedError(["crawl"]) as Error | undefined };
    const { scheduler, warns } = make({ jobStore: refusingStore(refuse) });
    scheduler.start([]);
    expect(scheduler.addJob(jobB("b"))).toEqual({ ok: true });
    expect(scheduler.updateJob("b", { schedule: { kind: "cron", expr: "0 18 * * *" } })).toMatchObject({ ok: true });
    expect(scheduler.listJobs().find((j) => j.id === "b")?.schedule).toEqual({ kind: "cron", expr: "0 18 * * *" });
    expect(scheduler.removeJob("b")).toEqual({ ok: true });
    expect(warns("cron.persist.save_failed")).toHaveLength(3);
    scheduler.stop();
  });

  it("T-1308 PP-6 자기 프로젝트가 거부되면 등록·삭제는 save-failed", () => {
    const refuse = { error: new CronSaveRefusedError(["stocks"]) as Error | undefined };
    const { scheduler } = make({ jobStore: refusingStore(refuse) });
    scheduler.start([]);
    expect(scheduler.addJob(jobB("b"))).toEqual({ ok: false, reason: "save-failed" });
    expect(scheduler.removeJob("b")).toEqual({ ok: false, reason: "save-failed" });
    scheduler.stop();
  });

  it.each([
    ["자기 프로젝트 거부", () => new CronSaveRefusedError(["stocks"])],
    ["일반 쓰기 실패", () => new Error("disk full")],
  ])("T-1308 PP-7 %s면 수정은 save-failed 이고 메모리는 옛 일정", (_label, makeError) => {
    const refuse = { error: undefined as Error | undefined };
    const { scheduler } = make({ jobStore: refusingStore(refuse) });
    scheduler.start([]);
    expect(scheduler.addJob(jobB("b"))).toEqual({ ok: true });
    refuse.error = makeError();
    expect(scheduler.updateJob("b", { schedule: { kind: "cron", expr: "0 18 * * *" } })).toEqual({
      ok: false,
      reason: "save-failed",
    });
    expect(scheduler.listJobs().find((j) => j.id === "b")?.schedule).toEqual({ kind: "cron", expr: "0 9 * * *" });
    scheduler.stop();
  });
});

describe("CronScheduler — 한 번도 안 돈 반복 예약의 놓친 첫 회차 (T-1221)", () => {
  /** A previous process created the job at the current fake time and stopped. */
  function createdThenStopped(j: CronJob): void {
    const { scheduler } = make();
    scheduler.start([]);
    scheduler.addJob(j);
    scheduler.stop();
  }

  it("T-1221 MF-1 밤에 만든 '매일 09:00' 이 10:00 재시작에서 놓친 1회로 알려지고 실행은 하지 않는다", () => {
    createdThenStopped(job("a"));
    vi.setSystemTime(new Date(2026, 10, 8, 10, 0, 0));
    const { scheduler, submit, warns } = make();
    scheduler.start([]);
    const notify = vi.fn(async () => {});
    scheduler.setMissedRunNotifier(notify);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(warns("cron.recurring.missed_downtime")).toHaveLength(1);
    expect(submit).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("T-1221 MF-2 만든 뒤 놓친 회차가 없으면 알리지 않는다", () => {
    createdThenStopped(job("a"));
    vi.setSystemTime(new Date(2026, 10, 8, 8, 0, 0));
    const { scheduler } = make();
    scheduler.start([]);
    const notify = vi.fn(async () => {});
    scheduler.setMissedRunNotifier(notify);
    expect(notify).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("T-1221 MF-3 한 번 알린 뒤 다시 재시작해도 같은 회차를 또 알리지 않는다", () => {
    createdThenStopped(job("a"));
    vi.setSystemTime(new Date(2026, 10, 8, 10, 0, 0));
    const first = make();
    first.scheduler.start([]);
    first.scheduler.setMissedRunNotifier(async () => {});
    first.scheduler.stop();
    vi.setSystemTime(new Date(2026, 10, 8, 10, 30, 0));
    const second = make();
    second.scheduler.start([]);
    const notify = vi.fn(async () => {});
    second.scheduler.setMissedRunNotifier(notify);
    expect(notify).not.toHaveBeenCalled();
    second.scheduler.stop();
  });

  it("T-1221 MF-5 1회성 at 예약은 반복 놓침 기준점을 남기지 않는다", () => {
    const at = job("a", { schedule: { kind: "at", at: new Date(2026, 10, 9, 9, 0, 0).toISOString() } });
    createdThenStopped(at);
    const store = new FileCronLastRunStore({ dataDir });
    expect(store.readMissedNoticed("crawl", "a")).toBeUndefined();
  });

  it("T-1221 MF-6 실행 기록도 기준점도 없는 설정 예약은 알리지 않는다", () => {
    vi.setSystemTime(new Date(2026, 10, 8, 10, 0, 0));
    const { scheduler } = make();
    scheduler.start([job("cfg")]);
    const notify = vi.fn(async () => {});
    scheduler.setMissedRunNotifier(notify);
    expect(notify).not.toHaveBeenCalled();
    scheduler.stop();
  });
});
