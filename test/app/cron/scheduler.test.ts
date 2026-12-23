import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler, type CronMissedAtOptions, type CronSchedulerBaseDeps } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { PersistedCronJob } from "../../../src/contracts/cron/persisted.js";
import type { CronJobStore } from "../../../src/platform/cron/job-store.js";

function makeScheduler(submit = vi.fn(), extra?: Partial<CronSchedulerBaseDeps> & CronMissedAtOptions) {
  const pipeline = { submit } as never;
  const logger = new InMemoryStructuredLogger();
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline,
    logger,
    ...extra,
  });
  return { scheduler, submit, logger };
}

const everyMinute = { kind: "every" as const, everyMs: 60_000 };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 6, 6, 3, 0, 0));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("CronScheduler — message job (회귀)", () => {
  it("due한 message job은 pipeline.submit을 호출한다", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    const job: CronJob = {
      id: "j1",
      name: "job1",
      enabled: true,
      schedule: everyMinute,
      message: "MSG",
      sessionKey: "project:daily:cron:j1",
    };
    scheduler.start([job]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    expect(submit).toHaveBeenCalled();
    const arg = submit.mock.calls[0]![0] as { sessionKey: string; message: string };
    expect(arg.sessionKey).toBe("project:daily:cron:j1");
    expect(arg.message).toBe("MSG");
  });

  it("kind 미지정 잡도 message로 취급 (하위호환)", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    scheduler.start([
      { id: "j2", name: "j2", enabled: true, schedule: everyMinute, message: "X" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("비활성 잡은 실행되지 않는다", async () => {
    const { scheduler, submit } = makeScheduler();
    scheduler.start([
      { id: "j3", name: "j3", enabled: false, schedule: everyMinute, message: "X" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(120_000);
    scheduler.stop();
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("CronScheduler — at 미발화 복구 (WARN-R3)", () => {
  it("다운타임 중 지난 at 잡은 start 시 즉시 발화한다", async () => {
    const run = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(run);
    // 현재 시각(2026-07-06 03:00)보다 과거 시각의 at 잡
    const pastAt = { kind: "at" as const, at: "2026-07-06T02:00:00" };
    scheduler.start([
      { id: "a1", name: "reminder", enabled: true, schedule: pastAt, message: "MISSED" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();
    expect(run).toHaveBeenCalledTimes(1);
    const arg = run.mock.calls[0]![0] as { message: string };
    // 1시간 늦은 복구 발화라 원래 예정 시각 안내가 앞에 붙는다 (2026-10-09 cron-scheduled-at D5).
    expect(arg.message.endsWith("\n\nMISSED")).toBe(true);
    expect(arg.message).toContain("[Scheduled run notice]");
    expect(arg.message).toContain("1 hour late");
  });

  it("미래 at 잡은 즉시 발화하지 않는다", async () => {
    const { scheduler, submit } = makeScheduler();
    const futureAt = { kind: "at" as const, at: "2026-07-06T04:00:00" };
    scheduler.start([
      { id: "a2", name: "future", enabled: true, schedule: futureAt, message: "LATER" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("CronScheduler — atMissedPolicy notify (WARN-02)", () => {
  it('atMissedPolicy: "notify"면 실행하지 않고 알림기로 소유자에게만 알린다', async () => {
    const notify = vi.fn().mockResolvedValue(undefined);
    const { scheduler, submit, logger } = makeScheduler(vi.fn(), { atMissedPolicy: "notify" });
    const pastAt = { kind: "at" as const, at: "2026-07-06T02:00:00" };
    scheduler.start([
      { id: "a3", name: "reminder", enabled: true, schedule: pastAt, message: "MISSED" } as CronJob,
    ]);
    scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    expect(submit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toEqual({ kind: "owner", projectId: "daily" });
    expect(notify.mock.calls[0]![1]).toContain("reminder");
    const events = logger.snapshot().map((e) => e.event);
    expect(events).toContain("cron.at.missed_notify");
  });

  it("cron-name-prefix-verbatim 옛 cron: 접두사가 든 이름은 알림 문구에도 로그에도 저장된 그대로", async () => {
    const notify = vi.fn().mockResolvedValue(undefined);
    const { scheduler, logger } = makeScheduler(vi.fn(), { atMissedPolicy: "notify" });
    scheduler.start([
      { id: "a5", name: "cron: 브리핑", enabled: true, schedule: { kind: "at" as const, at: "2026-07-06T02:00:00" }, message: "MISSED" } as CronJob,
    ]);
    scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    const text = String(notify.mock.calls[0]![1]);
    expect(text).toContain('"cron: 브리핑"');
    const notified = logger.snapshot().find((e) => e.event === "cron.at.missed_notify");
    expect(notified).toMatchObject({ jobId: "a5", name: "cron: 브리핑" });
  });

  it("알림기가 reject 하면 삼키지 않고 경고를 남긴다 (원칙 3)", async () => {
    const notify = vi.fn().mockRejectedValue(new Error("telegram down"));
    const { scheduler, logger } = makeScheduler(vi.fn(), { atMissedPolicy: "notify" });
    scheduler.start([
      { id: "a4", name: "reminder", enabled: true, schedule: { kind: "at" as const, at: "2026-07-06T02:00:00" }, message: "MISSED" } as CronJob,
    ]);
    scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    const failed = logger.snapshot().find((e) => e.event === "cron.notice.notify_failed");
    expect(failed).toMatchObject({ level: "warn", address: "owner", projectId: "daily", error: "telegram down" });
  });
});

describe("CronScheduler — timeout wiring (ISSUE-01)", () => {
  it("job.timeoutSeconds가 pipeline.submit의 timeoutMs로 전달된다", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    const job: CronJob = {
      id: "j4",
      name: "job4",
      enabled: true,
      schedule: everyMinute,
      message: "MSG",
      timeoutSeconds: 5,
    };
    scheduler.start([job]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    const arg = submit.mock.calls[0]![0] as { timeoutMs: number };
    expect(arg.timeoutMs).toBe(5000);
  });

  it("timeoutSeconds 미설정 시 기본 10분이 timeoutMs로 전달된다", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    scheduler.start([
      { id: "j5", name: "j5", enabled: true, schedule: everyMinute, message: "MSG" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    const arg = submit.mock.calls[0]![0] as { timeoutMs: number };
    expect(arg.timeoutMs).toBe(10 * 60_000);
  });

  it("수락도 스킵도 통지하지 않는 제출은 timeoutSeconds 경과 후 error 처리된다 (백스톱)", async () => {
    const submit = vi.fn(() => {
      // onAccepted·onSkipped 어느 쪽도 호출되지 않는 병리적 경로
    });
    const { scheduler } = makeScheduler(submit);
    const job: CronJob = {
      id: "j6",
      name: "job6",
      enabled: true,
      schedule: everyMinute,
      message: "MSG",
      timeoutSeconds: 5,
    };
    scheduler.start([job]);
    await vi.advanceTimersByTimeAsync(61_000 + 5_000);
    const state = scheduler.getState("j6");
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(state?.consecutiveErrors).toBe(1);
    expect(state?.lastStatus).toBe("error");
  });
});

describe("CronScheduler — onActivity 훅 (CLI Ambient Status WS-2)", () => {
  it("U-1: 잡 시작 시 status=running으로 1회 호출된다", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const onActivity = vi.fn();
    const { scheduler } = makeScheduler(submit, { onActivity });
    const job: CronJob = {
      id: "j7",
      name: "증류",
      enabled: true,
      schedule: everyMinute,
      message: "MSG",
    };
    scheduler.start([job]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    const runningCalls = onActivity.mock.calls.filter(([e]) => e.status === "running");
    expect(runningCalls).toHaveLength(1);
    // T-185: every event names the job's project (the origin key's project — "daily" for a key-less job).
    expect(runningCalls[0]![0]).toEqual({ jobId: "j7", name: "증류", projectId: "daily", status: "running" });
  });

  it("U-2: 잡 성공 종료(run 종료 신호) 시 status=idle + nextRunAtMs로 1회 호출된다", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const onActivity = vi.fn();
    const { scheduler } = makeScheduler(submit, { onActivity });
    scheduler.start([
      { id: "j8", name: "증류", enabled: true, schedule: everyMinute, message: "MSG" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.settleRun((submit.mock.calls[0]![0] as { sessionKey: string }).sessionKey, "completed");
    scheduler.stop();

    const idleCalls = onActivity.mock.calls.filter(([e]) => e.status === "idle");
    expect(idleCalls).toHaveLength(1);
    expect(idleCalls[0]![0]).toMatchObject({ jobId: "j8", name: "증류", status: "idle" });
    expect(typeof idleCalls[0]![0].nextRunAtMs).toBe("number");
  });

  it("U-3: 잡 실패(backoff) 종료 시에도 status=idle로 호출된다", async () => {
    const submit = vi.fn(() => {
      // enqueue path: onAccepted is never invoked → timeout → error
    });
    const onActivity = vi.fn();
    const { scheduler } = makeScheduler(submit, { onActivity });
    const job: CronJob = {
      id: "j9",
      name: "증류",
      enabled: true,
      schedule: everyMinute,
      message: "MSG",
      timeoutSeconds: 5,
    };
    scheduler.start([job]);
    await vi.advanceTimersByTimeAsync(61_000 + 5_000);
    scheduler.stop();

    const idleCalls = onActivity.mock.calls.filter(([e]) => e.status === "idle");
    expect(idleCalls).toHaveLength(1);
    expect(idleCalls[0]![0]).toMatchObject({ jobId: "j9", status: "idle" });
  });

  it("U-4: onActivity 미지정 시 기존 동작 그대로(에러 없음)", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    scheduler.start([
      { id: "j10", name: "j10", enabled: true, schedule: everyMinute, message: "MSG" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("setOnActivity로 post-bind 주입해도 동일하게 호출된다 (gateway가 scheduler보다 나중에 만들어지는 부트스트랩 순서)", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    const onActivity = vi.fn();
    scheduler.setOnActivity(onActivity);
    scheduler.start([
      { id: "j11", name: "j11", enabled: true, schedule: everyMinute, message: "MSG" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.settleRun((submit.mock.calls[0]![0] as { sessionKey: string }).sessionKey, "completed");
    scheduler.stop();

    expect(onActivity.mock.calls.some(([e]) => e.status === "running")).toBe(true);
    expect(onActivity.mock.calls.some(([e]) => e.status === "idle")).toBe(true);
  });
});

describe("CronScheduler — 'at' job completion (WARN-03)", () => {
  it("완료 후 원본 job 객체를 변이하지 않는다 (job.enabled 그대로)", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    const atSchedule = { kind: "at" as const, at: new Date(2026, 6, 6, 3, 1, 0).toISOString() };
    const job: CronJob = {
      id: "j7",
      name: "job7",
      enabled: true,
      schedule: atSchedule,
      message: "MSG",
    };
    scheduler.start([job]);
    await vi.advanceTimersByTimeAsync(120_000);
    const key = (submit.mock.calls[0]![0] as { sessionKey: string }).sessionKey;
    // run이 끝나기 전에는 배달이 출처를 찾을 수 있어야 한다 (2026-09-28 F-8).
    expect(scheduler.getJobBySessionKey(key)?.id).toBe("j7");
    scheduler.settleRun(key, "completed");
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(job.enabled).toBe(true); // 원본 객체는 변이되지 않음
    // run 종료 신호 뒤 1회성 잡은 목록에서 내려간다 — state 자체가 사라진다.
    expect(scheduler.getState("j7")).toBeUndefined();
    expect(scheduler.listJobs()).toEqual([]);
  });
});
describe("CronScheduler — addJob/removeJob", () => {
  const msg = (id: string): CronJob => ({ id, name: id, enabled: true, schedule: everyMinute, message: "M" });

  it("addJob으로 런타임에 메시지 잡 추가·실행", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    scheduler.start([]);
    expect(scheduler.addJob(msg("m1"))).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();
    expect(submit).toHaveBeenCalled();
  });

  it("중복 id·비활성 잡은 addJob 거부", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([]);
    const job = msg("m2");
    expect(scheduler.addJob(job)).toEqual({ ok: true });
    expect(scheduler.addJob(job)).toEqual({ ok: false, reason: "rejected" });
    expect(
      scheduler.addJob({ ...job, id: "m3", enabled: false }),
    ).toEqual({ ok: false, reason: "rejected" });
    scheduler.stop();
  });

  it("removeJob 후 실행되지 않는다", async () => {
    const { scheduler, submit } = makeScheduler();
    scheduler.start([]);
    scheduler.addJob(msg("m4"));
    expect(scheduler.removeJob("m4")).toEqual({ ok: true });
    expect(scheduler.removeJob("m4")).toEqual({ ok: false, reason: "not-found" });
    await vi.advanceTimersByTimeAsync(120_000);
    scheduler.stop();
    expect(submit).not.toHaveBeenCalled();
  });
});

// The scheduler holds user schedules only; sponge's upkeep moved to the system job queue.
describe("CronScheduler — jobCounts (Gateway 상주 사유 표시용)", () => {
  const message = (id: string): CronJob => ({
    id,
    name: id,
    enabled: true,
    schedule: everyMinute,
    message: "MSG",
    sessionKey: `project:daily:cron:${id}`,
  });

  it("U-13 잡이 없으면 0이다", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([]);
    expect(scheduler.jobCounts).toEqual({ user: 0 });
    scheduler.stop();
  });

  it("U-15·U-16 추가·삭제가 즉시 반영되고 listJobs 수와 같다", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([message("a")]);
    scheduler.addJob(message("b"));
    expect(scheduler.jobCounts).toEqual({ user: 2 });
    scheduler.removeJob("a");
    expect(scheduler.jobCounts).toEqual({ user: 1 });
    expect(scheduler.listJobs()).toHaveLength(1);
    scheduler.stop();
  });
});

describe("CronScheduler — 잡 제거 훅과 건수 (idle 재판정의 원천)", () => {
  const message = (id: string): CronJob => ({
    id, name: id, enabled: true, schedule: everyMinute, message: "MSG", sessionKey: `project:daily:cron:${id}`,
  });

  it("V-31 제거 훅이 불리는 시점에 jobCounts는 이미 줄어 있고, 없는 id는 훅을 부르지 않는다", () => {
    const { scheduler } = makeScheduler();
    const seen: number[] = [];
    scheduler.setOnJobRemoved(() => seen.push(scheduler.jobCounts.user));
    scheduler.start([message("a"), message("b")]);
    expect(scheduler.removeJob("a")).toEqual({ ok: true });
    expect(seen).toEqual([1]);
    expect(scheduler.removeJob("ghost")).toEqual({ ok: false, reason: "not-found" });
    expect(seen).toEqual([1]);
    scheduler.removeJob("b");
    expect(seen).toEqual([1, 0]);
    scheduler.stop();
  });
});

describe("CronScheduler — listJobs (claudecode CronList/CronDelete 미러링)", () => {
  it("U-3: sessionKey로 message job만 필터링", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([
      { id: "j1", name: "job1", enabled: true, schedule: everyMinute, message: "M", sessionKey: "s1" } as CronJob,
      { id: "j2", name: "job2", enabled: true, schedule: everyMinute, message: "M", sessionKey: "s2" } as CronJob,
    ]);

    const result = scheduler.listJobs("s1");
    scheduler.stop();

    expect(result).toHaveLength(1);
    // sessionKey는 runtime.run()과 같은 함수로 정규화돼 나온다.
    expect(result[0]).toMatchObject({ id: "j1", name: "job1", sessionKey: "project:daily:s1" });
  });

  it("U-4: sessionKey 미지정 시 전체 message job 반환", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([
      { id: "j1", name: "job1", enabled: true, schedule: everyMinute, message: "M", sessionKey: "s1" } as CronJob,
      { id: "j2", name: "job2", enabled: true, schedule: everyMinute, message: "M", sessionKey: "s2" } as CronJob,
    ]);

    const result = scheduler.listJobs();
    scheduler.stop();

    expect(result.map((j) => j.id).sort()).toEqual(["j1", "j2"]);
  });

  it("T-193 S1~S3 cron 잡의 tz 만 엔트리에 실리고, tz 없는 cron 잡·한 번짜리는 tz 가 없다", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([
      { id: "ny", name: "ny", enabled: true, schedule: { kind: "cron", expr: "0 9 * * *", tz: "America/New_York" }, message: "M", sessionKey: "s1" } as CronJob,
      { id: "plain", name: "plain", enabled: true, schedule: everyMinute, message: "M", sessionKey: "s1" } as CronJob,
      { id: "once", name: "once", enabled: true, schedule: { kind: "at", at: new Date(Date.now() + 3600_000).toISOString() }, message: "M", sessionKey: "s1" } as CronJob,
    ]);
    const byId = new Map(scheduler.listJobs().map((j) => [j.id, j]));
    scheduler.stop();
    expect(byId.get("ny")?.tz).toBe("America/New_York");
    expect(byId.get("plain")).not.toHaveProperty("tz");
    expect(byId.get("once")).not.toHaveProperty("tz");
  });

  const cfgJob = { id: "cfg", name: "cfg", enabled: true, schedule: everyMinute, message: "M", sessionKey: "s1" } as CronJob;
  const addedJob = { id: "added", name: "added", enabled: true, schedule: everyMinute, message: "M", sessionKey: "s1" } as CronJob;

  it("T-271 S1 설정 파일 잡에만 fromConfig 가 붙고 addJob 잡에는 없다", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([cfgJob]);
    scheduler.addJob(addedJob);
    const byId = new Map(scheduler.listJobs().map((j) => [j.id, j]));
    scheduler.stop();
    expect(byId.get("cfg")?.fromConfig).toBe(true);
    expect(byId.get("added")).not.toHaveProperty("fromConfig");
  });

  it("T-271 S2·S3 복원 잡에는 fromConfig 가 없고, 재시작 뒤에도 설정 파일 잡만 표시된다", () => {
    const mem = makeMemoryStore([
      { id: "restored", name: "restored", schedule: everyMinute, message: "M", sessionKey: "project:daily:tg:1" },
    ]);
    const { scheduler } = makeScheduler(undefined, { jobStore: mem.store });
    for (let round = 0; round < 2; round += 1) {
      scheduler.start([cfgJob]);
      const byId = new Map(scheduler.listJobs().map((j) => [j.id, j]));
      expect(byId.get("cfg")?.fromConfig).toBe(true);
      expect(byId.get("restored")).toBeDefined();
      expect(byId.get("restored")).not.toHaveProperty("fromConfig");
    }
    scheduler.stop();
  });

  it("T-271 S4 세션 키로 거른 결과에도 같은 fromConfig 값이 실린다", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([cfgJob]);
    scheduler.addJob(addedJob);
    const byId = new Map(scheduler.listJobs("s1").map((j) => [j.id, j]));
    scheduler.stop();
    expect(byId.get("cfg")?.fromConfig).toBe(true);
    expect(byId.get("added")).not.toHaveProperty("fromConfig");
  });

  it("T-307 S1 cron 잡 — prompt 는 message, schedule 은 반복 규칙 원본", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([
      { id: "c", name: "c", enabled: true, schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "Asia/Seoul" }, message: "평일 아침 브리핑\n두 줄째", sessionKey: "s1" } as CronJob,
    ]);
    const [entry] = scheduler.listJobs();
    scheduler.stop();
    expect(entry).toMatchObject({ prompt: "평일 아침 브리핑\n두 줄째", schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "Asia/Seoul" } });
  });

  it("T-307 S2 at 잡·every 설정 잡도 schedule 을 그대로", () => {
    const at = new Date(Date.now() + 3600_000).toISOString();
    const { scheduler } = makeScheduler();
    scheduler.start([
      { id: "once", name: "once", enabled: true, schedule: { kind: "at", at }, message: "M", sessionKey: "s1" } as CronJob,
      { id: "ev", name: "ev", enabled: true, schedule: { kind: "every", everyMs: 3_600_000 }, message: "M", sessionKey: "s1" } as CronJob,
    ]);
    const byId = new Map(scheduler.listJobs().map((j) => [j.id, j]));
    scheduler.stop();
    expect(byId.get("once")?.schedule).toEqual({ kind: "at", at });
    expect(byId.get("ev")?.schedule).toEqual({ kind: "every", everyMs: 3_600_000 });
  });

  it("T-307 S3 watch·origin·timeoutSeconds·model 이 값 그대로 실린다", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([]);
    scheduler.addJob({
      id: "w", name: "w", enabled: true, schedule: { kind: "cron", expr: "0 9 * * *" }, message: "M",
      sessionKey: "project:daily:tg:1", origin: { channelType: "telegram", sessionKey: "project:daily:tg:1" },
      watch: ["daily/out"], timeoutSeconds: 300, model: "claude-sonnet-5-5",
    } as CronJob);
    const [entry] = scheduler.listJobs();
    scheduler.stop();
    expect(entry).toMatchObject({
      watch: ["daily/out"],
      origin: { channelType: "telegram", sessionKey: "project:daily:tg:1" },
      timeoutSeconds: 300,
      model: "claude-sonnet-5-5",
    });
  });

  it("T-307 S4 선택 칸이 없는 잡은 키가 없고 기존 칸은 그대로", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([cfgJob]);
    const [entry] = scheduler.listJobs();
    scheduler.stop();
    for (const k of ["watch", "origin", "timeoutSeconds", "model"]) expect(entry).not.toHaveProperty(k);
    expect(entry).toMatchObject({ id: "cfg", name: "cfg", sessionKey: "project:daily:s1", fromConfig: true, prompt: "M" });
  });
});

// ---------------------------------------------------------------------------
// 재시작 후 영속성 (런타임 추가 잡)
// ---------------------------------------------------------------------------

/** 프로세스 재시작을 흉내내려면 스케줄러는 새로 만들되 저장소는 살아 있어야 한다. */
function makeMemoryStore(initial: PersistedCronJob[] = []) {
  let saved: PersistedCronJob[] = [...initial];
  let failNextSave = false;
  return {
    store: {
      load: (): { ok: true; jobs: PersistedCronJob[] } => ({ ok: true, jobs: [...saved] }),
      save: (jobs: PersistedCronJob[]): void => {
        if (failNextSave) throw new Error("disk full");
        saved = [...jobs];
      },
    } satisfies CronJobStore,
    get saved() {
      return saved;
    },
    breakSaving(): void {
      failNextSave = true;
    },
  };
}

const mirrorJob = (over: Partial<CronJob> = {}): CronJob => ({
  id: "cc-cron:tu1",
  name: "CronCreate: 브리핑",
  enabled: true,
  schedule: everyMinute,
  message: "브리핑",
  sessionKey: "project:daily:tg:1",
  ...over,
});

describe("CronScheduler — 런타임 잡 영속성", () => {
  it("런타임에 추가한 메시지 잡이 저장된다", () => {
    const mem = makeMemoryStore();
    const { scheduler } = makeScheduler(vi.fn(), { jobStore: mem.store });
    scheduler.start([]);
    scheduler.addJob(mirrorJob());
    scheduler.stop();

    expect(mem.saved).toHaveLength(1);
    expect(mem.saved[0]).toMatchObject({ id: "cc-cron:tu1", message: "브리핑", sessionKey: "project:daily:tg:1" });
  });

  it("config 잡은 저장하지 않는다 — 매 기동마다 설정에서 다시 읽힌다", () => {
    const mem = makeMemoryStore();
    const { scheduler } = makeScheduler(vi.fn(), { jobStore: mem.store });
    scheduler.start([mirrorJob({ id: "config-job" })]);
    scheduler.stop();

    expect(mem.saved).toEqual([]);
  });

  it("재시작 후 저장된 잡이 복원되고 실제로 발화한다", async () => {
    const mem = makeMemoryStore();

    // 1회차 프로세스
    const first = makeScheduler(vi.fn(), { jobStore: mem.store });
    first.scheduler.start([]);
    first.scheduler.addJob(mirrorJob());
    first.scheduler.stop();

    // 2회차 프로세스 — 같은 저장소, 새 스케줄러
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const second = makeScheduler(submit, { jobStore: mem.store });
    second.scheduler.start([]);

    expect(second.scheduler.listJobs("project:daily:tg:1")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(61_000);
    second.scheduler.stop();

    expect(submit).toHaveBeenCalled();
    expect((submit.mock.calls[0]![0] as { message: string }).message).toBe("브리핑");
  });

  it("제거한 잡은 재시작 후 되살아나지 않는다", () => {
    const mem = makeMemoryStore();
    const first = makeScheduler(vi.fn(), { jobStore: mem.store });
    first.scheduler.start([]);
    first.scheduler.addJob(mirrorJob());
    expect(first.scheduler.removeJob("cc-cron:tu1")).toEqual({ ok: true });
    first.scheduler.stop();

    expect(mem.saved).toEqual([]);

    const second = makeScheduler(vi.fn(), { jobStore: mem.store });
    second.scheduler.start([]);
    expect(second.scheduler.listJobs()).toEqual([]);
    second.scheduler.stop();
  });

  it("S-1 복원한 잡은 목록에 오르고, 복원 로그가 정확히 1건 restored 건수를 담는다", () => {
    const stored: PersistedCronJob = {
      id: "cron:restored",
      name: "복원 잡",
      schedule: { kind: "every", everyMs: 60_000 },
      message: "restored",
      sessionKey: "project:daily:tg:1",
    };
    const mem = makeMemoryStore([stored]);
    const { scheduler, logger } = makeScheduler(vi.fn(), { jobStore: mem.store });
    scheduler.start([]);
    const ids = scheduler.listJobs().map((job) => job.id);
    scheduler.stop();

    expect(ids).toEqual(["cron:restored"]);
    const restoredLogs = logger.snapshot().filter((e) => e.event === "cron.persist.restored");
    expect(restoredLogs).toHaveLength(1);
    expect(restoredLogs[0]).toMatchObject({ restored: 1 });
  });

  it("저장소가 파손돼도 기동은 계속된다 (경고만)", () => {
    const broken: CronJobStore = {
      load: () => ({ ok: false, reason: "JSON 파싱 실패" }),
      save: () => {},
    };
    const { scheduler, logger } = makeScheduler(vi.fn(), { jobStore: broken });
    expect(() => scheduler.start([])).not.toThrow();
    scheduler.stop();

    expect(logger.snapshot().some((e) => e.event === "cron.persist.load_failed")).toBe(true);
  });

  it("저장 실패는 throw하지 않는다 — 잡은 메모리에서 정상 동작한다", () => {
    const mem = makeMemoryStore();
    const { scheduler, logger } = makeScheduler(vi.fn(), { jobStore: mem.store });
    scheduler.start([]);
    mem.breakSaving();

    expect(() => scheduler.addJob(mirrorJob())).not.toThrow();
    expect(scheduler.listJobs()).toHaveLength(1);
    expect(logger.snapshot().some((e) => e.event === "cron.persist.save_failed")).toBe(true);
    scheduler.stop();
  });

  it("config 잡과 id가 겹치면 복원하지 않는다 (중복 등록 방지)", () => {
    const mem = makeMemoryStore([
      {
        id: "shared-id",
        name: "저장된 쪽",
        schedule: { kind: "every", everyMs: 60_000 },
        message: "persisted",
        sessionKey: "project:daily:tg:1",
      },
    ]);
    const { scheduler } = makeScheduler(vi.fn(), { jobStore: mem.store });
    scheduler.start([mirrorJob({ id: "shared-id", message: "config", sessionKey: "project:main:cfg" })]);

    const jobs = scheduler.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.sessionKey).toBe("project:main:cfg");
    scheduler.stop();
  });

  it("jobStore 미지정 시 기존 동작 그대로 — 저장도 복원도 없다", () => {
    const { scheduler } = makeScheduler(vi.fn());
    scheduler.start([]);
    expect(() => scheduler.addJob(mirrorJob())).not.toThrow();
    expect(scheduler.listJobs()).toHaveLength(1);
    scheduler.stop();
  });
});

// ---------------------------------------------------------------------------
// 크론 시뮬레이션 리뷰 회귀 (2026-09-12)
// ---------------------------------------------------------------------------

describe("CronScheduler — 바쁜 세션 skip (큐에 쌓지 않는다)", () => {
  /** 세션이 바쁘면 skipIfBusy 제출이 onSkipped로 돌아온다. */
  function busySubmit(isBusy: () => boolean) {
    return vi.fn((p: { skipIfBusy?: boolean; onAccepted?: () => void; onSkipped?: () => void }) => {
      if (isBusy() && p.skipIfBusy) p.onSkipped?.();
      else p.onAccepted?.();
    });
  }

  it("skipIfBusy로 제출하고, 스킵되면 error가 아니라 skipped로 기록한다", async () => {
    let busy = true;
    const submit = busySubmit(() => busy);
    const { scheduler } = makeScheduler(submit);
    scheduler.start([
      { id: "s1", name: "s1", enabled: true, schedule: everyMinute, message: "MSG" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);

    expect(submit.mock.calls[0]![0]).toMatchObject({ skipIfBusy: true });
    // C7·TR-16 (T-1920·T-2020): a scheduled run sends the tool lines of its earlier runs as traces.
    expect(submit.mock.calls[0]![0]).toMatchObject({ pastToolLines: "trace" });
    // PL-11 (T-2153): and only the last five of those runs.
    expect(submit.mock.calls[0]![0]).toMatchObject({ pastRunLimit: 5 });
    const state = scheduler.getState("s1");
    expect(state?.lastStatus).toBe("skipped");
    expect(state?.consecutiveErrors).toBe(0); // 실패가 아니므로 백오프 없음

    // 세션이 풀리면 다음 주기에 실제로 발화한다.
    busy = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(scheduler.getState("s1")?.lastStatus).toBe("ok");
    scheduler.stop();
  });

  it("스킵된 1회성 잡은 유실되지 않고 짧은 간격으로 재시도한다", async () => {
    let busy = true;
    const submit = busySubmit(() => busy);
    const { scheduler } = makeScheduler(submit);
    scheduler.start([
      {
        id: "s2",
        name: "s2",
        enabled: true,
        schedule: { kind: "at", at: new Date(2026, 6, 6, 3, 1, 0).toISOString() },
        message: "MSG",
      } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(scheduler.getState("s2")?.lastStatus).toBe("skipped");

    busy = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(submit).toHaveBeenCalledTimes(2);
    // 재시도가 제출됐으므로 run이 끝나면 1회성 잡은 내려간다.
    scheduler.settleRun((submit.mock.calls[1]![0] as { sessionKey: string }).sessionKey, "completed");
    expect(scheduler.listJobs()).toEqual([]);
    scheduler.stop();
  });
});

describe("CronScheduler — 잡 간 격리 (한 잡이 다른 잡을 막지 않는다)", () => {
  it("같은 tick에 due한 잡은 앞 잡의 실행 시간을 기다리지 않는다", async () => {
    // The slow job's submission is never accepted, so it stays running until its timeout.
    const submit = vi.fn((p: { message: string; onAccepted?: () => void }) => {
      if (p.message !== "SLOW") p.onAccepted?.();
    });
    const { scheduler } = makeScheduler(submit);
    const slow: CronJob = {
      id: "slow",
      name: "slow",
      enabled: true,
      schedule: everyMinute,
      timeoutSeconds: 600,
      message: "SLOW",
    };
    const fast: CronJob = {
      id: "fast",
      name: "fast",
      enabled: true,
      schedule: everyMinute,
      message: "MSG",
    };
    scheduler.start([slow, fast]);
    await vi.advanceTimersByTimeAsync(61_000);

    // slow는 아직 돌고 있는데 fast는 이미 제출됐어야 한다.
    expect(scheduler.getState("slow")?.runningAtMs).toBeDefined();
    expect(scheduler.getState("fast")?.runningAtMs).toBeUndefined();
    expect(scheduler.getState("fast")?.lastStatus).toBe("ok");
    scheduler.stop();
  });
});

describe("CronScheduler — 1회성 잡 정리·복원 (시뮬레이션 리뷰)", () => {
  const atJob = (at: string): CronJob => ({
    id: "cron:one",
    name: "일회성",
    enabled: true,
    schedule: { kind: "at", at },
    message: "알림",
    sessionKey: "project:daily:main",
  });

  it("실행을 마친 1회성 잡은 저장소에서도 내려간다", async () => {
    const mem = makeMemoryStore();
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit, { jobStore: mem.store });
    scheduler.start([]);
    scheduler.addJob(atJob(new Date(2026, 6, 6, 3, 1, 0).toISOString()));
    expect(mem.saved).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(120_000);
    const key = (submit.mock.calls[0]![0] as { sessionKey: string }).sessionKey;
    expect(mem.saved).toHaveLength(1); // run이 끝나기 전에는 남아 있다
    scheduler.settleRun(key, "completed");
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(mem.saved).toEqual([]);
    expect(scheduler.listJobs()).toEqual([]);
  });

  it("F-8 run이 끝나기 전에는 잡·전용 세션이 남고, settleRun 뒤에 한 번만 정리된다", async () => {
    const removed: string[] = [];
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    scheduler.setOnJobRemoved((jobId) => removed.push(jobId));
    scheduler.start([]);
    scheduler.addJob(atJob(new Date(2026, 6, 6, 3, 1, 0).toISOString()));
    await vi.advanceTimersByTimeAsync(120_000);

    const key = (submit.mock.calls[0]![0] as { sessionKey: string }).sessionKey;
    expect(removed).toEqual([]); // run 도중 세션 정리 금지
    expect(scheduler.getJobBySessionKey(key)).toMatchObject({ id: "cron:one", name: "일회성" });

    scheduler.settleRun("project:daily:cron:다른-잡", "completed"); // 모르는 세션은 무시
    expect(removed).toEqual([]);
    scheduler.settleRun(key, "completed");
    scheduler.settleRun(key, "completed"); // 두 번째 신호는 무해
    scheduler.stop();

    expect(removed).toEqual(["cron:one"]);
    expect(scheduler.getJobBySessionKey(key)).toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(1); // 정산 대기 중 재발화 없음
  });

  it("다운타임 중 지나간 복원 잡도 즉시 발화한다 (run 정책) — 복원 경로에도 WARN-R3가 걸린다", async () => {
    const mem = makeMemoryStore([
      {
        id: "cron:missed",
        name: "놓친 예약",
        schedule: { kind: "at", at: new Date(2026, 6, 6, 2, 0, 0).toISOString() },
        message: "놓친 알림",
        sessionKey: "project:daily:main",
      },
    ]);
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit, { jobStore: mem.store });
    scheduler.start([]);
    await vi.advanceTimersByTimeAsync(1_000);
    scheduler.settleRun((submit.mock.calls[0]![0] as { sessionKey: string }).sessionKey, "completed");
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(1);
    // 1시간 늦은 복구 발화라 원래 예정 시각 안내가 앞에 붙는다 (2026-10-09 cron-scheduled-at D5).
    const restoredMessage = (submit.mock.calls[0]![0] as { message: string }).message;
    expect(restoredMessage.endsWith("\n\n놓친 알림")).toBe(true);
    expect(restoredMessage).toContain("[Scheduled run notice]");
    expect(mem.saved).toEqual([]); // 발화 후 정리까지
  });

  it('atMissedPolicy "notify"면 복원 잡을 되살리지 않고 통지만 한다', async () => {
    const mem = makeMemoryStore([
      {
        id: "cron:missed",
        name: "놓친 예약",
        schedule: { kind: "at", at: new Date(2026, 6, 6, 2, 0, 0).toISOString() },
        message: "놓친 알림",
        sessionKey: "project:daily:main",
      },
    ]);
    const notify = vi.fn().mockResolvedValue(undefined);
    const submit = vi.fn();
    const { scheduler } = makeScheduler(submit, {
      jobStore: mem.store,
      atMissedPolicy: "notify",
    });
    scheduler.start([]);
    scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(1_000);
    scheduler.stop();

    expect(submit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    // 다시 뜰 일이 없는 예약은 목록·파일 어디에도 남지 않는다.
    expect(scheduler.listJobs()).toEqual([]);
    expect(mem.saved).toEqual([]);
  });
});

describe("CronScheduler — 실행 중 제거", () => {
  it("실행 중 제거된 잡은 완료 시 상태도 활동도 되살리지 않는다", async () => {
    const onActivity = vi.fn();
    // The submission is never accepted, so the job stays running until its timeout.
    const { scheduler } = makeScheduler(vi.fn(), { onActivity });
    const slow: CronJob = {
      id: "slow",
      name: "slow",
      enabled: true,
      schedule: everyMinute,
      timeoutSeconds: 60,
      message: "SLOW",
    };
    scheduler.start([slow]);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(onActivity).toHaveBeenCalledWith(expect.objectContaining({ status: "running" }));

    expect(scheduler.removeJob("slow")).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    expect(scheduler.getState("slow")).toBeUndefined();
    // T-185: removal clears the job's entry with one idle that has no next run; nothing revives it after.
    const idleCalls = onActivity.mock.calls.filter(([e]) => e.status === "idle");
    expect(idleCalls).toHaveLength(1);
    expect(idleCalls[0]![0]).not.toHaveProperty("nextRunAtMs");
  });
});

describe("CronScheduler — sessionKey 정규화", () => {
  it("sessionKey 미지정 config 잡은 runtime과 같은 정규형 키로 제출된다", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    scheduler.start([
      { id: "j1", name: "job1", enabled: true, schedule: everyMinute, message: "MSG" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    // 예전 폴백은 `cron:j1`이었고, runtime.run()이 조용히 이 키로 정규화해
    // pipeline의 바쁜-세션 판정이 영원히 빗나갔다.
    expect((submit.mock.calls[0]![0] as { sessionKey: string }).sessionKey).toBe("project:daily:cron:j1");
    expect(scheduler.listJobs()[0]?.sessionKey).toBe("project:daily:cron:j1");
  });

  it("축약형 sessionKey도 정규화된다 — listJobs는 축약형 질의로도 찾는다", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([
      { id: "j1", name: "job1", enabled: true, schedule: everyMinute, message: "M", sessionKey: "main" } as CronJob,
    ]);
    expect(scheduler.listJobs("main")[0]?.sessionKey).toBe("project:daily:main");
    expect(scheduler.listJobs("project:daily:main")).toHaveLength(1);
    scheduler.stop();
  });

  it("저장되는 잡도 정규형 키로 남는다", () => {
    const mem = makeMemoryStore();
    const { scheduler } = makeScheduler(vi.fn(), { jobStore: mem.store });
    scheduler.start([]);
    scheduler.addJob(mirrorJob({ sessionKey: "daily-brief" }));
    scheduler.stop();

    expect(mem.saved[0]?.sessionKey).toBe("project:daily:daily-brief");
  });
});

// ---------------------------------------------------------------------------
// 격리 세션 (20260912_cron-isolated-session)
// ---------------------------------------------------------------------------

describe("CronScheduler — 실행 세션 격리", () => {
  const tgOrigin = { channelType: "telegram" as const, sessionKey: "project:daily:tg:99:topic:5" };

  it("T1.5: 출처가 사용자 세션이어도 실행은 잡 전용 세션에서 한다", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    scheduler.start([
      {
        id: "cron:abc",
        name: "브리핑",
        enabled: true,
        schedule: everyMinute,
        message: "MSG",
        sessionKey: tgOrigin.sessionKey,
        origin: tgOrigin,
      } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    const arg = submit.mock.calls[0]![0] as { sessionKey: string };
    expect(arg.sessionKey).toBe("project:daily:cron:abc");
    expect(arg.sessionKey).not.toBe(tgOrigin.sessionKey);
  });

  it("T1.6: 실행 세션의 프로젝트는 출처에서 파생된다 (경계 보존)", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    scheduler.start([
      {
        id: "cron:w1",
        name: "work",
        enabled: true,
        schedule: everyMinute,
        message: "M",
        origin: { channelType: "cli", sessionKey: "project:work:main" },
      } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();
    expect((submit.mock.calls[0]![0] as { sessionKey: string }).sessionKey).toBe("project:work:cron:w1");
  });

  it("T1.7: 같은 잡의 연속 실행은 같은 세션을 쓴다 (잡당 세션 유지)", async () => {
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit);
    scheduler.start([
      { id: "cron:k", name: "k", enabled: true, schedule: everyMinute, message: "M" } as CronJob,
    ]);
    await vi.advanceTimersByTimeAsync(61_000);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(2);
    const first = (submit.mock.calls[0]![0] as { sessionKey: string }).sessionKey;
    const second = (submit.mock.calls[1]![0] as { sessionKey: string }).sessionKey;
    expect(first).toBe(second);
  });

  it("T1.8(회귀): listJobs는 **출처 키**로 보고한다 — cron_list가 자기 예약을 찾을 수 있어야 한다", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([]);
    scheduler.addJob({
      id: "cron:abc",
      name: "브리핑",
      enabled: true,
      schedule: everyMinute,
      message: "M",
      sessionKey: tgOrigin.sessionKey,
      origin: tgOrigin,
    } as CronJob);

    expect(scheduler.listJobs(tgOrigin.sessionKey)).toHaveLength(1);
    // 실행 키로는 조회되지 않는다 — 실행 키는 소유 판정에 쓰지 않는다.
    expect(scheduler.listJobs("project:daily:cron:abc")).toHaveLength(0);
    scheduler.stop();
  });

  it("getJobBySessionKey: 실행 키로 잡을 찾고, config 잡은 origin이 없다(배달 안 함)", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([
      { id: "c1", name: "config", enabled: true, schedule: everyMinute, message: "M" } as CronJob,
    ]);
    expect(scheduler.getJobBySessionKey("project:daily:cron:c1")?.origin).toBeUndefined();
    scheduler.addJob({
      id: "cron:o", name: "o", enabled: true, schedule: everyMinute, message: "M", origin: tgOrigin,
    } as CronJob);
    expect(scheduler.getJobBySessionKey("project:daily:cron:o")).toEqual({
      id: "cron:o",
      name: "o",
      origin: tgOrigin,
    });
    expect(scheduler.getJobBySessionKey("project:daily:main")).toBeUndefined();
    scheduler.stop();
  });
});

describe("CronScheduler — 세션 정리 훅", () => {
  it("T6.1: removeJob이 실행 세션 키와 함께 onJobRemoved를 부른다", () => {
    const onJobRemoved = vi.fn();
    const { scheduler } = makeScheduler(vi.fn(), { onJobRemoved });
    scheduler.start([]);
    scheduler.addJob({
      id: "cron:x", name: "x", enabled: true, schedule: everyMinute, message: "M",
      origin: { channelType: "cli", sessionKey: "project:daily:main" },
    } as CronJob);

    expect(scheduler.removeJob("cron:x")).toEqual({ ok: true });
    expect(onJobRemoved).toHaveBeenCalledWith("cron:x", "project:daily:cron:x");
    scheduler.stop();
  });

  it("T6.3: 없는 id는 훅을 부르지 않는다", () => {
    const onJobRemoved = vi.fn();
    const { scheduler } = makeScheduler(vi.fn(), { onJobRemoved });
    scheduler.start([]);
    expect(scheduler.removeJob("nope")).toEqual({ ok: false, reason: "not-found" });
    expect(onJobRemoved).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("T6.4: 콜백 미주입 조립도 그대로 동작한다", () => {
    const { scheduler } = makeScheduler();
    scheduler.start([]);
    scheduler.addJob({ id: "cron:y", name: "y", enabled: true, schedule: everyMinute, message: "M" } as CronJob);
    expect(() => scheduler.removeJob("cron:y")).not.toThrow();
    scheduler.stop();
  });
});

describe("CronScheduler — 프로젝트 삭제 시 잡 내리기 (dropProjectJobs)", () => {
  const userJob = (id: string, projectId: string): CronJob =>
    ({
      id,
      name: id,
      enabled: true,
      schedule: everyMinute,
      message: `M-${projectId}`,
      origin: { channelType: "cli", sessionKey: `project:${projectId}:cli:main` },
    }) as CronJob;

  /** news·news2·daily 에 사용자 예약 1건씩. (유지보수 잡은 시스템 작업 큐로 옮겨 갔다.) */
  function seeded(extra?: Partial<CronSchedulerBaseDeps> & CronMissedAtOptions) {
    const mem = makeMemoryStore();
    const saves: PersistedCronJob[][] = [];
    const store: CronJobStore = {
      load: mem.store.load,
      save: (jobs) => {
        saves.push([...jobs]);
        mem.store.save(jobs);
      },
    };
    const onJobRemoved = vi.fn();
    const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
    const { scheduler } = makeScheduler(submit, { jobStore: store, onJobRemoved, ...extra });
    scheduler.start([]);
    scheduler.addJob(userJob("cron:n", "news"));
    scheduler.addJob(userJob("cron:n2", "news2"));
    scheduler.addJob(userJob("cron:d", "daily"));
    saves.length = 0;
    return { scheduler, submit, saves, onJobRemoved };
  }

  it("SC-1 그 프로젝트의 사용자 예약을 내리고 건수를 돌려준다", () => {
    const { scheduler } = seeded();
    expect(scheduler.dropProjectJobs("news")).toBe(1);
    expect(scheduler.listJobs().map((j) => j.id).sort()).toEqual(["cron:d", "cron:n2"]);
    expect(scheduler.jobCounts).toEqual({ user: 2 });
    scheduler.stop();
  });

  it("SC-2 PM-10 이름이 접두사로 겹치는 프로젝트의 잡은 남아서 실행되고, 내린 잡은 시각이 지나도 실행되지 않는다 (G4)", async () => {
    const { scheduler, submit } = seeded();
    scheduler.dropProjectJobs("news");
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();

    const messages = submit.mock.calls.map((c) => (c[0] as { message: string }).message).sort();
    expect(messages).toEqual(["M-daily", "M-news2"]);
  });

  it("SC-3 내리는 동안 예약 파일을 다시 쓰지 않고 전용 세션 정리 훅도 부르지 않는다 (G1)", () => {
    const { scheduler, saves, onJobRemoved } = seeded();
    scheduler.dropProjectJobs("news");
    expect(saves).toEqual([]);
    expect(onJobRemoved).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it("SC-4 내린 뒤의 저장에 그 프로젝트의 잡이 들어가지 않는다", () => {
    const { scheduler, saves } = seeded();
    scheduler.dropProjectJobs("news");
    scheduler.addJob(userJob("cron:d2", "daily"));
    scheduler.stop();

    expect(saves).toHaveLength(1);
    expect(saves[0]!.map((j) => j.id).sort()).toEqual(["cron:d", "cron:d2", "cron:n2"]);
  });

  it("SC-5 hasRunningProjectJob — 그 프로젝트의 잡이 실행 중일 때만 참이다", async () => {
    // The job counts as running until its submission is accepted.
    let finish: () => void = () => {};
    const submit = vi.fn((p: { onAccepted?: () => void }) => {
      finish = () => p.onAccepted?.();
    });
    const { scheduler } = makeScheduler(submit);
    scheduler.start([]);
    scheduler.addJob(userJob("cron:n", "news"));
    expect(scheduler.hasRunningProjectJob("news")).toBe(false);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(scheduler.hasRunningProjectJob("news")).toBe(true);
    expect(scheduler.hasRunningProjectJob("news2")).toBe(false);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.hasRunningProjectJob("news")).toBe(false);
    scheduler.stop();
  });

  it("SC-7 잡이 없는 프로젝트는 0 을 돌려주고 던지지 않는다", () => {
    const { scheduler, saves } = seeded();
    expect(scheduler.dropProjectJobs("ghost")).toBe(0);
    expect(saves).toEqual([]);
    scheduler.stop();
  });
});

// 2026-10-13 — 놓친 예약 안내는 언어 설정을 따른다 (design §5 N-14).
describe("CronScheduler — 놓친 예약 안내의 언어", () => {
  async function missed(locale: "ko" | "en") {
    const notify = vi.fn().mockResolvedValue(undefined);
    const { scheduler, submit, logger } = makeScheduler(vi.fn(), { locale, atMissedPolicy: "notify" });
    scheduler.start([
      { id: "a3", name: "아침 브리핑", enabled: true, schedule: { kind: "at" as const, at: "2026-07-06T02:00:00" }, message: "MISSED" } as CronJob,
    ]);
    scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(61_000);
    scheduler.stop();
    return { notify, submit, events: logger.snapshot().map((e) => e.event) };
  }

  it("N-14 한국어는 옮기기 전의 글자, 영어는 한글 없이 같은 잡 이름을 싣는다 — 호출 횟수와 로그는 같다", async () => {
    const ko = await missed("ko");
    const en = await missed("en");
    expect(ko.notify.mock.calls).toEqual([
      [{ kind: "owner", projectId: "daily" }, '⏰ "아침 브리핑" 예약이 다운타임 중 지나갔습니다 (설정에 따라 실행하지 않음).'],
    ]);
    expect(en.notify).toHaveBeenCalledTimes(1);
    const text = String(en.notify.mock.calls[0]![1]);
    expect(text).toContain('"아침 브리핑"');
    expect(text.replace("아침 브리핑", "")).not.toMatch(/[가-힣]/);
    expect(en.submit).not.toHaveBeenCalled();
    expect(en.events).toEqual(ko.events);
  });
});

describe("CronScheduler — 실행이 모델에게 알리는 날짜 (T-2027)", () => {
  const MIN = 60_000;
  const NOTICE = "[Scheduled run notice]";
  type Submitted = { message: string; runDate?: unknown; onAccepted?: () => void; onSkipped?: () => void };

  /** `slot` 에 예정된 실행을 `startAt` 에 시작한다. 제출이 불린 순간의 시계를 함께 적는다 — 끝의 시계와 견주면 지난 시각을 다시 쓰는 잘못을 놓친다. */
  function at(slot: Date) {
    let now = slot.getTime() - 30_000;
    const sent: Array<{ at: number; message: string; runDate: unknown }> = [];
    const replies: Array<(p: Submitted) => void> = [];
    const submit = vi.fn((p: Submitted) => {
      sent.push({ at: now, message: p.message, runDate: p.runDate });
      (replies.shift() ?? ((accepted) => accepted.onAccepted?.()))(p);
    });
    const { scheduler } = makeScheduler(submit, { nowMs: () => now });
    scheduler.start([
      { id: "d", name: "d", enabled: true, schedule: { kind: "at", at: slot.toISOString() }, message: "브리핑" } as CronJob,
    ]);
    return {
      sent,
      replies,
      stop: () => scheduler.stop(),
      startAt: async (ms: number) => {
        now = ms;
        await vi.advanceTimersByTimeAsync(60_000);
      },
    };
  }
  const SLOT = new Date(2026, 11, 13, 23, 58, 0);

  it.each([
    ["정각", 0],
    ["4분 59초 늦게", 5 * MIN - 1_000],
  ])("CD-05 %s 시작하면 그 시작 시각을 건네고 메시지는 적은 글 그대로다", async (_label, lateMs) => {
    const t = at(SLOT);
    await t.startAt(SLOT.getTime() + lateMs);
    t.stop();
    expect(t.sent).toEqual([{ at: SLOT.getTime() + lateMs, message: "브리핑", runDate: { atMs: SLOT.getTime() + lateMs } }]);
  });

  it.each([
    ["정확히 5분", 5 * MIN],
    ["2시간", 120 * MIN],
    ["하루", 24 * 60 * MIN],
  ])("CD-06 %s 늦으면 날짜는 메시지의 안내에만 있다", async (_label, lateMs) => {
    const t = at(SLOT);
    await t.startAt(SLOT.getTime() + lateMs);
    t.stop();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.runDate).toBe("in-message");
    expect(t.sent[0]!.message.split(NOTICE)).toHaveLength(2);
  });

  it("CD-07 자정 직전 예정이 자정을 넘겨 시작하면(늦음 4분) 시작한 날을 건넨다", async () => {
    const t = at(SLOT);
    const startedAt = new Date(2026, 11, 14, 0, 2, 0).getTime();
    await t.startAt(startedAt);
    t.stop();
    expect(t.sent).toEqual([{ at: startedAt, message: "브리핑", runDate: { atMs: startedAt } }]);
  });

  it("CD-07 세션이 바빠 밀린 실행은 다시 제출한 때를 건넨다", async () => {
    const t = at(SLOT);
    t.replies.push((p) => p.onSkipped?.());
    await t.startAt(SLOT.getTime());
    const again = SLOT.getTime() + 2 * MIN;
    await t.startAt(again);
    t.stop();
    expect(t.sent.map((one) => one.runDate)).toEqual([{ atMs: SLOT.getTime() }, { atMs: again }]);
  });
});
