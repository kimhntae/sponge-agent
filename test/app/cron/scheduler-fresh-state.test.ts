// T-554 D6 · T8 — the start path and the register path share one fresh-state builder, but each keeps its
// own `nextRunAtMs`: start recovers a missed one-shot, a plain addJob does not.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const NOW = new Date(2026, 6, 6, 3, 0, 0).getTime();
const PAST_AT = { kind: "at" as const, at: "2026-07-06T02:00:00" };
const PAST_AT_MS = new Date(2026, 6, 6, 2, 0, 0).getTime();

function makeScheduler() {
  return new CronScheduler({
    locale: "ko",
    pipeline: { submit: vi.fn() } as never,
    logger: new InMemoryStructuredLogger(),
  });
}

const job = (over: Partial<CronJob>): CronJob => ({
  id: "j",
  name: "job",
  enabled: true,
  schedule: { kind: "every", everyMs: 60_000 },
  message: "MSG",
  sessionKey: "project:daily:cli:main",
  ...over,
});

const FRESH = {
  lastLateRun: undefined,
  runningAtMs: undefined,
  consecutiveErrors: 0,
  // T-1549: occurrences in a row that never started, counted apart from the failure streak.
  consecutiveUnsubmitted: 0,
  lastStatus: undefined,
  lastError: undefined,
  watchRunStartedAtMs: undefined,
  runStartedAtMs: undefined,
  lastRun: undefined,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("CronScheduler — 상태 초기화 한 곳, nextRunAtMs 는 경로별 (T-554 D6·T8)", () => {
  it("T8 start 경로: 지난 at 잡은 복구되어 지금 발화 예정, 예정 시각은 원래 at", () => {
    const scheduler = makeScheduler();
    scheduler.start([job({ id: "a", schedule: PAST_AT })]);
    expect(scheduler.getState("a")).toEqual({ ...FRESH, nextRunAtMs: NOW, scheduledAtMs: PAST_AT_MS });
    scheduler.stop();
  });

  it("T8 register 경로(addJob): 같은 지난 at 잡은 복구하지 않아 다음 실행 없음", () => {
    const scheduler = makeScheduler();
    scheduler.start([]);
    scheduler.addJob(job({ id: "a", schedule: PAST_AT }));
    expect(scheduler.getState("a")).toEqual({ ...FRESH, nextRunAtMs: undefined, scheduledAtMs: undefined });
    scheduler.stop();
  });

  it("T8 반복 잡은 두 경로가 같은 다음 실행과 같은 초기 상태를 갖는다", () => {
    const viaStart = makeScheduler();
    viaStart.start([job({ id: "e" })]);
    const viaAdd = makeScheduler();
    viaAdd.start([]);
    viaAdd.addJob(job({ id: "e" }));
    const expected = { ...FRESH, nextRunAtMs: NOW + 60_000, scheduledAtMs: NOW + 60_000 };
    expect(viaStart.getState("e")).toEqual(expected);
    expect(viaAdd.getState("e")).toEqual(expected);
    viaStart.stop();
    viaAdd.stop();
  });
});
