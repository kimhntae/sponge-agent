import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SystemJobQueue,
  type SystemJobFailureAlert,
  type SystemJobHandle,
  type SystemJobQueueDeps,
} from "../../../src/app/system-jobs/queue.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import type {
  SystemJob,
  SystemJobResult,
  SystemJobRunLine,
  SystemJobState,
} from "../../../src/contracts/system-jobs/job.js";
import { backoffMs } from "../../../src/core/system-jobs/backoff.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

// A fake weekly schedule: slots at every multiple of one week since the epoch, so tests do not depend on cron or TZ.
const WEEK = 7 * 24 * 3600_000;
const T0 = 100 * WEEK + 3600_000; // one hour after slot #100
const AFTER_LATEST_SLOT = T0 - 1000;
const BEFORE_LATEST_SLOT = 99 * WEEK + 1000;
const nextSlotAfter = (_expr: string, afterMs: number): number => (Math.floor(afterMs / WEEK) + 1) * WEEK;

type Scope = Record<string, SystemJobState>;
type HistoryEntry = { projectId: string | undefined; line: SystemJobRunLine };

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeJob<R = undefined>(over: Partial<SystemJob<R>> & { id: string }): SystemJob<R> {
  return {
    scope: "project",
    schedule: { kind: "cron", expr: "weekly" },
    needs: "model",
    timeoutMs: 10_000,
    run: async () => ({ outcome: "done" }),
    ...over,
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

const queues: SystemJobQueue[] = [];

function harness(
  over: Partial<SystemJobQueueDeps> & { projects?: string[]; initial?: Record<string, Scope> } = {},
) {
  const states = new Map<string, Scope>(Object.entries(over.initial ?? {}));
  const writes: Array<string | undefined> = [];
  const history: HistoryEntry[] = [];
  const busy = new Set<string>();
  const logger = new InMemoryStructuredLogger();
  const executor = vi.fn<AttemptExecutor>(async () => ({}));
  const onSettled = vi.fn();
  const queue = new SystemJobQueue({
    stateStore: {
      read: (projectId) => structuredClone(states.get(projectId ?? "") ?? {}),
      write: (projectId, jobs) => {
        writes.push(projectId);
        states.set(projectId ?? "", structuredClone(jobs));
      },
    },
    historyStore: { append: (projectId, line) => history.push({ projectId, line }) },
    executor,
    nextSlotAfter,
    isProjectBusy: (projectId) => busy.has(projectId),
    isAnyBusy: () => busy.size > 0,
    listProjects: () => over.projects ?? ["p"],
    onSettled,
    logger,
    ...over,
  });
  queues.push(queue);
  return { queue, states, writes, history, busy, logger, executor, onSettled };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  for (const queue of queues.splice(0)) queue.stop();
  vi.useRealTimers();
});

describe("SystemJobQueue — 미룸", () => {
  it("R6 프로젝트가 busy 이면 모델 작업을 미루고, 풀린 뒤 wake() 는 다음 틱을 기다리지 않고 실행한다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness();
    h.queue.register(makeJob({ id: "distill", run }));
    h.busy.add("p");
    h.queue.start();
    await flush();
    expect(run).not.toHaveBeenCalled();

    h.busy.delete("p");
    h.queue.wake();
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("R6 wake() 가 없어도 다음 틱에 실행한다 (안전망)", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness();
    h.queue.register(makeJob({ id: "distill", run }));
    h.busy.add("p");
    h.queue.start();
    await flush();
    h.busy.delete("p");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("R6 전역 작업은 아무 프로젝트나 busy 이면 미룬다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness({ projects: ["a", "b"] });
    h.queue.register(makeJob({ id: "global-model", scope: "global", run }));
    h.busy.add("b");
    h.queue.start();
    await flush();
    expect(run).not.toHaveBeenCalled();

    h.busy.clear();
    h.queue.wake();
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("I3 다른 프로젝트의 busy 는 이 프로젝트의 작업을 막지 않는다", async () => {
    const seen: Array<string | undefined> = [];
    const h = harness({ projects: ["a", "b"] });
    h.queue.register(
      makeJob({
        id: "distill",
        run: async (ctx) => {
          seen.push(ctx.projectId);
          return { outcome: "done" };
        },
      }),
    );
    h.busy.add("b");
    h.queue.start();
    await flush();
    expect(seen).toEqual(["a"]);
  });
});

describe("SystemJobQueue — runNow", () => {
  function seededJob(run: SystemJob<string>["run"]) {
    return makeJob<string>({ id: "distill", seed: () => AFTER_LATEST_SLOT, run });
  }

  it("R7 request 는 프로젝트가 busy 여도 즉시 실행돼 작업의 결과 값을 낸다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<string>> => ({ outcome: "done", value: "distilled" }));
    const h = harness();
    const handle = h.queue.register(seededJob(run));
    h.busy.add("p");
    h.queue.start();
    const result = await h.queue.request(handle, "p");
    expect(run).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ outcome: "done", value: "distilled" });
    expect(h.history.map((e) => e.line.trigger)).toEqual(["request"]);
  });

  it("R7 prepare 는 busy 동안 대기하고 wake() 뒤에 해결된다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<string>> => ({ outcome: "done", value: "ready" }));
    const h = harness();
    const handle = h.queue.register(seededJob(run));
    h.busy.add("p");
    h.queue.start();
    const pending = h.queue.prepare(handle, "p");
    await flush();
    expect(run).not.toHaveBeenCalled();

    h.busy.delete("p");
    h.queue.wake();
    await expect(pending).resolves.toEqual({ outcome: "done", value: "ready" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("R7 같은 작업·범위의 request 가 겹치면 새 실행 없이 합류해 같은 값을 받는다", async () => {
    const gate = deferred<SystemJobResult<string>>();
    const run = vi.fn(() => gate.promise);
    const h = harness();
    const handle = h.queue.register(seededJob(run));
    h.queue.start();
    const first = h.queue.request(handle, "p");
    await flush();
    const second = h.queue.request(handle, "p");
    await flush();
    gate.resolve({ outcome: "done", value: "once" });
    const [a, b] = await Promise.all([first, second]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(a).toEqual({ outcome: "done", value: "once" });
    expect(b).toEqual(a);
  });

  it("R7 대기 중인 prepare 에 request 가 합류해도 실행은 한 번이다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<string>> => ({ outcome: "done", value: "v" }));
    const h = harness();
    const handle = h.queue.register(seededJob(run));
    h.busy.add("p");
    h.queue.start();
    const prepared = h.queue.prepare(handle, "p");
    const requested = h.queue.request(handle, "p");
    const [a, b] = await Promise.all([prepared, requested]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
  });

  describe("D7(T-173) 실패 대기 중의 runNow", () => {
    const RETRY_AT = T0 + 10 * 60_000;
    const failing = (projectId: string): Record<string, Scope> => ({
      [projectId]: {
        distill: {
          lastRunAt: new Date(AFTER_LATEST_SLOT).toISOString(),
          consecutiveFailures: 1,
          retryAt: new Date(RETRY_AT).toISOString(),
        },
      },
    });

    it("R-5a request 는 실패 대기를 무시하고 실행된다 (기존 동작)", async () => {
      const run = vi.fn(async (): Promise<SystemJobResult<string>> => ({ outcome: "done", value: "now" }));
      const h = harness({ initial: failing("p") });
      const handle = h.queue.register(seededJob(run));
      h.queue.start();
      await expect(h.queue.request(handle, "p")).resolves.toEqual({ outcome: "done", value: "now" });
      expect(run).toHaveBeenCalledTimes(1);
    });

    it("R-5b prepare 는 실패 대기 동안 곧바로 failed: backoff 로 답하고 실행하지 않으며, 대기가 끝나면 실행된다", async () => {
      const run = vi.fn(async (): Promise<SystemJobResult<string>> => ({ outcome: "done", value: "ready" }));
      const h = harness({ initial: failing("p") });
      const handle = h.queue.register(seededJob(run));
      h.queue.start();
      for (let i = 0; i < 3; i += 1) {
        await expect(h.queue.prepare(handle, "p")).resolves.toEqual({ outcome: "failed", reason: "backoff" });
      }
      await flush();
      expect(run).not.toHaveBeenCalled();
      expect(h.history).toEqual([]);

      vi.setSystemTime(RETRY_AT + 1000);
      await expect(h.queue.prepare(handle, "p")).resolves.toEqual({ outcome: "done", value: "ready" });
      expect(run).toHaveBeenCalledTimes(1);
      expect(h.history.map((e) => e.line.trigger)).toEqual(["prepare"]);
    });

    it("R-5c 한 프로젝트의 실패 대기는 다른 프로젝트의 prepare 를 막지 않는다", async () => {
      const seen: Array<string | undefined> = [];
      const h = harness({ projects: ["a", "b"], initial: failing("a") });
      const handle = h.queue.register(
        seededJob(async (ctx) => {
          seen.push(ctx.projectId);
          return { outcome: "done", value: "v" };
        }),
      );
      h.queue.start();
      await expect(h.queue.prepare(handle, "a")).resolves.toEqual({ outcome: "failed", reason: "backoff" });
      await expect(h.queue.prepare(handle, "b")).resolves.toEqual({ outcome: "done", value: "v" });
      expect(seen).toEqual(["b"]);
    });

    it("실패 대기 중이라도 이미 도는 실행에는 prepare 가 합류한다", async () => {
      const gate = deferred<SystemJobResult<string>>();
      const run = vi.fn(() => gate.promise);
      const h = harness({ initial: failing("p") });
      const handle = h.queue.register(seededJob(run));
      h.queue.start();
      const requested = h.queue.request(handle, "p");
      await flush();
      const prepared = h.queue.prepare(handle, "p");
      gate.resolve({ outcome: "done", value: "joined" });
      await expect(prepared).resolves.toEqual({ outcome: "done", value: "joined" });
      await requested;
      expect(run).toHaveBeenCalledTimes(1);
    });
  });

  it("D20 다른 모델 작업이 도는 중의 request 는 줄을 서고 앞 작업이 끝나면 실행된다", async () => {
    const gates = new Map<string, ReturnType<typeof deferred<SystemJobResult<string>>>>([
      ["a", deferred()],
      ["b", deferred()],
    ]);
    const started: string[] = [];
    const h = harness({ projects: ["a", "b"] });
    const handle = h.queue.register(
      seededJob((ctx) => {
        started.push(ctx.projectId ?? "");
        return gates.get(ctx.projectId ?? "")!.promise;
      }),
    );
    h.queue.start();
    const first = h.queue.request(handle, "a");
    await flush();
    const second = h.queue.request(handle, "b");
    await flush();
    expect(started).toEqual(["a"]);

    gates.get("a")!.resolve({ outcome: "done", value: "A" });
    await expect(first).resolves.toEqual({ outcome: "done", value: "A" });
    await flush();
    expect(started).toEqual(["a", "b"]);

    gates.get("b")!.resolve({ outcome: "done", value: "B" });
    await expect(second).resolves.toEqual({ outcome: "done", value: "B" });
  });

  it("범위가 project 인 작업에 projectId 없이 부르면 실패로 답한다", async () => {
    const h = harness();
    const handle = h.queue.register(seededJob(async () => ({ outcome: "done" })));
    h.queue.start();
    await expect(h.queue.request(handle)).resolves.toEqual({ outcome: "failed", reason: "no project" });
  });
});

describe("SystemJobQueue — 채우기", () => {
  const TEN = Array.from({ length: 10 }, (_, i) => `proj-${i}`);

  function trackedRun() {
    const counters = { active: 0, max: 0, calls: 0 };
    const run = async (): Promise<SystemJobResult<undefined>> => {
      counters.calls += 1;
      counters.active += 1;
      counters.max = Math.max(counters.max, counters.active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      counters.active -= 1;
      return { outcome: "done" };
    };
    return { counters, run };
  }

  it("R8 기록 없는 기존 프로젝트 10개의 seed 가 마지막 회차 뒤이면 첫 틱에 실행 0회", async () => {
    const { counters, run } = trackedRun();
    const h = harness({ projects: TEN });
    h.queue.register(makeJob({ id: "distill", seed: () => AFTER_LATEST_SLOT, run }));
    h.queue.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(counters.calls).toBe(0);
  });

  it("R8 seed 가 없으면 프로젝트당 1회, 동시에 1개만 돈다", async () => {
    const { counters, run } = trackedRun();
    const h = harness({ projects: TEN });
    h.queue.register(makeJob({ id: "distill", run }));
    h.queue.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(counters.calls).toBe(10);
    expect(counters.max).toBe(1);
    expect(new Set(h.history.map((e) => e.projectId)).size).toBe(10);
  });

  it("R8 seed 가 지난 회차 이전이면 프로젝트당 1회, 동시에 1개만 돈다", async () => {
    const { counters, run } = trackedRun();
    const h = harness({ projects: TEN });
    h.queue.register(makeJob({ id: "distill", seed: () => BEFORE_LATEST_SLOT, run }));
    h.queue.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(counters.calls).toBe(10);
    expect(counters.max).toBe(1);
  });

  it("R8 addProject 는 만든 시각으로 채워 다음 회차 전까지 실행 0회, project_added 로그는 한 번", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness({ projects: [] });
    h.queue.register(makeJob({ id: "distill", run }));
    h.queue.start();
    h.queue.addProject("fresh");
    h.queue.addProject("fresh");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(run).not.toHaveBeenCalled();
    expect(h.states.get("fresh")?.distill?.lastRunAt).toBe(new Date(T0).toISOString());
    const added = h.logger.snapshot().filter((e) => e.event === "system_jobs.project_added");
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ projectId: "fresh", jobs: ["distill"] });
  });

  it("R8 addProject 한 프로젝트도 다음 회차가 오면 실행한다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness({ projects: [] });
    h.queue.register(makeJob({ id: "distill", run }));
    h.queue.start();
    h.queue.addProject("fresh");
    await vi.advanceTimersByTimeAsync(WEEK);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("R5 기록 파일이 깨져 빈 기록으로 읽혀도 첫 틱에 seed 로 판정된다", async () => {
    const skipped = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const ran = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness({
      stateStore: { read: () => ({}), write: () => undefined },
    });
    h.queue.register(makeJob({ id: "seeded", seed: () => AFTER_LATEST_SLOT, run: skipped }));
    h.queue.register(makeJob({ id: "unseeded", run: ran }));
    h.queue.start();
    await flush();
    expect(skipped).not.toHaveBeenCalled();
    expect(ran).toHaveBeenCalledTimes(1);
  });
});

describe("SystemJobQueue — 격리", () => {
  const failures: Array<[string, SystemJob<undefined>["run"]]> = [
    [
      "동기 throw",
      () => {
        throw new Error("boom");
      },
    ],
    ["reject", () => Promise.reject(new Error("boom"))],
  ];

  it.each(failures)("R9 작업 A 가 %s 해도 기록되고 같은 틱의 B 는 성공한다", async (_name, failing) => {
    const b = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness();
    h.queue.register(makeJob({ id: "A", needs: "none", run: failing }));
    h.queue.register(makeJob({ id: "B", needs: "none", run: b }));
    h.queue.start();
    await flush();

    const state = h.states.get("p");
    expect(state?.A).toMatchObject({
      consecutiveFailures: 1,
      lastResult: { outcome: "failed", reason: "boom" },
      retryAt: new Date(T0 + backoffMs(1)).toISOString(),
    });
    expect(state?.A?.lastRunAt).toBeUndefined();
    expect(state?.B).toMatchObject({ lastRunAt: new Date(T0).toISOString(), consecutiveFailures: 0 });
    expect(b).toHaveBeenCalledTimes(1);
    expect(h.history.find((e) => e.line.job === "A")?.line).toMatchObject({ outcome: "failed", reason: "boom" });
  });

  it("R9 대기 시간 안에는 A 를 다시 부르지 않고, 지나면 부른다", async () => {
    const a = vi.fn(async (): Promise<SystemJobResult<undefined>> => {
      throw new Error("boom");
    });
    const tickMs = 10_000;
    const h = harness({ tickMs });
    h.queue.register(makeJob({ id: "A", needs: "none", run: a }));
    h.queue.start();
    await flush();
    expect(a).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(backoffMs(1) - tickMs);
    expect(a).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(tickMs);
    expect(a).toHaveBeenCalledTimes(2);
    expect(h.states.get("p")?.A?.consecutiveFailures).toBe(2);
  });
});

describe("SystemJobQueue — 제한시간 (I2)", () => {
  it("I2 signal 을 무시하는 작업은 100ms 에 실패로 기록되지만 자리는 settle 까지 유지된다", async () => {
    const run = vi.fn(async (_ctx: unknown, signal: AbortSignal): Promise<SystemJobResult<undefined>> => {
      signalSeen = signal;
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { outcome: "done" };
    });
    let signalSeen: AbortSignal | undefined;
    const h = harness({ tickMs: 50 });
    const handle = h.queue.register(makeJob({ id: "slow", timeoutMs: 100, run }));
    h.queue.start();

    await vi.advanceTimersByTimeAsync(99);
    expect(signalSeen?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signalSeen?.aborted).toBe(true);
    expect(h.states.get("p")?.slow?.lastResult).toMatchObject({ outcome: "failed", reason: "timeout" });
    expect(h.history).toHaveLength(1);
    expect(h.history[0]?.line).toMatchObject({ outcome: "failed", reason: "timeout" });
    expect(h.queue.hasRunningProjectJob("p")).toBe(true);
    expect(h.queue.inFlightCount).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    const joined = await h.queue.request(handle, "p");
    expect(joined).toEqual({ outcome: "failed", reason: "timeout" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(h.queue.hasRunningProjectJob("p")).toBe(true);
    expect(h.queue.inFlightCount).toBe(1);
    expect(h.onSettled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    expect(h.queue.hasRunningProjectJob("p")).toBe(false);
    expect(h.queue.inFlightCount).toBe(0);
    expect(h.onSettled).toHaveBeenCalledTimes(1);
    expect(h.states.get("p")?.slow?.lastResult).toMatchObject({ outcome: "failed", reason: "timeout" });
    expect(h.states.get("p")?.slow?.lastRunAt).toBeUndefined();
    expect(h.history).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("I2 signal 을 따라 reject 하는 협조 작업은 실패 기록·이력 줄이 각각 하나이고 자리가 바로 빈다", async () => {
    const h = harness({ tickMs: 50 });
    h.queue.register(
      makeJob({
        id: "coop",
        timeoutMs: 100,
        run: (_ctx, signal) =>
          new Promise<SystemJobResult<undefined>>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      }),
    );
    h.queue.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(h.history).toHaveLength(1);
    expect(h.history[0]?.line).toMatchObject({ outcome: "failed", reason: "timeout" });
    expect(h.queue.inFlightCount).toBe(0);
    expect(h.queue.hasRunningProjectJob("p")).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.history).toHaveLength(1);
    expect(h.onSettled).toHaveBeenCalledTimes(1);
  });
});

describe("SystemJobQueue — 모델 아닌 작업·계량·결과", () => {
  it("D20 모델 작업이 도는 중에도 needs:none 작업 둘은 줄 서지 않고 미룸도 없이 실행된다", async () => {
    const gate = deferred<SystemJobResult<undefined>>();
    const x = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const y = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness();
    h.queue.register(makeJob({ id: "model", run: () => gate.promise }));
    h.queue.register(makeJob({ id: "x", needs: "none", run: x }));
    h.queue.register(makeJob({ id: "y", needs: "none", run: y }));
    h.busy.add("p");
    h.queue.start();
    await flush();
    expect(x).toHaveBeenCalledTimes(1);
    expect(y).toHaveBeenCalledTimes(1);

    h.busy.delete("p");
    h.queue.wake();
    await flush();
    expect(h.queue.inFlightCount).toBe(1);
    gate.resolve({ outcome: "done" });
    await flush();
  });

  it("D21·D22 ctx.llm 호출 두 번의 횟수·토큰·모델이 이력 줄에 남는다", async () => {
    const h = harness();
    h.executor
      .mockResolvedValueOnce({ usage: { inputTokens: 10, outputTokens: 5, model: "m-1" } })
      .mockResolvedValueOnce({ usage: { inputTokens: 3, outputTokens: 2, model: "m-2" } });
    h.queue.register(
      makeJob({
        id: "distill",
        run: async (ctx) => {
          await ctx.llm({} as never);
          await ctx.llm({} as never);
          return { outcome: "done", summary: "two calls" };
        },
      }),
    );
    h.queue.start();
    await flush();
    expect(h.executor).toHaveBeenCalledTimes(2);
    expect(h.history).toHaveLength(1);
    expect(h.history[0]?.line).toMatchObject({
      job: "distill",
      projectId: "p",
      llmCalls: 2,
      tokens: { input: 13, output: 7, cacheRead: 0, cacheWrite: 0 },
      model: "m-2",
      summary: "two calls",
    });
  });

  it("D18 outcome nothing 은 lastRunAt 을 갱신하고 이력에 nothing, LLM 호출 0 으로 남는다", async () => {
    const h = harness();
    h.queue.register(makeJob({ id: "distill", run: async () => ({ outcome: "nothing" }) }));
    h.queue.start();
    await flush();
    expect(h.states.get("p")?.distill).toMatchObject({
      lastRunAt: new Date(T0).toISOString(),
      lastResult: { outcome: "nothing" },
      consecutiveFailures: 0,
    });
    expect(h.history[0]?.line).toMatchObject({ outcome: "nothing", llmCalls: 0 });
  });
});

describe("SystemJobQueue — 프로젝트 삭제 (D13)", () => {
  it("D13 실행 중에는 hasRunningProjectJob 이 true, 끝나면 false", async () => {
    const gate = deferred<SystemJobResult<undefined>>();
    const h = harness();
    h.queue.register(makeJob({ id: "distill", run: () => gate.promise }));
    h.queue.start();
    await flush();
    expect(h.queue.hasRunningProjectJob("p")).toBe(true);
    expect(h.queue.hasRunningProjectJob("other")).toBe(false);
    gate.resolve({ outcome: "done" });
    await flush();
    expect(h.queue.hasRunningProjectJob("p")).toBe(false);
  });

  it("D13 dropProjectJobs 뒤에는 그 프로젝트 작업이 더 돌지 않는다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness();
    h.queue.register(makeJob({ id: "distill", run }));
    h.busy.add("p");
    h.queue.start();
    await flush();
    expect(h.queue.dropProjectJobs("p")).toBe(1);
    expect(h.queue.dropProjectJobs("p")).toBe(0);
    h.busy.clear();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(run).not.toHaveBeenCalled();
  });

  it("D13 대기 중이던 호출자는 project removed 실패로 풀린다", async () => {
    const run = vi.fn(async (): Promise<SystemJobResult<string>> => ({ outcome: "done", value: "v" }));
    const h = harness();
    const handle = h.queue.register(makeJob<string>({ id: "distill", seed: () => AFTER_LATEST_SLOT, run }));
    h.busy.add("p");
    h.queue.start();
    const pending = h.queue.prepare(handle, "p");
    await flush();
    h.queue.dropProjectJobs("p");
    await expect(pending).resolves.toEqual({ outcome: "failed", reason: "project removed" });
    expect(run).not.toHaveBeenCalled();
  });

  it("D13 drop 시점에 돌던 실행은 그 프로젝트의 상태·이력을 쓰지 않는다", async () => {
    const gate = deferred<SystemJobResult<undefined>>();
    const h = harness();
    h.queue.register(makeJob({ id: "distill", run: () => gate.promise }));
    h.queue.start();
    await flush();
    h.queue.dropProjectJobs("p");
    gate.resolve({ outcome: "done" });
    await flush();
    expect(h.writes).not.toContain("p");
    expect(h.states.has("p")).toBe(false);
    expect(h.history).toHaveLength(0);
    expect(h.queue.inFlightCount).toBe(0);
  });
});

describe("SystemJobQueue — 잠든 기기·순서", () => {
  it("잠든 기기: 월 03:59 에서 수 10:00 으로 시계가 한 번에 건너뛰면 다음 틱에 각 작업이 missed 로 한 번씩 돈다", async () => {
    const lastRun = new Date(T0).toISOString();
    const initial: Scope = {
      distill: { lastRunAt: lastRun, consecutiveFailures: 0 },
      review: { lastRunAt: lastRun, consecutiveFailures: 0 },
    };
    const distill = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const review = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness({ initial: { p: initial } });
    h.queue.register(makeJob({ id: "distill", needs: "none", timeoutMs: 600_000, run: distill }));
    h.queue.register(makeJob({ id: "review", needs: "none", run: review }));
    h.queue.start();
    await flush();
    expect(distill).not.toHaveBeenCalled();

    vi.setSystemTime(102 * WEEK + 2 * 24 * 3600_000 + 10 * 3600_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(distill).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(1);
    expect(h.history.map((e) => e.line.trigger)).toEqual(["missed", "missed"]);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(distill).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(1);
  });

  it("WM-04 구조 점검은 같은 회차의 증류 뒤에 돈다", async () => {
    const gate = deferred<SystemJobResult<undefined>>();
    const distill = vi.fn(() => gate.promise);
    const review = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness();
    // Registered before its dependency on purpose: ordering must come from `after`, not registration order.
    h.queue.register(makeJob({ id: "structure-review", needs: "none", after: ["distill"], run: review }));
    h.queue.register(makeJob({ id: "distill", needs: "none", timeoutMs: 600_000, run: distill }));
    h.queue.start();
    await flush();
    expect(distill).toHaveBeenCalledTimes(1);
    expect(review).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(review).not.toHaveBeenCalled();

    gate.resolve({ outcome: "done" });
    await flush();
    expect(review).toHaveBeenCalledTimes(1);
    expect(h.history.map((e) => e.line.job)).toEqual(["distill", "structure-review"]);
  });
});

describe("SystemJobQueue — PM-25", () => {
  it("PM-25 시스템 작업은 에이전트 실행을 만들지 않는다", async () => {
    const isProjectBusy = vi.fn(() => false);
    const first = vi.fn(async (ctx: { llm: AttemptExecutor }): Promise<SystemJobResult<undefined>> => {
      await ctx.llm({} as never);
      return { outcome: "done" };
    });
    const second = vi.fn(async (): Promise<SystemJobResult<undefined>> => ({ outcome: "done" }));
    const h = harness({ isProjectBusy });
    h.queue.register(makeJob({ id: "first", run: first }));
    h.queue.register(makeJob({ id: "second", run: second }));
    h.queue.start();
    await vi.advanceTimersByTimeAsync(1_000);

    // The queue consults the predicate but a running system job never flips it: no job holds the next one back.
    expect(isProjectBusy).toHaveBeenCalledWith("p");
    expect(isProjectBusy.mock.results.every((r) => r.value === false)).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    // The only outside call a job can make is the executor.
    expect(h.executor).toHaveBeenCalledTimes(1);
    expect(h.history.map((e) => e.line.outcome)).toEqual(["done", "done"]);
  });
});

describe("SystemJobQueue — 연속 실패 알림 (T-179 D2·D3)", () => {
  const boom = async (): Promise<SystemJobResult<undefined>> => {
    throw new Error("boom");
  };

  function withAlerts(over: Parameters<typeof harness>[0] = {}) {
    const h = harness(over);
    const alerts: SystemJobFailureAlert[] = [];
    h.queue.setOnFailureAlert((alert) => alerts.push(alert));
    return { ...h, alerts };
  }

  /** One run that ends and releases its slot, so the next request starts a new run instead of joining. */
  async function runOnce(queue: SystemJobQueue, handle: SystemJobHandle<undefined>, projectId?: string) {
    const result = await queue.request(handle, projectId);
    await flush();
    return result;
  }

  it("C4 1·2회째 실패에는 알리지 않고, 연속 3회째에 한 번 알린다", async () => {
    const h = withAlerts();
    const handle = h.queue.register(makeJob({ id: "distill", seed: () => AFTER_LATEST_SLOT, run: boom }));
    h.queue.start();
    await runOnce(h.queue, handle, "p");
    await runOnce(h.queue, handle, "p");
    expect(h.alerts).toEqual([]);
    await runOnce(h.queue, handle, "p");
    expect(h.alerts).toEqual([{ job: "distill", projectId: "p", failures: 3, reason: "boom" }]);
    await runOnce(h.queue, handle, "p");
    await runOnce(h.queue, handle, "p");
    expect(h.alerts).toHaveLength(1);
    expect(h.states.get("p")?.distill?.consecutiveFailures).toBe(5);
  });

  it("C5 상태 파일에 이미 3회 실패가 있으면 재기동 뒤 4·5회째에도 알리지 않는다", async () => {
    const h = withAlerts({
      initial: {
        p: {
          distill: {
            lastRunAt: new Date(AFTER_LATEST_SLOT).toISOString(),
            consecutiveFailures: 3,
            lastResult: { outcome: "failed", at: new Date(T0 - 60_000).toISOString(), reason: "boom" },
            retryAt: new Date(T0 - 1000).toISOString(),
          },
        },
      },
    });
    const handle = h.queue.register(makeJob({ id: "distill", seed: () => AFTER_LATEST_SLOT, run: boom }));
    h.queue.start();
    await flush();
    await runOnce(h.queue, handle, "p");
    expect(h.states.get("p")?.distill?.consecutiveFailures).toBe(4);
    await runOnce(h.queue, handle, "p");
    expect(h.states.get("p")?.distill?.consecutiveFailures).toBe(5);
    expect(h.alerts).toEqual([]);
  });

  it("C6 성공으로 끊긴 뒤 다시 3회 연속 실패하면 또 한 번 알린다", async () => {
    let fail = true;
    const run = async (): Promise<SystemJobResult<undefined>> => {
      if (fail) throw new Error("boom");
      return { outcome: "done" };
    };
    const h = withAlerts();
    const handle = h.queue.register(makeJob({ id: "distill", seed: () => AFTER_LATEST_SLOT, run }));
    h.queue.start();
    for (let i = 0; i < 3; i += 1) await runOnce(h.queue, handle, "p");
    expect(h.alerts).toHaveLength(1);
    fail = false;
    await runOnce(h.queue, handle, "p");
    expect(h.states.get("p")?.distill?.consecutiveFailures).toBe(0);
    fail = true;
    for (let i = 0; i < 3; i += 1) await runOnce(h.queue, handle, "p");
    expect(h.alerts).toHaveLength(2);
  });

  it("C7 실행 중 삭제된 프로젝트의 3회째 실패는 알리지 않는다", async () => {
    const gate = deferred<SystemJobResult<undefined>>();
    const h = withAlerts({
      initial: {
        p: {
          distill: {
            lastRunAt: new Date(AFTER_LATEST_SLOT).toISOString(),
            consecutiveFailures: 2,
            retryAt: new Date(T0 - 1000).toISOString(),
          },
        },
      },
    });
    const handle = h.queue.register(makeJob({ id: "distill", seed: () => AFTER_LATEST_SLOT, run: () => gate.promise }));
    h.queue.start();
    void h.queue.request(handle, "p");
    await flush();
    expect(h.queue.hasRunningProjectJob("p")).toBe(true);
    h.queue.dropProjectJobs("p");
    gate.reject(new Error("boom"));
    await flush();
    expect(h.alerts).toEqual([]);
  });

  it("C8 알림 listener 가 throw 해도 기록·finished·다음 대기·다음 실행은 그대로이고 warn 로그 하나가 남는다", async () => {
    const h = harness();
    const activity: string[] = [];
    h.queue.setOnActivity((event) => activity.push(event.status));
    h.queue.setOnFailureAlert(() => {
      throw new Error("listener boom");
    });
    const run = vi.fn(boom);
    const handle = h.queue.register(makeJob({ id: "distill", seed: () => AFTER_LATEST_SLOT, run }));
    h.queue.start();
    await runOnce(h.queue, handle, "p");
    await runOnce(h.queue, handle, "p");
    await expect(runOnce(h.queue, handle, "p")).resolves.toEqual({ outcome: "failed", reason: "boom" });
    await flush();
    const state = h.states.get("p")?.distill;
    expect(state?.consecutiveFailures).toBe(3);
    expect(state?.retryAt).toBe(new Date(T0 + backoffMs(3)).toISOString());
    expect(activity.filter((s) => s === "finished")).toHaveLength(3);
    expect(h.logger.snapshot().filter((e) => e.event === "system_jobs.failure_alert_listener_failed")).toHaveLength(1);
    // the queue keeps working: the next run is recorded as usual
    await runOnce(h.queue, handle, "p");
    expect(run).toHaveBeenCalledTimes(4);
    expect(h.states.get("p")?.distill?.consecutiveFailures).toBe(4);
  });

  it("C9 전역 작업이 3회 연속 실패하면 projectId 없이 한 번 알린다", async () => {
    const h = withAlerts();
    const handle = h.queue.register(
      makeJob({ id: "retention", scope: "global", needs: "none", seed: () => AFTER_LATEST_SLOT, run: boom }),
    );
    h.queue.start();
    for (let i = 0; i < 3; i += 1) await runOnce(h.queue, handle);
    expect(h.alerts).toEqual([{ job: "retention", failures: 3, reason: "boom" }]);
  });
});
