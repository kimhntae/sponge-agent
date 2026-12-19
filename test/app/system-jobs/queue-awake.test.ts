/**
 * T-1515 — 시스템 작업의 제한시간은 깨어 있던 시간으로 재고, 예약 실행은 안정적으로 깬 뒤에 시작한다
 * (journal 20261125_t1515-awake-timeouts, design §5 Q1~Q8). 가짜 타이머는 직접 만든 `AwakeTimer` — `vi.useFakeTimers` 를 쓰지 않는다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { SystemJobQueue, type SystemJobQueueDeps } from "../../../src/app/system-jobs/queue.js";
import type { SystemJob, SystemJobResult, SystemJobState } from "../../../src/contracts/system-jobs/job.js";
import { STABLE_WAKE_MS, type AwakeTimer } from "../../../src/platform/clock/wake-signal.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const WEEK = 7 * 24 * 3600_000;
const T0 = 100 * WEEK + 3600_000;
const nextSlotAfter = (_expr: string, afterMs: number): number => (Math.floor(afterMs / WEEK) + 1) * WEEK;
const TICK_MS = 3_600_000; // never fires inside a test — the test pumps with wake()

type Armed = { ms: number; fire: () => void; cancelled: boolean };

function fakeTimer() {
  const armed: Armed[] = [];
  const timer: AwakeTimer = {
    awakeTimeout(ms, fire) {
      const entry: Armed = { ms, fire, cancelled: false };
      armed.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  };
  return { timer, armed };
}

function fakeWake(initial: number) {
  let awake = initial;
  return {
    wake: { awakeSinceWakeMs: () => awake },
    set: (ms: number) => {
      awake = ms;
    },
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeJob(over: Partial<SystemJob<undefined>> & { id: string }): SystemJob<undefined> {
  return {
    scope: "project",
    schedule: { kind: "cron", expr: "weekly" },
    needs: "none",
    timeoutMs: 10_000,
    run: async () => ({ outcome: "done" }),
    ...over,
  };
}

const queues: SystemJobQueue[] = [];
afterEach(() => {
  for (const queue of queues.splice(0)) queue.stop();
});

function harness(over: Partial<SystemJobQueueDeps> = {}) {
  const states = new Map<string, Record<string, SystemJobState>>();
  let writes = 0;
  const logger = new InMemoryStructuredLogger();
  const queue = new SystemJobQueue({
    stateStore: {
      read: (projectId) => structuredClone(states.get(projectId ?? "") ?? {}),
      write: (projectId, jobs) => {
        writes++;
        states.set(projectId ?? "", structuredClone(jobs));
      },
    },
    historyStore: { append: () => undefined },
    executor: async () => ({}),
    nextSlotAfter,
    isProjectBusy: () => false,
    isAnyBusy: () => false,
    listProjects: () => ["p"],
    now: () => T0,
    tickMs: TICK_MS,
    logger,
    ...over,
  });
  queues.push(queue);
  return { queue, states, logger, writes: () => writes };
}

describe("SystemJobQueue — 제한시간은 깨어 있던 시간 (T-1515)", () => {
  it("Q1 주입한 타이머로 job.timeoutMs 를 걸고, 그 타이머가 차면 기존과 같은 timeout 으로 기록한다", async () => {
    const { timer, armed } = fakeTimer();
    const never = deferred<SystemJobResult<undefined>>();
    const h = harness({ timer });
    h.queue.register(makeJob({ id: "slow", timeoutMs: 7_000, run: () => never.promise }));
    h.queue.start();
    await settle();
    expect(armed.map((a) => a.ms)).toEqual([7_000]);

    armed[0]!.fire();
    await settle();
    const state = h.states.get("p")?.["slow"];
    expect(state?.lastResult).toMatchObject({ outcome: "failed", reason: "timeout" });
    expect(state?.consecutiveFailures).toBe(1);
    never.resolve({ outcome: "done" });
  });

  it("Q2 제한시간 안에 끝나면 타이머를 풀고, 뒤늦게 차도 기록이 바뀌지 않는다", async () => {
    const { timer, armed } = fakeTimer();
    const h = harness({ timer });
    h.queue.register(makeJob({ id: "quick" }));
    h.queue.start();
    await settle();
    expect(armed).toHaveLength(1);
    expect(armed[0]!.cancelled).toBe(true);
    const before = structuredClone(h.states.get("p")?.["quick"]);
    expect(before?.lastResult).toMatchObject({ outcome: "done" });

    armed[0]!.fire();
    await settle();
    expect(h.states.get("p")?.["quick"]).toEqual(before);
  });

  it("Q7 타이머를 주지 않으면 벽시계로 시간 초과한다 (회귀)", async () => {
    const never = deferred<SystemJobResult<undefined>>();
    const h = harness();
    const handle = h.queue.register(makeJob({ id: "slow", timeoutMs: 20, run: () => never.promise }));
    h.queue.start();
    await expect(h.queue.request(handle, "p")).resolves.toEqual({ outcome: "failed", reason: "timeout" });
    never.resolve({ outcome: "done" });
  });
});

describe("SystemJobQueue — 예약 실행은 안정적으로 깬 뒤 (T-1515 D4)", () => {
  it("Q3 깬 직후 tick 은 due 작업을 시작하지 않고 상태도 그대로 두며, 안정된 뒤 tick 이 시작한다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const w = fakeWake(0);
    const h = harness({ wake: w.wake });
    h.queue.register(makeJob({ id: "distill", run }));
    h.queue.start();
    await settle();
    const statusBefore = h.queue.status();
    const writesBefore = h.writes();
    h.queue.wake();
    await settle();
    expect(run).not.toHaveBeenCalled();
    expect(h.queue.status()).toEqual(statusBefore);
    expect(h.writes()).toBe(writesBefore);
    expect(h.logger.snapshot().filter((r) => r.level === "warn" || r.level === "error")).toEqual([]);

    w.set(STABLE_WAKE_MS);
    h.queue.wake();
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("Q4 깬 직후에도 request 는 바로 시작한다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness({ wake: fakeWake(0).wake });
    const handle = h.queue.register(makeJob({ id: "distill", run }));
    h.queue.start();
    await expect(h.queue.request(handle, "p")).resolves.toEqual({ outcome: "done" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("Q5 깬 직후에도 기다리는 prepare 는 시작한다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness({ wake: fakeWake(0).wake });
    const handle = h.queue.register(makeJob({ id: "daily", run }));
    h.queue.start();
    await expect(h.queue.prepare(handle, "p")).resolves.toEqual({ outcome: "done" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("Q6 wake 가 없거나 깨어난 적이 없으면(Infinity) due 작업이 바로 시작한다", async () => {
    for (const wake of [undefined, fakeWake(Infinity).wake]) {
      const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
      const h = harness(wake ? { wake } : {});
      h.queue.register(makeJob({ id: "distill", run }));
      h.queue.start();
      await settle();
      expect(run).toHaveBeenCalledTimes(1);
    }
  });

  it("Q8 경계: STABLE_WAKE_MS - 1 이면 막고 STABLE_WAKE_MS 면 시작한다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const w = fakeWake(STABLE_WAKE_MS - 1);
    const h = harness({ wake: w.wake });
    h.queue.register(makeJob({ id: "distill", run }));
    h.queue.start();
    await settle();
    expect(run).not.toHaveBeenCalled();
    w.set(STABLE_WAKE_MS);
    h.queue.wake();
    await settle();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
