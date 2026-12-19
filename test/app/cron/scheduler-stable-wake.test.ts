// T-1236 — 안정적으로 깨어 있을 때만 예약을 시작한다 (journal 20261112_t1236-cron-wake, design §5 CS).
// 실사용 11-11: 배터리 유지 보수 깨어남(18초) 안에서 놓친 예약이 시작됐다가 다시 잠들어 시간 초과로 죽었다.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const SEC = 1_000;
const MIN = 60 * SEC;
const TOL = 1_000;

type SubmitParams = { sessionKey: string; message: string; onAccepted?: () => void; onSkipped?: () => void };

const job = (id: string, at: Date): CronJob => ({
  id,
  name: id,
  enabled: true,
  schedule: { kind: "at", at: at.toISOString() },
  message: `${id} 실행`,
  sessionKey: "project:daily:cli:main",
  origin: { channelType: "cli", sessionKey: "project:daily:cli:main" },
});

/** `wokeAt` null = 깬 적 없음. 가짜 타이머의 Date.now() 가 시계다. */
function setup(options: { wake?: boolean } = {}) {
  let wokeAt: number | null = null;
  const logger = new InMemoryStructuredLogger();
  const submit = vi.fn((p: SubmitParams) => p.onAccepted?.());
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    nowMs: () => Date.now(),
    ...(options.wake === false
      ? {}
      : { wake: { awakeSinceWakeMs: () => (wokeAt === null ? Infinity : Date.now() - wokeAt) } }),
  });
  return {
    scheduler,
    submit,
    logger,
    wokeAgo: (ms: number) => {
      wokeAt = Date.now() - ms;
    },
    waits: () => logger.snapshot().filter((e) => e.event === "cron.tick.waiting_stable_wake"),
  };
}

const T0 = new Date(2026, 10, 11, 15, 52, 21);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("CronScheduler — 안정 깨어남 관문", () => {
  it("CS-1 신호를 주입하지 않으면 due 예약을 바로 시작한다", async () => {
    const t = setup({ wake: false });
    t.scheduler.start([job("cron:a", new Date(T0.getTime() + SEC))]);
    await vi.advanceTimersByTimeAsync(SEC + 10);
    expect(t.submit).toHaveBeenCalledTimes(1);
    expect(t.waits()).toHaveLength(0);
  });

  it("CS-2 깬 적이 없으면(Infinity) 바로 시작한다", async () => {
    const t = setup();
    t.scheduler.start([job("cron:a", new Date(T0.getTime() + SEC))]);
    await vi.advanceTimersByTimeAsync(SEC + 10);
    expect(t.submit).toHaveBeenCalledTimes(1);
  });

  it("CS-3 깬 지 18초면 기다렸다가, 깬 지 90초에 정확히 1회 시작한다(60초 tick 을 기다리지 않음)", async () => {
    const t = setup();
    t.wokeAgo(18 * SEC);
    t.scheduler.start([job("cron:a", new Date(T0.getTime() - 10 * MIN))]);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.submit).not.toHaveBeenCalled();
    const waits = t.waits();
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ due: 1 });
    expect(Math.abs((waits[0]!["awakeMs"] as number) - 18 * SEC)).toBeLessThanOrEqual(20);

    await vi.advanceTimersByTimeAsync(71 * SEC);
    expect(t.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SEC + TOL);
    expect(t.submit).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(t.submit).toHaveBeenCalledTimes(1);
  });

  it("CS-4 경계 — 깬 지 89,999ms 는 대기, 90,000ms 는 시작", async () => {
    const waiting = setup();
    waiting.wokeAgo(89_999);
    waiting.scheduler.start([job("cron:a", new Date(T0.getTime() - MIN))]);
    await vi.advanceTimersByTimeAsync(0);
    expect(waiting.submit).not.toHaveBeenCalled();
    waiting.scheduler.start([]);

    const ready = setup();
    ready.wokeAgo(90_000);
    ready.scheduler.start([job("cron:b", new Date(T0.getTime() - MIN))]);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready.submit).toHaveBeenCalledTimes(1);
  });

  it("CS-5 놓친·밀린·막 due 된 회차 모두 기다렸다가 각각 1회 시작", async () => {
    const t = setup();
    t.wokeAgo(18 * SEC);
    t.scheduler.start([
      job("cron:missed", new Date(T0.getTime() - 60 * MIN)),
      job("cron:late", new Date(T0.getTime() - 5 * MIN)),
      job("cron:now", new Date(T0.getTime())),
    ]);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.submit).not.toHaveBeenCalled();
    expect(t.waits()[0]).toMatchObject({ due: 3 });
    await vi.advanceTimersByTimeAsync(72 * SEC + TOL);
    expect(t.submit).toHaveBeenCalledTimes(3);
    const keys = t.submit.mock.calls.map((c) => (c[0] as SubmitParams).sessionKey);
    expect(new Set(keys).size).toBe(3);
  });

  it("CS-6 기다리는 사이 다시 잠들면 새 깨어남 기준으로 다시 90초", async () => {
    const t = setup();
    t.wokeAgo(18 * SEC);
    t.scheduler.start([job("cron:a", new Date(T0.getTime() - 10 * MIN))]);
    await vi.advanceTimersByTimeAsync(20 * SEC);
    // 다시 잠들었다 깸: 새로 깬 지 10초.
    t.wokeAgo(10 * SEC);
    await vi.advanceTimersByTimeAsync(52 * SEC); // 첫 대기의 만기 — 새 기준으로는 깬 지 62초
    expect(t.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(28 * SEC + TOL);
    expect(t.submit).toHaveBeenCalledTimes(1);
  });

  it("CS-7 due 예약이 없으면 대기 로그를 남기지 않는다", async () => {
    const t = setup();
    t.wokeAgo(5 * SEC);
    t.scheduler.start([job("cron:later", new Date(T0.getTime() + 60 * MIN))]);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(t.waits()).toHaveLength(0);
    expect(t.submit).not.toHaveBeenCalled();
  });

  it("CS-8 대기는 예약 상태를 바꾸지 않는다", async () => {
    const t = setup();
    t.wokeAgo(18 * SEC);
    t.scheduler.start([job("cron:a", new Date(T0.getTime() - 10 * MIN))]);
    const before = JSON.stringify(t.scheduler.listJobs());
    await vi.advanceTimersByTimeAsync(30 * SEC);
    expect(JSON.stringify(t.scheduler.listJobs())).toBe(before);
  });
});
