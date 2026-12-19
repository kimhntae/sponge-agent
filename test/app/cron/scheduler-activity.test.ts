import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import type { CronActivityPayload } from "../../../src/contracts/cron/activity.js";
import type { PersistedCronJob } from "../../../src/contracts/cron/persisted.js";
import type { CronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

// T-185 — the status bar's schedule events follow the actual run and the job's project.

type Submit = { sessionKey: string; onAccepted?: () => void; onSkipped?: () => void };

const everyMinute = { kind: "every" as const, everyMs: 60_000 };

function setup(opts: { submit?: (p: Submit) => void; jobStore?: CronJobStore } = {}) {
  const events: CronActivityPayload[] = [];
  const submit = vi.fn(opts.submit ?? ((p: Submit) => p.onAccepted?.()));
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger: new InMemoryStructuredLogger(),
    onActivity: (e) => events.push(e),
    ...(opts.jobStore ? { jobStore: opts.jobStore } : {}),
  });
  const keyOf = (n = 0) => (submit.mock.calls[n]![0] as Submit).sessionKey;
  const idles = () => events.filter((e) => e.status === "idle");
  return { scheduler, submit, events, keyOf, idles };
}

const job = (over: Partial<CronJob> = {}): CronJob => ({
  id: "j1",
  name: "브리핑",
  enabled: true,
  schedule: everyMinute,
  message: "MSG",
  sessionKey: "project:alpha:cli:main",
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 26, 9, 0, 0));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("CronScheduler — cronActivity 시점 (T-185)", () => {
  it("C-5 모든 이벤트에 예약의 원래 세션 키 프로젝트가 실린다", async () => {
    const { scheduler, events, keyOf } = setup();
    scheduler.start([]);
    scheduler.addJob(job());
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.settleRun(keyOf(), "completed");
    scheduler.removeJob("j1");
    scheduler.stop();
    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(events.every((e) => e.projectId === "alpha")).toBe(true);
  });

  it("C-6 접수 뒤 run 종료 신호 전까지 idle 이 없고, 종료 뒤 다음 회차를 단 idle 이 1회", async () => {
    const { scheduler, events, keyOf, idles } = setup();
    scheduler.start([job()]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(events.map((e) => e.status)).toEqual(["running"]);
    expect(scheduler.jobSnapshotsFor("alpha")).toEqual([{ jobId: "j1", running: true }]);

    scheduler.settleRun(keyOf(), "completed");
    expect(idles()).toHaveLength(1);
    expect(typeof idles()[0]!.nextRunAtMs).toBe("number");
    expect(idles()[0]!.nextRunAtMs!).toBeGreaterThan(Date.now());
    // A second settle signal is harmless.
    scheduler.settleRun(keyOf(), "completed");
    expect(idles()).toHaveLength(1);
    scheduler.stop();
  });

  it("C-6 실패·중단으로 끝난 run 도 종료 신호에서 idle 1회", async () => {
    const { scheduler, keyOf, idles } = setup();
    scheduler.start([job()]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.settleRun(keyOf(), "failed");
    expect(idles()).toHaveLength(1);
    scheduler.stop();
  });

  it("C-7 run 이 접수 처리보다 먼저 끝나도 idle 은 1회, running 이 남지 않는다", async () => {
    let scheduler!: CronScheduler;
    const s = setup({
      submit: (p) => {
        p.onAccepted?.();
        // The run ends before executeJob's own bookkeeping continues.
        scheduler.settleRun(p.sessionKey, "completed");
      },
    });
    scheduler = s.scheduler;
    scheduler.start([job()]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(s.events.map((e) => e.status)).toEqual(["running", "idle"]);
    expect(typeof s.idles()[0]!.nextRunAtMs).toBe("number");
    expect(scheduler.jobSnapshotsFor("alpha")[0]!.running).toBe(false);
    scheduler.stop();
  });

  it("C-7 1회 예약이 접수 처리보다 먼저 끝나도 지워지고 칸을 비우는 idle 1회", async () => {
    let scheduler!: CronScheduler;
    const s = setup({
      submit: (p) => {
        p.onAccepted?.();
        scheduler.settleRun(p.sessionKey, "completed");
      },
    });
    scheduler = s.scheduler;
    scheduler.start([job({ schedule: { kind: "at", at: new Date(2026, 9, 26, 9, 1, 0).toISOString() } })]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(s.idles()).toHaveLength(1);
    expect(s.idles()[0]).not.toHaveProperty("nextRunAtMs");
    expect(scheduler.listJobs()).toHaveLength(0);
    scheduler.stop();
  });

  it("C-8 1회 예약: running → 종료 신호 → nextRunAtMs 없는 idle 1회, 목록에서 빠진다", async () => {
    const { scheduler, events, keyOf, idles } = setup();
    scheduler.start([job({ schedule: { kind: "at", at: new Date(2026, 9, 26, 9, 1, 0).toISOString() } })]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(events.map((e) => e.status)).toEqual(["running"]);
    scheduler.settleRun(keyOf(), "completed");
    expect(idles()).toHaveLength(1);
    expect(idles()[0]).not.toHaveProperty("nextRunAtMs");
    expect(scheduler.listJobs()).toHaveLength(0);
    scheduler.stop();
  });

  it("C-9 접수 뒤 종료 전 삭제 → 칸을 비우는 idle 1회, 뒤늦은 종료 신호는 아무것도 내지 않는다", async () => {
    const { scheduler, events, keyOf, idles } = setup();
    scheduler.start([job()]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(scheduler.removeJob("j1")).toEqual({ ok: true });
    scheduler.settleRun(keyOf(), "completed");
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();
    expect(idles()).toHaveLength(1);
    expect(idles()[0]).not.toHaveProperty("nextRunAtMs");
    expect(events.at(-1)).toEqual(idles()[0]);
  });

  it("C-10 바쁜 세션이라 건너뛰면 종료 신호를 기다리지 않고 바로 idle", async () => {
    const { scheduler, events } = setup({ submit: (p) => p.onSkipped?.() });
    scheduler.start([job()]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();
    expect(events.map((e) => e.status)).toEqual(["running", "idle"]);
    expect(typeof events[1]!.nextRunAtMs).toBe("number");
  });

  it("C-10 접수 실패(submit 예외)도 바로 idle", async () => {
    const { scheduler, events } = setup({
      submit: () => {
        throw new Error("boom");
      },
    });
    scheduler.start([job()]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();
    expect(events.map((e) => e.status)).toEqual(["running", "idle"]);
  });

  it("앞 run 이 다음 회차까지 이어져 그 회차가 건너뛰어져도 실행 중이 유지된다", async () => {
    let calls = 0;
    const { scheduler, keyOf, idles } = setup({
      submit: (p) => {
        calls += 1;
        if (calls === 1) p.onAccepted?.();
        else p.onSkipped?.();
      },
    });
    scheduler.start([job()]);
    await vi.advanceTimersByTimeAsync(61_000); // first run accepted, still going
    await vi.advanceTimersByTimeAsync(60_000); // next occurrence skipped as busy
    expect(calls).toBe(2);
    expect(idles()).toHaveLength(0);
    scheduler.settleRun(keyOf(), "completed");
    expect(idles()).toHaveLength(1);
    scheduler.stop();
  });

  it("C-11 등록은 다음 회차를 단 idle, 삭제는 다음 회차 없는 idle", () => {
    const { scheduler, events } = setup();
    scheduler.start([]);
    scheduler.addJob(job());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ jobId: "j1", status: "idle", projectId: "alpha" });
    expect(events[0]!.nextRunAtMs).toBe(Date.now() + 60_000);
    scheduler.removeJob("j1");
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ jobId: "j1", status: "idle" });
    expect(events[1]).not.toHaveProperty("nextRunAtMs");
  });

  it("C-11 복원된 예약도 다음 회차를 단 idle 을 낸다", () => {
    const saved: PersistedCronJob[] = [
      { id: "r1", name: "복원", schedule: everyMinute, message: "M", sessionKey: "project:alpha:cli:main" },
    ];
    const jobStore: CronJobStore = { load: () => ({ ok: true, jobs: [...saved] }), save: () => {} };
    const { scheduler, events } = setup({ jobStore });
    scheduler.start([]);
    scheduler.stop();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ jobId: "r1", status: "idle", projectId: "alpha" });
    expect(typeof events[0]!.nextRunAtMs).toBe("number");
  });

  it("C-12 스냅샷은 그 프로젝트 예약만 — 대기는 다음 회차, 실행 중은 running 만", async () => {
    let accept = true;
    const { scheduler } = setup({
      submit: (p) => {
        if (accept) p.onAccepted?.();
      },
    });
    scheduler.start([]);
    scheduler.addJob(job({ id: "a-run" }));
    scheduler.addJob(job({ id: "b-job", sessionKey: "project:beta:cli:main" }));
    await vi.advanceTimersByTimeAsync(61_000); // both accepted, runs still going
    accept = false;
    scheduler.addJob(job({ id: "a-wait", schedule: { kind: "every", everyMs: 5 * 60_000 } }));

    const snap = scheduler.jobSnapshotsFor("alpha");
    expect(snap.map((s) => s.jobId).sort()).toEqual(["a-run", "a-wait"]);
    expect(snap.find((s) => s.jobId === "a-run")).toEqual({ jobId: "a-run", running: true });
    expect(snap.find((s) => s.jobId === "a-wait")).toEqual({
      jobId: "a-wait",
      running: false,
      nextRunAtMs: Date.now() + 5 * 60_000,
    });
    expect(scheduler.jobSnapshotsFor("beta").map((s) => s.jobId)).toEqual(["b-job"]);
    expect(scheduler.jobSnapshotsFor("gamma")).toEqual([]);
    scheduler.stop();
  });
});

describe("CronScheduler — 바쁜 세션 처리 (T-217)", () => {
  it("예약 실행은 바쁘면 건너뛴다(세션 줄에서 기다리지 않는다)", async () => {
    const { scheduler, submit, keyOf } = setup();
    scheduler.start([]);
    scheduler.addJob(job());
    await vi.advanceTimersByTimeAsync(61_000);
    const params = submit.mock.calls[0]![0] as Submit & { skipIfBusy?: boolean };
    expect(params.skipIfBusy).toBe(true);
    scheduler.settleRun(keyOf(), "completed");
    scheduler.removeJob("j1");
    scheduler.stop();
  });
});
