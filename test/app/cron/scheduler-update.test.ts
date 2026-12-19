// T-308 — CronScheduler.updateJob: 예약을 지우지 않고 제자리에서 고친다.
// 합격선: run 20261102_cron-update-tool design §5 S1–S9.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import type { CronActivityPayload } from "../../../src/contracts/cron/activity.js";
import type { PersistedCronJob } from "../../../src/contracts/cron/persisted.js";
import type { CronJobStore } from "../../../src/platform/cron/job-store.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { FileCronWatchStore } from "../../../src/platform/cron/watch-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

type Submit = { sessionKey: string; onAccepted?: () => void; onSkipped?: () => void };

const PROJECT = "alpha";
const JOB_ID = "cron:j1";
const HOUR = 60 * 60_000;

function memoryStore() {
  let saved: PersistedCronJob[] = [];
  let failing = false;
  const save = vi.fn((jobs: PersistedCronJob[]) => {
    if (failing) throw new Error("disk full");
    saved = [...jobs];
  });
  return {
    store: { load: () => ({ ok: true as const, jobs: [...saved] }), save } satisfies CronJobStore,
    save,
    breakSaving: () => {
      failing = true;
    },
  };
}

function setup(opts: { submit?: (p: Submit) => void; jobStore?: CronJobStore; extra?: Record<string, unknown> } = {}) {
  const events: CronActivityPayload[] = [];
  const logger = new InMemoryStructuredLogger();
  const onJobRemoved = vi.fn();
  const submit = vi.fn(opts.submit ?? ((p: Submit) => p.onAccepted?.()));
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    onActivity: (e) => events.push(e),
    onJobRemoved,
    ...(opts.jobStore ? { jobStore: opts.jobStore } : {}),
    ...(opts.extra ?? {}),
  });
  const idles = () => events.filter((e) => e.status === "idle");
  const find = () => scheduler.listJobs().find((j) => j.id === JOB_ID);
  return { scheduler, submit, logger, events, idles, onJobRemoved, find };
}

const job = (over: Partial<CronJob> = {}): CronJob => ({
  id: JOB_ID,
  name: "브리핑",
  enabled: true,
  schedule: { kind: "every", everyMs: HOUR },
  message: "OLD",
  sessionKey: `project:${PROJECT}:cli:main`,
  origin: { channelType: "cli", sessionKey: `project:${PROJECT}:cli:main` },
  ...over,
});

const at = (h: number, m = 0) => new Date(2026, 9, 26, h, m, 0).toISOString();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 26, 9, 0, 0));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("CronScheduler.updateJob (T-308)", () => {
  it("T-308 S1 규칙 변경: 새 규칙의 다음 시각과 idle activity 1건", () => {
    const { scheduler, idles, find } = setup();
    scheduler.start([]);
    scheduler.addJob(job({ schedule: { kind: "cron", expr: "0 * * * *" } }));
    const before = idles().length;
    const result = scheduler.updateJob(JOB_ID, { schedule: { kind: "cron", expr: "0 18 * * *" } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const expectedNext = new Date(2026, 9, 26, 18, 0, 0).getTime();
    expect(result.entry.schedule).toEqual({ kind: "cron", expr: "0 18 * * *" });
    expect(result.entry.nextRunAtMs).toBe(expectedNext);
    expect(find()?.schedule).toEqual({ kind: "cron", expr: "0 18 * * *" });
    expect(scheduler.getState(JOB_ID)?.nextRunAtMs).toBe(expectedNext);
    expect(idles().length - before).toBe(1);
    expect(idles().at(-1)?.nextRunAtMs).toBe(expectedNext);
    scheduler.stop();
  });

  it("T-308 S1 every 규칙에서 cron 규칙으로도 바뀐다", () => {
    const { scheduler, find } = setup();
    scheduler.start([]);
    scheduler.addJob(job());
    const result = scheduler.updateJob(JOB_ID, { schedule: { kind: "cron", expr: "0 18 * * *" } });
    expect(result.ok).toBe(true);
    expect(find()?.schedule).toEqual({ kind: "cron", expr: "0 18 * * *" });
    expect(scheduler.getState(JOB_ID)?.nextRunAtMs).toBe(new Date(2026, 9, 26, 18, 0, 0).getTime());
    scheduler.stop();
  });

  describe("T-308 S2 이력·출처 유지", () => {
    let dataDir: string;
    beforeEach(() => {
      dataDir = makeTempDir("sponge-cron-update-s2-");
    });
    afterEach(() => cleanupDir(dataDir));

    it("T-308 S2 lastRun 이 있는 job 의 prompt 를 바꿔도 id·이력·출처 동일, onJobRemoved 0회", async () => {
      const logger = new InMemoryStructuredLogger();
      const lastRunStore = new FileCronLastRunStore({ dataDir, logger });
      const onJobRemoved = vi.fn();
      const submit = vi.fn((p: Submit) => p.onAccepted?.());
      const scheduler = new CronScheduler({
        locale: "ko",
        pipeline: { submit } as never,
        logger,
        onJobRemoved,
        jobStore: new FileCronJobStore({ dataDir, logger }),
        lastRunStore,
      });
      scheduler.start([]);
      scheduler.addJob(job());
      await vi.advanceTimersByTimeAsync(HOUR + 1000);
      const runKey = (submit.mock.calls[0]![0] as Submit).sessionKey;
      scheduler.settleRun(runKey, "completed", "첫 줄");
      const before = scheduler.listJobs().find((j) => j.id === JOB_ID)!;
      expect(before.lastRun).toBeDefined();

      const result = scheduler.updateJob(JOB_ID, { message: "NEW" });
      expect(result.ok).toBe(true);
      const after = scheduler.listJobs().find((j) => j.id === JOB_ID)!;
      expect(after.prompt).toBe("NEW");
      expect(after.id).toBe(before.id);
      expect(after.lastRun).toEqual(before.lastRun);
      expect(after.lastSubmission).toBe(before.lastSubmission);
      expect(after.origin).toEqual(before.origin);
      expect(after.sessionKey).toBe(before.sessionKey);
      expect(lastRunStore.read(PROJECT, JOB_ID)).toEqual(before.lastRun);
      expect(onJobRemoved).not.toHaveBeenCalled();
      scheduler.stop();
    });
  });

  it("T-308 S3 저장 실패: save-failed, 메모리 job·다음 시각 불변, cron.persist.save_failed", () => {
    const mem = memoryStore();
    const { scheduler, logger, find } = setup({ jobStore: mem.store });
    scheduler.start([]);
    scheduler.addJob(job({ schedule: { kind: "cron", expr: "0 * * * *" } }));
    const beforeJob = structuredClone(find());
    const beforeNext = scheduler.getState(JOB_ID)?.nextRunAtMs;
    mem.breakSaving();
    const result = scheduler.updateJob(JOB_ID, { message: "NEW", schedule: { kind: "cron", expr: "0 18 * * *" } });
    expect(result).toEqual({ ok: false, reason: "save-failed" });
    expect(find()).toEqual(beforeJob);
    expect(scheduler.getState(JOB_ID)?.nextRunAtMs).toBe(beforeNext);
    expect(logger.snapshot().filter((e) => e.event === "cron.persist.save_failed")).toHaveLength(1);
    scheduler.stop();
  });

  describe("T-308 S4 영속 반영", () => {
    let dataDir: string;
    beforeEach(() => {
      dataDir = makeTempDir("sponge-cron-update-s4-");
    });
    afterEach(() => cleanupDir(dataDir));

    it("T-308 S4 갱신 뒤 새 스케줄러가 복원한 job = 갱신된 값, 같은 id, 중복 없음", () => {
      const first = setup({ jobStore: new FileCronJobStore({ dataDir, logger: new InMemoryStructuredLogger() }) });
      first.scheduler.start([]);
      first.scheduler.addJob(job({ schedule: { kind: "cron", expr: "0 * * * *" } }));
      const updated = first.scheduler.updateJob(JOB_ID, {
        message: "NEW",
        name: "새 이름",
        schedule: { kind: "cron", expr: "0 18 * * *" },
      });
      expect(updated.ok).toBe(true);
      first.scheduler.stop();

      const second = setup({ jobStore: new FileCronJobStore({ dataDir, logger: new InMemoryStructuredLogger() }) });
      second.scheduler.start([]);
      const restored = second.scheduler.listJobs();
      expect(restored.map((j) => j.id)).toEqual([JOB_ID]);
      expect(restored[0]).toMatchObject({ prompt: "NEW", name: "새 이름", schedule: { kind: "cron", expr: "0 18 * * *" } });
      second.scheduler.stop();
    });
  });

  it("T-308 S5 없는 id 는 not-found, 설정 파일 예약은 config, 영속 쓰기 0회", () => {
    const mem = memoryStore();
    const { scheduler } = setup({ jobStore: mem.store });
    scheduler.start([job({ id: "cfg", schedule: { kind: "cron", expr: "0 9 * * *" } })]);
    mem.save.mockClear();
    expect(scheduler.updateJob("nope", { message: "X" })).toEqual({ ok: false, reason: "not-found" });
    expect(scheduler.updateJob("cfg", { message: "X" })).toEqual({ ok: false, reason: "config" });
    expect(mem.save).not.toHaveBeenCalled();
    expect(scheduler.listJobs().find((j) => j.id === "cfg")?.prompt).toBe("OLD");
    scheduler.stop();
  });

  describe("실행 중 갱신과 실행 뒤 판정 (D3)", () => {
    /** submit 이 접수를 미뤄 두어 executeJob 이 runJob 에서 기다리게 한다. */
    function holding() {
      let accept: (() => void) | undefined;
      const s = setup({ submit: (p) => void (accept = () => p.onAccepted?.()) });
      // Accepting ends executeJob's bookkeeping; settleRun ends the run itself (a finished one-shot waits for it).
      return {
        ...s,
        finish: () => {
          accept?.();
        },
        settle: () => s.scheduler.settleRun((s.submit.mock.calls[0]![0] as Submit).sessionKey, "completed"),
      };
    }

    it("T-308 S6 실행 중 규칙을 바꾸면 실행이 끝난 뒤 다음 실행은 새 규칙 기준", async () => {
      const s = holding();
      s.scheduler.start([]);
      s.scheduler.addJob(job({ schedule: { kind: "cron", expr: "0 * * * *" } }));
      await vi.advanceTimersByTimeAsync(HOUR + 1000); // 10:00 발동, 접수 대기 중
      expect(s.submit).toHaveBeenCalledTimes(1);
      expect(s.scheduler.getState(JOB_ID)?.runningAtMs).toBeDefined();
      const result = s.scheduler.updateJob(JOB_ID, { schedule: { kind: "cron", expr: "30 20 * * *" } });
      expect(result.ok).toBe(true);
      s.finish();
      await vi.advanceTimersByTimeAsync(10);
      const expected = new Date(2026, 9, 26, 20, 30, 0).getTime();
      expect(s.scheduler.getState(JOB_ID)?.runningAtMs).toBeUndefined();
      expect(s.scheduler.getState(JOB_ID)?.nextRunAtMs).toBe(expected);
      expect(s.find()?.schedule).toEqual({ kind: "cron", expr: "30 20 * * *" });
      s.scheduler.stop();
    });

    it("T-308 S7 at 실행 중 미래 at 로 바꾸면 실행 뒤 job 이 남고 다음 실행 = 새 at", async () => {
      const s = holding();
      s.scheduler.start([]);
      s.scheduler.addJob(job({ schedule: { kind: "at", at: at(9, 1) } }));
      await vi.advanceTimersByTimeAsync(61_000);
      expect(s.submit).toHaveBeenCalledTimes(1);
      const newAt = at(15, 0);
      expect(s.scheduler.updateJob(JOB_ID, { schedule: { kind: "at", at: newAt } }).ok).toBe(true);
      s.finish();
      await vi.advanceTimersByTimeAsync(10);
      s.settle();
      expect(s.find()).toBeDefined();
      expect(s.find()?.schedule).toEqual({ kind: "at", at: newAt });
      expect(s.scheduler.getState(JOB_ID)?.nextRunAtMs).toBe(Date.parse(newAt));
      s.scheduler.stop();
    });

    it("T-308 S8 대조: 갱신 없이 at 이 실행되면 실행 뒤 제거된다", async () => {
      const s = holding();
      s.scheduler.start([]);
      s.scheduler.addJob(job({ schedule: { kind: "at", at: at(9, 1) } }));
      await vi.advanceTimersByTimeAsync(61_000);
      s.finish();
      await vi.advanceTimersByTimeAsync(10);
      s.settle();
      expect(s.find()).toBeUndefined();
      expect(s.scheduler.getState(JOB_ID)).toBeUndefined();
      s.scheduler.stop();
    });
  });

  describe("T-308 S9 감시 경로 변경", () => {
    let dataDir: string;
    beforeEach(() => {
      dataDir = makeTempDir("sponge-cron-update-s9-");
    });
    afterEach(() => cleanupDir(dataDir));

    function watched() {
      const logger = new InMemoryStructuredLogger();
      const watchStore = new FileCronWatchStore({ dataDir, logger: logger.child({ component: "cron-watch" }) });
      watchStore.writeCursor(PROJECT, JOB_ID, 12345);
      const s = setup({ extra: { watchStore } });
      s.scheduler.start([]);
      s.scheduler.addJob(job({ schedule: { kind: "cron", expr: "0 * * * *" }, watch: ["daily/out"] }));
      return { ...s, watchStore };
    }

    it("T-308 S9 경로가 바뀌면 감시 커서를 지운다", () => {
      const s = watched();
      expect(s.watchStore.readCursor(PROJECT, JOB_ID)).toBe(12345);
      expect(s.scheduler.updateJob(JOB_ID, { watch: ["daily/other"] }).ok).toBe(true);
      expect(s.watchStore.readCursor(PROJECT, JOB_ID)).toBeUndefined();
      expect(s.find()?.watch).toEqual(["daily/other"]);
      s.scheduler.stop();
    });

    it("T-308 S9 경로 그대로 다른 칸만 바꾸면 커서가 남는다", () => {
      const s = watched();
      expect(s.scheduler.updateJob(JOB_ID, { message: "NEW", watch: ["daily/out"] }).ok).toBe(true);
      expect(s.watchStore.readCursor(PROJECT, JOB_ID)).toBe(12345);
      expect(s.scheduler.updateJob(JOB_ID, { message: "NEWER" }).ok).toBe(true);
      expect(s.watchStore.readCursor(PROJECT, JOB_ID)).toBe(12345);
      s.scheduler.stop();
    });
  });
});
