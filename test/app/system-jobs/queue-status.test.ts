/**
 * 큐의 읽기 쪽 — status()·setOnActivity (T-174 D3·D5, §5 C-15·C-16).
 * 큐의 실행 규칙은 queue.test.ts 가 지킨다. 여기서는 "보기만 해서는 아무것도 바뀌지 않는다"와 이벤트 수를 본다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SystemJobQueue, type SystemJobQueueDeps } from "../../../src/app/system-jobs/queue.js";
import type { SystemJobActivityPayload } from "../../../src/contracts/gateway/system-job-activity.js";
import type { SystemJob, SystemJobResult, SystemJobState } from "../../../src/contracts/system-jobs/job.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const WEEK = 7 * 24 * 3600_000;
const T0 = 100 * WEEK + 3600_000;
const nextSlotAfter = (_expr: string, afterMs: number): number => (Math.floor(afterMs / WEEK) + 1) * WEEK;
const iso = (ms: number): string => new Date(ms).toISOString();

type Scope = Record<string, SystemJobState>;

function makeJob(over: Partial<SystemJob<undefined>> & { id: string }): SystemJob<undefined> {
  return {
    scope: "project",
    schedule: { kind: "cron", expr: "weekly" },
    needs: "model",
    timeoutMs: 10_000,
    run: async () => ({ outcome: "done" }),
    ...over,
  };
}

const queues: SystemJobQueue[] = [];

function harness(over: Partial<SystemJobQueueDeps> & { projects?: string[]; initial?: Record<string, Scope> } = {}) {
  const states = new Map<string, Scope>(Object.entries(over.initial ?? {}));
  const writes: Array<string | undefined> = [];
  const logger = new InMemoryStructuredLogger();
  const queue = new SystemJobQueue({
    stateStore: {
      read: (projectId) => structuredClone(states.get(projectId ?? "") ?? {}),
      write: (projectId, jobs) => {
        writes.push(projectId);
        states.set(projectId ?? "", structuredClone(jobs));
      },
    },
    historyStore: { append: () => undefined },
    executor: async () => ({}),
    nextSlotAfter,
    isProjectBusy: () => false,
    isAnyBusy: () => false,
    listProjects: () => over.projects ?? ["p"],
    logger,
    ...over,
  });
  queues.push(queue);
  return { queue, states, writes, logger };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  for (const queue of queues.splice(0)) queue.stop();
  vi.useRealTimers();
});

describe("status() — 읽기만 한다", () => {
  it("C-15 WM-04 기록 없는 작업을 보고도 seed 를 쓰지 않고 실행하지 않는다", () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const seed = vi.fn(() => T0 - 1000);
    const { queue, writes } = harness();
    queue.register(makeJob({ id: "distill", run, seed }));
    queue.addProject("p");
    const lines = queue.status();
    expect(lines).toEqual([{ job: "distill", projectId: "p", running: false, consecutiveFailures: 0, nextRunAt: iso(T0) }]);
    expect(writes).toEqual([]);
    expect(seed).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("등록 작업 × 범위마다 한 줄 — 마지막 성공·결과·다음 예정, 실패 대기가 회차보다 늦으면 대기 시각", () => {
    const lastRun = 100 * WEEK + 60_000;
    const retryAt = 102 * WEEK;
    const { queue } = harness({
      projects: ["a", "b"],
      initial: {
        a: { distill: { lastRunAt: iso(lastRun), lastResult: { outcome: "done", at: iso(lastRun + 5000) }, consecutiveFailures: 0 } },
        b: {
          distill: {
            lastRunAt: iso(lastRun),
            lastResult: { outcome: "failed", at: iso(T0 - 10), reason: "timeout" },
            consecutiveFailures: 2,
            retryAt: iso(retryAt),
          },
        },
        "": { retention: { lastRunAt: iso(lastRun), consecutiveFailures: 0 } },
      },
    });
    queue.register(makeJob({ id: "distill" }));
    queue.register(makeJob({ id: "retention", scope: "global", needs: "none" }));
    queue.start();
    const lines = queue.status();
    expect(lines).toEqual([
      {
        job: "distill",
        projectId: "a",
        running: false,
        lastRunAt: iso(lastRun),
        lastResult: { outcome: "done", at: iso(lastRun + 5000) },
        consecutiveFailures: 0,
        nextRunAt: iso(101 * WEEK),
      },
      {
        job: "distill",
        projectId: "b",
        running: false,
        lastRunAt: iso(lastRun),
        lastResult: { outcome: "failed", at: iso(T0 - 10), reason: "timeout" },
        consecutiveFailures: 2,
        nextRunAt: iso(retryAt),
      },
      { job: "retention", running: false, lastRunAt: iso(lastRun), consecutiveFailures: 0, nextRunAt: iso(101 * WEEK) },
    ]);
  });

  it("실행 중인 것만 running: true", async () => {
    let release: () => void = () => undefined;
    const { queue } = harness({ projects: ["a"] });
    queue.register(
      makeJob({
        id: "distill",
        run: () =>
          new Promise<SystemJobResult<undefined>>((resolve) => {
            release = () => resolve({ outcome: "done" });
          }),
      }),
    );
    queue.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.status()[0]?.running).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.status()[0]?.running).toBe(false);
  });
});

describe("setOnActivity — 실행 시작·끝 (D5)", () => {
  it("C-16 성공·실패 모두 started·finished 각 1회, 합류 요청은 이벤트를 더 내지 않는다", async () => {
    const events: SystemJobActivityPayload[] = [];
    let release: (r: SystemJobResult<undefined>) => void = () => undefined;
    const { queue } = harness({ projects: ["a"] });
    const handle = queue.register(
      makeJob({
        id: "distill",
        run: () =>
          new Promise<SystemJobResult<undefined>>((resolve) => {
            release = resolve;
          }),
      }),
    );
    queue.setOnActivity((event) => events.push(event));
    queue.start();
    await vi.advanceTimersByTimeAsync(0);
    const joined = queue.request(handle, "a");
    expect(events).toEqual([{ job: "distill", projectId: "a", status: "started" }]);
    release({ outcome: "failed", reason: "boom" });
    await joined;
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([
      { job: "distill", projectId: "a", status: "started" },
      { job: "distill", projectId: "a", status: "finished" },
    ]);
  });

  it("전역 작업은 projectId 없이 내고, 리스너가 throw 해도 실행 결과·기록은 그대로", async () => {
    const { queue, states, logger } = harness({ projects: [] });
    queue.register(makeJob({ id: "retention", scope: "global", needs: "none" }));
    queue.setOnActivity(() => {
      throw new Error("listener down");
    });
    queue.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(states.get("")?.["retention"]?.lastResult?.outcome).toBe("done");
    expect(logger.snapshot().some((entry) => entry.event === "system_jobs.activity_listener_failed")).toBe(true);
  });
});
