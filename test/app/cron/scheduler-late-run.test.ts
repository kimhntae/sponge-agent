// 2026-10-09 — 늦게 실행된 예약이 원래 예정 시각을 들고 간다 (journal 20261009_cron-scheduled-at, design §5).
// 맥 잠자기로 22:18 브리핑이 자정을 넘겨 실행돼 다음 날 브리핑으로 찍힌 것이 계기다.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler, type CronMissedAtOptions, type CronSchedulerBaseDeps } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { prependLateRunNotice } from "../../../src/app/cron/late-run.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { PersistedCronJob } from "../../../src/contracts/cron/persisted.js";
import type { CronJobStore } from "../../../src/platform/cron/job-store.js";

type SubmitParams = { sessionKey: string; message: string; onAccepted?: () => void; onSkipped?: () => void };
type Submit = ReturnType<typeof vi.fn>;

const MIN = 60_000;
const HOUR = 60 * MIN;
/** 2026-10-08(목) 22:18 로컬 — 일일 브리핑의 정기 회차. */
const SLOT = new Date(2026, 9, 8, 22, 18, 0);

/** 시계를 주입한다 — 타이머는 가짜 타이머가 깨우고, 스케줄러가 읽는 "지금"은 테스트가 정한다. */
function clocked(startAt: Date, submit: Submit, extra?: Partial<CronSchedulerBaseDeps> & CronMissedAtOptions) {
  let now = startAt.getTime();
  const logger = new InMemoryStructuredLogger();
  const scheduler = new CronScheduler({ locale: "ko", pipeline: { submit } as never, logger, nowMs: () => now, ...extra });
  return {
    scheduler,
    logger,
    setNow: (at: Date | number) => {
      now = typeof at === "number" ? at : at.getTime();
    },
  };
}

/** 다음 tick 한 번을 돌린다 (타이머 간격 상한이 60초다). */
const tick = () => vi.advanceTimersByTimeAsync(60_000);
const accepting = (): Submit => vi.fn((p: SubmitParams) => p.onAccepted?.());
const messageOf = (submit: Submit, index = 0) => (submit.mock.calls[index]![0] as SubmitParams).message;
const keyOf = (submit: Submit, index = 0) => (submit.mock.calls[index]![0] as SubmitParams).sessionKey;
const startLogs = (logger: InMemoryStructuredLogger) => logger.snapshot().filter((e) => e.event === "cron.job.start");

const daily = (over: Partial<CronJob> = {}): CronJob => ({
  id: "cron:brief",
  name: "브리핑",
  enabled: true,
  schedule: { kind: "cron", expr: "18 22 * * *" },
  message: "브리핑 해줘",
  sessionKey: "project:daily:cli:main",
  origin: { channelType: "cli", sessionKey: "project:daily:cli:main" },
  ...over,
});
const atJob = (at: Date): CronJob =>
  daily({ id: "cron:once", name: "리마인더", schedule: { kind: "at", at: at.toISOString() }, message: "약 먹기" });

function memoryStore(initial: PersistedCronJob[]): CronJobStore {
  let saved = [...initial];
  return {
    load: () => ({ ok: true, jobs: [...saved] }),
    save: (jobs) => {
      saved = [...jobs];
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("CronScheduler — 늦은 실행의 예정 시각", () => {
  it("SC-01 정각에 발화하면 메시지·조회·로그가 지금과 같다", async () => {
    const submit = accepting();
    const { scheduler, logger, setNow } = clocked(new Date(2026, 9, 8, 22, 17, 30), submit);
    scheduler.start([daily()]);
    setNow(SLOT);
    await tick();
    const lookup = scheduler.getJobBySessionKey(keyOf(submit));
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(messageOf(submit)).toBe("브리핑 해줘");
    expect(lookup).toEqual({
      id: "cron:brief",
      name: "브리핑",
      origin: { channelType: "cli", sessionKey: "project:daily:cli:main" },
      // T-229: the lookup also carries the accepted occurrence's start (the result's fire time).
      firedAtMs: expect.any(Number),
    });
    expect(startLogs(logger)[0]).not.toHaveProperty("lateMs");
    expect(startLogs(logger)[0]).not.toHaveProperty("scheduledAtMs");
  });

  it("SC-02 4분 59초 늦으면 그대로, 정확히 5분 늦으면 안내가 붙는다", async () => {
    const early = accepting();
    const a = clocked(new Date(2026, 9, 8, 22, 17, 30), early);
    a.scheduler.start([daily()]);
    a.setNow(SLOT.getTime() + 4 * MIN + 59_000);
    await tick();
    a.scheduler.stop();
    expect(messageOf(early)).toBe("브리핑 해줘");

    const late = accepting();
    const b = clocked(new Date(2026, 9, 8, 22, 17, 30), late);
    b.scheduler.start([daily()]);
    b.setNow(SLOT.getTime() + 5 * MIN);
    await tick();
    b.scheduler.stop();
    expect(messageOf(late)).toBe(
      prependLateRunNotice("브리핑 해줘", { scheduledAtMs: SLOT.getTime(), firedAtMs: SLOT.getTime() + 5 * MIN }),
    );
    expect(messageOf(late)).toContain("5 minutes late");
  });

  it("SC-03·SC-08 22:18 예약이 다음 날 00:01:47에 발화하면 안내·조회·로그에 예정 시각이 실린다", async () => {
    const submit = accepting();
    const { scheduler, logger, setNow } = clocked(new Date(2026, 9, 8, 22, 0, 0), submit);
    const firedAt = new Date(2026, 9, 9, 0, 1, 47);
    scheduler.start([daily()]);
    setNow(firedAt);
    await tick();
    const lookup = scheduler.getJobBySessionKey(keyOf(submit));
    scheduler.stop();

    const late = { scheduledAtMs: SLOT.getTime(), firedAtMs: firedAt.getTime() };
    expect(submit).toHaveBeenCalledTimes(1);
    expect(messageOf(submit)).toBe(prependLateRunNotice("브리핑 해줘", late));
    expect(messageOf(submit)).toContain("1 hour 43 minutes late");
    expect(messageOf(submit).endsWith("\n\n브리핑 해줘")).toBe(true);
    expect(lookup?.lateRun).toEqual(late);
    expect(startLogs(logger)[0]).toMatchObject({
      jobId: "cron:brief",
      scheduledAtMs: SLOT.getTime(),
      lateMs: 6_227_000,
    });
  });

  it("SC-04 every 잡도 늦으면 안내가 붙는다", async () => {
    const t0 = new Date(2026, 9, 8, 9, 0, 0).getTime();
    const submit = accepting();
    const { scheduler, setNow } = clocked(new Date(t0), submit);
    scheduler.start([daily({ schedule: { kind: "every", everyMs: HOUR, anchorMs: t0 } })]);
    setNow(t0 + HOUR + 3 * HOUR + 20 * MIN);
    await tick();
    scheduler.stop();
    expect(messageOf(submit)).toContain("3 hours 20 minutes late");
  });

  it("SC-05·SC-06 at 잡은 7분 늦으면 안내가 붙고 정각이면 그대로다", async () => {
    const lateSubmit = accepting();
    const a = clocked(new Date(2026, 9, 8, 22, 17, 30), lateSubmit);
    a.scheduler.start([atJob(SLOT)]);
    a.setNow(SLOT.getTime() + 7 * MIN);
    await tick();
    a.scheduler.stop();
    expect(messageOf(lateSubmit)).toContain("7 minutes late");

    const onTime = accepting();
    const b = clocked(new Date(2026, 9, 8, 22, 17, 30), onTime);
    b.scheduler.start([atJob(SLOT)]);
    b.setNow(SLOT);
    await tick();
    b.scheduler.stop();
    expect(messageOf(onTime)).toBe("약 먹기");
  });
});

describe("CronScheduler — 재시도와 정기 회차의 예정 시각 승계", () => {
  /** 처음 `busyCalls`번은 세션이 바빠 건너뛰고, 그 뒤로는 수락한다. */
  const busyFirst = (busyCalls: number): Submit => {
    let calls = 0;
    return vi.fn((p: SubmitParams) => {
      calls += 1;
      if (calls <= busyCalls) p.onSkipped?.();
      else p.onAccepted?.();
    });
  };
  /** 처음 `failCalls`번은 제출이 던지고, 그 뒤로는 수락한다. */
  const failFirst = (failCalls: number): Submit => {
    let calls = 0;
    return vi.fn((p: SubmitParams) => {
      calls += 1;
      if (calls <= failCalls) throw new Error("submit failed");
      p.onAccepted?.();
    });
  };

  it("SC-10 바빠서 60초 뒤 재시도한 실행은 5분 미만이라 그대로다", async () => {
    const submit = busyFirst(1);
    const { scheduler, setNow } = clocked(new Date(2026, 9, 8, 22, 17, 30), submit);
    scheduler.start([daily()]);
    setNow(SLOT);
    await tick();
    setNow(SLOT.getTime() + MIN);
    await tick();
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(messageOf(submit, 1)).toBe("브리핑 해줘");
  });

  it("SC-11 바빠서 미뤄진 재시도는 원래 예정 시각 기준으로 늦음을 센다", async () => {
    const submit = busyFirst(1);
    const { scheduler, setNow } = clocked(new Date(2026, 9, 8, 22, 17, 30), submit);
    scheduler.start([daily()]);
    setNow(SLOT);
    await tick();
    setNow(SLOT.getTime() + 6 * MIN);
    await tick();
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(messageOf(submit, 1)).toBe(
      prependLateRunNotice("브리핑 해줘", { scheduledAtMs: SLOT.getTime(), firedAtMs: SLOT.getTime() + 6 * MIN }),
    );
  });

  // 일일 잡은 오류 뒤 다음 발화가 `max(다음 정기 회차, 백오프)` = 내일이라 "같은 회차의 백오프 재시도"가
  // 생기지 않는다(SC-13). 백오프 재시도는 정기 회차가 없는 at 잡에서 확인한다.
  it("SC-12·SC-14 제출 오류가 두 번 난 뒤의 재시도도 최초 예정 시각을 유지한다", async () => {
    const submit = failFirst(2);
    const { scheduler, setNow } = clocked(new Date(2026, 9, 8, 22, 17, 30), submit);
    scheduler.start([atJob(SLOT)]);
    setNow(SLOT);
    await tick(); // 1차 오류 → 백오프
    setNow(scheduler.getState("cron:once")!.nextRunAtMs!);
    await tick(); // 2차 오류 → 백오프
    expect(scheduler.getState("cron:once")?.scheduledAtMs).toBe(SLOT.getTime());
    setNow(SLOT.getTime() + 7 * MIN);
    await tick(); // 성공
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(3);
    expect(messageOf(submit, 2)).toBe(
      prependLateRunNotice("약 먹기", { scheduledAtMs: SLOT.getTime(), firedAtMs: SLOT.getTime() + 7 * MIN }),
    );
  });

  it("SC-13 일일 잡의 제출 오류 뒤 다음 발화는 내일 정기 회차다 — '24시간 늦음' 거짓 안내가 없다", async () => {
    const submit = failFirst(1);
    const { scheduler, logger, setNow } = clocked(new Date(2026, 9, 8, 22, 17, 30), submit);
    const tomorrow = new Date(2026, 9, 9, 22, 18, 0);
    scheduler.start([daily()]);
    setNow(SLOT);
    await tick(); // 오류
    expect(scheduler.getState("cron:brief")?.nextRunAtMs).toBe(tomorrow.getTime());
    expect(scheduler.getState("cron:brief")?.scheduledAtMs).toBe(tomorrow.getTime());
    setNow(tomorrow);
    await tick();
    const lookup = scheduler.getJobBySessionKey(keyOf(submit, 1));
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(2);
    expect(messageOf(submit, 1)).toBe("브리핑 해줘");
    expect(lookup?.lateRun).toBeUndefined();
    expect(startLogs(logger).at(-1)).not.toHaveProperty("lateMs");
  });

  it("SC-20 늦은 실행 다음의 제시간 실행에는 이전 늦음이 남지 않는다", async () => {
    const submit = accepting();
    const { scheduler, setNow } = clocked(new Date(2026, 9, 8, 22, 0, 0), submit);
    scheduler.start([daily()]);
    setNow(new Date(2026, 9, 9, 0, 1, 47));
    await tick();
    expect(scheduler.getJobBySessionKey(keyOf(submit))?.lateRun).toBeDefined();
    setNow(new Date(2026, 9, 9, 22, 18, 0));
    await tick();
    const lookup = scheduler.getJobBySessionKey(keyOf(submit));
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(2);
    expect(messageOf(submit, 1)).toBe("브리핑 해줘");
    expect(lookup?.lateRun).toBeUndefined();
  });
});

describe("CronScheduler — 수락되지 않은 발화는 진행 중인 run의 늦음 표시를 바꾸지 않는다", () => {
  const t0 = new Date(2026, 9, 8, 9, 0, 0).getTime();
  const TEN = 10 * MIN;
  const everyTen = () => daily({ schedule: { kind: "every", everyMs: TEN, anchorMs: t0 } });
  /** `mode`를 바꿔 가며 수락·건너뜀·오류를 고른다. */
  const switchable = () => {
    const control = { mode: "accept" as "accept" | "busy" | "throw" };
    const submit: Submit = vi.fn((p: SubmitParams) => {
      if (control.mode === "throw") throw new Error("submit failed");
      if (control.mode === "busy") p.onSkipped?.();
      else p.onAccepted?.();
    });
    return { control, submit };
  };

  it("SC-21 늦은 run 뒤의 건너뛴 발화", async () => {
    const { control, submit } = switchable();
    const { scheduler, setNow } = clocked(new Date(t0), submit);
    scheduler.start([everyTen()]);
    setNow(t0 + TEN + 6 * MIN); // 첫 회차를 6분 늦게
    await tick();
    const lateA = scheduler.getJobBySessionKey(keyOf(submit))?.lateRun;
    control.mode = "busy";
    setNow(t0 + 2 * TEN);
    await tick();
    const after = scheduler.getJobBySessionKey(keyOf(submit))?.lateRun;
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(2);
    expect(lateA).toEqual({ scheduledAtMs: t0 + TEN, firedAtMs: t0 + TEN + 6 * MIN });
    expect(after).toEqual(lateA);
  });

  it("SC-22 제시간 run 뒤의 늦게 건너뛴 발화는 늦음 표시를 만들지 않는다", async () => {
    const { control, submit } = switchable();
    const { scheduler, setNow } = clocked(new Date(t0), submit);
    scheduler.start([everyTen()]);
    setNow(t0 + TEN);
    await tick();
    control.mode = "busy";
    setNow(t0 + 2 * TEN + 6 * MIN);
    await tick();
    const after = scheduler.getJobBySessionKey(keyOf(submit))?.lateRun;
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(2);
    expect(after).toBeUndefined();
  });

  it("SC-23 늦은 run 뒤의 제출 오류", async () => {
    const { control, submit } = switchable();
    const { scheduler, setNow } = clocked(new Date(t0), submit);
    scheduler.start([everyTen()]);
    setNow(t0 + TEN + 6 * MIN);
    await tick();
    const lateA = scheduler.getJobBySessionKey(keyOf(submit))?.lateRun;
    control.mode = "throw";
    setNow(t0 + 2 * TEN);
    await tick();
    const after = scheduler.getJobBySessionKey(keyOf(submit))?.lateRun;
    scheduler.stop();

    expect(submit).toHaveBeenCalledTimes(2);
    expect(lateA).toBeDefined();
    expect(after).toEqual(lateA);
  });
});

describe("CronScheduler — 다운타임 중 지나간 예약의 예정 시각", () => {
  it("SC-30·SC-33 지나간 at 잡은 원래 at 시각 기준으로 늦고, 결과 대기 중에도 조회된다", async () => {
    const bootAt = new Date(SLOT.getTime() + HOUR);
    const store = memoryStore([
      {
        id: "cron:once",
        name: "리마인더",
        schedule: { kind: "at", at: SLOT.toISOString() },
        message: "약 먹기",
        sessionKey: "project:daily:main",
      },
    ]);
    const submit = accepting();
    const { scheduler } = clocked(bootAt, submit, { jobStore: store });
    scheduler.start([]);
    await tick();
    const key = keyOf(submit);
    const whileSettling = scheduler.getJobBySessionKey(key);
    scheduler.settleRun(key, "completed");
    const afterSettle = scheduler.getJobBySessionKey(key);
    scheduler.stop();

    const late = { scheduledAtMs: SLOT.getTime(), firedAtMs: bootAt.getTime() };
    expect(submit).toHaveBeenCalledTimes(1);
    expect(messageOf(submit)).toBe(prependLateRunNotice("약 먹기", late));
    expect(messageOf(submit)).toContain("1 hour late");
    expect(whileSettling?.lateRun).toEqual(late);
    expect(afterSettle).toBeUndefined();
  });

  it("SC-31 2분 전에 지나간 at 잡은 발화하되 안내가 없다", async () => {
    const submit = accepting();
    const { scheduler } = clocked(new Date(SLOT.getTime() + 2 * MIN), submit);
    scheduler.start([atJob(SLOT)]);
    await tick();
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(messageOf(submit)).toBe("약 먹기");
  });

  it("SC-32 atMissedPolicy notify면 발화도 늦음 표시도 없다", async () => {
    const submit = accepting();
    const { scheduler } = clocked(new Date(SLOT.getTime() + HOUR), submit, { atMissedPolicy: "notify" });
    scheduler.start([atJob(SLOT)]);
    await tick();
    const state = scheduler.getState("cron:once");
    scheduler.stop();
    expect(submit).not.toHaveBeenCalled();
    expect(state?.scheduledAtMs).toBeUndefined();
    expect(state?.lastLateRun).toBeUndefined();
  });

  it("SC-40 지나간 반복 예약은 여전히 복구하지 않는다 (범위 밖)", async () => {
    const submit = accepting();
    const { scheduler } = clocked(new Date(2026, 9, 9, 0, 1, 47), submit);
    scheduler.start([daily()]);
    await tick();
    const state = scheduler.getState("cron:brief");
    scheduler.stop();
    const nextSlot = new Date(2026, 9, 9, 22, 18, 0).getTime();
    expect(submit).not.toHaveBeenCalled();
    expect(state?.nextRunAtMs).toBe(nextSlot);
    expect(state?.scheduledAtMs).toBe(nextSlot);
  });
});
