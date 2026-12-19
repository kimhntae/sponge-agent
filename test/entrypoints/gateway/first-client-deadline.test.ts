/**
 * 첫 접속 한도(T-1314) — `createFirstClientDeadline` 의 타이머 계약과, 한도가 지금의 idle 판정(`createIdleHandler`)으로 이어지는지.
 * 가짜 타이머는 각 테스트가 켜고 `afterEach` 가 되돌린다(공유 워커에 남지 않게).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFirstClientDeadline, createIdleHandler, createKeepAliveCollector } from "../../../src/entrypoints/gateway/keep-alive.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { IdleTrigger } from "../../../src/adapters/gateway/in-memory-ws-gateway.js";

const LIMIT = 60_000;

afterEach(() => {
  vi.useRealTimers();
});

describe("createFirstClientDeadline — 한도 타이머 (T-1314)", () => {
  it("T-1314 한도 직전에는 부르지 않고, 한도에서 한 번 부르며, 시간이 더 흘러도 그대로 한 번이다", () => {
    vi.useFakeTimers();
    let checks = 0;
    const deadline = createFirstClientDeadline({ check: () => { checks += 1; }, limitMs: LIMIT });
    deadline.arm();
    vi.advanceTimersByTime(LIMIT - 1);
    expect(checks).toBe(0);
    vi.advanceTimersByTime(1);
    expect(checks).toBe(1);
    vi.advanceTimersByTime(LIMIT * 3);
    expect(checks).toBe(1);
  });

  it("T-1314 arm 을 두 번 불러도 타이머는 하나다", () => {
    vi.useFakeTimers();
    let checks = 0;
    const deadline = createFirstClientDeadline({ check: () => { checks += 1; }, limitMs: LIMIT });
    deadline.arm();
    deadline.arm();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(LIMIT);
    expect(checks).toBe(1);
  });

  it("T-1314 한도 전에 dispose 하면 한도가 지나도 부르지 않고 타이머도 남지 않는다 — 두 번 불러도 무해하다", async () => {
    vi.useFakeTimers();
    let checks = 0;
    const deadline = createFirstClientDeadline({ check: () => { checks += 1; }, limitMs: LIMIT });
    deadline.arm();
    await deadline.dispose();
    await deadline.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(LIMIT * 2);
    expect(checks).toBe(0);
  });

  it("T-1314 dispose 뒤의 arm 은 타이머를 걸지 않는다", async () => {
    vi.useFakeTimers();
    const deadline = createFirstClientDeadline({ check: () => undefined, limitMs: LIMIT });
    await deadline.dispose();
    deadline.arm();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("T-1314 주입한 타이머에 한도 값을 그대로 넘기고, dispose 가 그 cancel 을 부른다", async () => {
    const started: number[] = [];
    let cancelled = 0;
    const deadline = createFirstClientDeadline({
      check: () => undefined,
      limitMs: LIMIT,
      startTimer: (_onLimit, ms) => {
        started.push(ms);
        return () => { cancelled += 1; };
      },
    });
    deadline.arm();
    await deadline.dispose();
    expect(started).toEqual([LIMIT]);
    expect(cancelled).toBe(1);
  });

  it("T-1314 기본 타이머로 arm 과 dispose 가 던지지 않는다", async () => {
    const deadline = createFirstClientDeadline({ check: () => undefined, limitMs: LIMIT });
    expect(() => deadline.arm()).not.toThrow();
    await expect(deadline.dispose()).resolves.toBeUndefined();
  });
});

describe("첫 접속 한도 → 지금의 idle 판정 (T-1314)", () => {
  function wire(sources: { serviceManaged: boolean; channelsActive?: boolean; userCronJobs?: number }) {
    vi.useFakeTimers();
    const logger = new InMemoryStructuredLogger();
    const shutdowns: IdleTrigger[] = [];
    const onIdle = createIdleHandler({
      collect: createKeepAliveCollector({
        serviceManaged: sources.serviceManaged,
        channelsActive: () => sources.channelsActive ?? false,
        userCronJobs: () => sources.userCronJobs ?? 0,
        activeRuns: () => 0,
        systemJobsInFlight: () => 0,
      }),
      logger,
      shutdown: (trigger) => void shutdowns.push(trigger),
    });
    createFirstClientDeadline({ check: () => onIdle("first-client-timeout"), limitMs: LIMIT }).arm();
    vi.advanceTimersByTime(LIMIT);
    const keptAlive = (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "gateway.idle.kept-alive");
    return { shutdowns, keptAlive };
  }

  it("T-1314 머무를 이유가 없으면 first-client-timeout 으로 종료한다", () => {
    const { shutdowns, keptAlive } = wire({ serviceManaged: false });
    expect(shutdowns).toEqual(["first-client-timeout"]);
    expect(keptAlive).toEqual([]);
  });

  it("T-1314 상시 모드(서비스)는 남고 kept-alive 를 한 번 남긴다", () => {
    const { shutdowns, keptAlive } = wire({ serviceManaged: true });
    expect(shutdowns).toEqual([]);
    expect(keptAlive).toEqual([expect.objectContaining({ trigger: "first-client-timeout", reasons: ["service"] })]);
  });

  it("T-1314 채널·사용자 예약이 있으면 남는다", () => {
    const { shutdowns, keptAlive } = wire({ serviceManaged: false, channelsActive: true, userCronJobs: 2 });
    expect(shutdowns).toEqual([]);
    expect(keptAlive).toHaveLength(1);
  });
});

describe("createFirstClientDeadline — 띄운 프로세스가 살아 있는 동안 미룬다 (T-2083)", () => {
  const RECHECK = 5_000;

  it("T-2083 C10 한도에서 holdWhile 이 참이면 판정하지 않고 recheckMs 뒤 다시 묻는다", () => {
    vi.useFakeTimers();
    let checks = 0;
    let asks = 0;
    const deadline = createFirstClientDeadline({
      check: () => { checks += 1; },
      limitMs: LIMIT,
      recheckMs: RECHECK,
      holdWhile: () => { asks += 1; return true; },
    });
    deadline.arm();
    vi.advanceTimersByTime(LIMIT);
    expect(asks).toBe(1);
    expect(checks).toBe(0);
    vi.advanceTimersByTime(RECHECK - 1);
    expect(asks).toBe(1);
    vi.advanceTimersByTime(1);
    expect(asks).toBe(2);
    expect(checks).toBe(0);
  });

  it("T-2083 C11·C15 참 세 번 뒤 거짓이면 판정은 정확히 한 번, 그 뒤 시간이 흘러도 더 없고 타이머도 남지 않는다", () => {
    vi.useFakeTimers();
    let checks = 0;
    const answers = [true, true, true, false];
    const deadline = createFirstClientDeadline({
      check: () => { checks += 1; },
      limitMs: LIMIT,
      recheckMs: RECHECK,
      holdWhile: () => answers.shift() ?? false,
    });
    deadline.arm();
    vi.advanceTimersByTime(LIMIT + RECHECK * 2);
    expect(checks).toBe(0);
    vi.advanceTimersByTime(RECHECK);
    expect(checks).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(LIMIT * 3);
    expect(checks).toBe(1);
  });

  it("T-2083 C12 계속 참이어도 onDefer 는 처음 미룰 때 한 번만", () => {
    vi.useFakeTimers();
    let defers = 0;
    const deadline = createFirstClientDeadline({
      check: () => undefined,
      limitMs: LIMIT,
      recheckMs: RECHECK,
      holdWhile: () => true,
      onDefer: () => { defers += 1; },
    });
    deadline.arm();
    vi.advanceTimersByTime(LIMIT - 1);
    expect(defers).toBe(0);
    vi.advanceTimersByTime(1 + RECHECK * 10);
    expect(defers).toBe(1);
  });

  it("T-2083 C13 미루는 중 dispose 하면 더 묻지도 판정하지도 않고 타이머가 남지 않는다 — 두 번 불러도 무해하다", async () => {
    vi.useFakeTimers();
    let checks = 0;
    let asks = 0;
    const deadline = createFirstClientDeadline({
      check: () => { checks += 1; },
      limitMs: LIMIT,
      recheckMs: RECHECK,
      holdWhile: () => { asks += 1; return true; },
    });
    deadline.arm();
    vi.advanceTimersByTime(LIMIT);
    expect(asks).toBe(1);
    await deadline.dispose();
    await deadline.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(RECHECK * 5);
    expect(asks).toBe(1);
    expect(checks).toBe(0);
  });

  it("T-2083 C14 미루는 중 arm 을 다시 불러도 타이머는 하나다", () => {
    vi.useFakeTimers();
    const deadline = createFirstClientDeadline({ check: () => undefined, limitMs: LIMIT, recheckMs: RECHECK, holdWhile: () => true });
    deadline.arm();
    vi.advanceTimersByTime(LIMIT);
    deadline.arm();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("T-2083 C9 holdWhile 이 없으면 한도에서 바로 한 번 — onDefer 도 부르지 않는다", () => {
    vi.useFakeTimers();
    let checks = 0;
    let defers = 0;
    const deadline = createFirstClientDeadline({ check: () => { checks += 1; }, limitMs: LIMIT, onDefer: () => { defers += 1; } });
    deadline.arm();
    vi.advanceTimersByTime(LIMIT);
    expect(checks).toBe(1);
    expect(defers).toBe(0);
  });
});
