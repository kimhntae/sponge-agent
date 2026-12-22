/**
 * TelegramPollingSupervisor — 폴링이 실패로 끝나면 지수 대기로 다시 시작하고, 상한에서 멈추고, stop 뒤에는 다시 시작하지 않는다(T-1204).
 *
 * `start`·타이머·로거·정책을 모두 주입해 실제 시간을 쓰지 않는다.
 */
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { HttpError, type Transformer } from "grammy";
import {
  TelegramPollingSupervisor,
  getUpdatesWatch,
  type AbortAfter,
  type PollingRestartPolicy,
  type PollingTimers,
} from "../../../../src/adapters/channels/telegram/polling-supervisor.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { FAKE_TOKEN } from "../../../helpers/fake-telegram-api.js";

const POLICY: PollingRestartPolicy = { maxRestarts: 5, baseDelayMs: 5_000, maxDelayMs: 300_000 };
const POLLING_STATES = ["starting", "running", "restarting", "failed", "stopped"];

type Attempt = { resolve: () => void; reject: (err: unknown) => void; onStart: () => void };

/** 시도마다 손으로 끝내는 `start` 와, 대기를 모아 두었다가 손으로 깨우는 타이머. */
function rig(policy: PollingRestartPolicy | null = POLICY) {
  const attempts: Attempt[] = [];
  const start = vi.fn(
    (onStart: () => void) =>
      new Promise<void>((resolve, reject) => {
        attempts.push({ resolve, reject, onStart });
      }),
  );
  const waits: number[] = [];
  const pending: Array<() => void> = [];
  const unref = vi.fn();
  const timers: PollingTimers = {
    set: (fn, ms) => {
      waits.push(ms);
      pending.push(fn);
      return { unref };
    },
  };
  const logger = new InMemoryStructuredLogger();
  const supervisor = new TelegramPollingSupervisor({ start, policy: policy ?? undefined, timers, logger });
  /** 예약된 대기 하나를 깨운다. */
  const fire = () => {
    const fn = pending.shift();
    if (!fn) throw new Error("no pending wait");
    fn();
  };
  const events = (level: string, event: string) =>
    logger.snapshot().filter((r) => r.level === level && r.event === event);
  return { supervisor, start, attempts, waits, pending, unref, fire, events, logger };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const conflict = () => new Error("Call to 'getUpdates' failed! (409: Conflict: terminated by other getUpdates request)");

/** 시도를 reject 하고 그 처리가 끝날 때까지 기다린다. */
async function failLatest(r: ReturnType<typeof rig>, err: unknown = conflict()) {
  r.attempts.at(-1)!.reject(err);
  await flush();
}

describe("TelegramPollingSupervisor", () => {
  it("PS-01 reject 뒤 지수 대기로 다시 시작한다 — 상태·로그·대기", async () => {
    const r = rig();
    r.supervisor.run();
    await failLatest(r);
    r.fire();
    await failLatest(r);
    r.fire();
    expect(r.start).toHaveBeenCalledTimes(3);
    expect(r.waits).toEqual([5_000, 10_000]);
    expect(r.events("warn", "telegram.polling.restarting")).toHaveLength(2);
    expect(r.supervisor.health()).toEqual({ polling: "starting", restarts: 2, lastError: conflict().message });
    r.attempts.at(-1)!.onStart();
    expect(r.supervisor.health().polling).toBe("running");
  });

  it("PS-02 대기는 maxDelayMs 를 넘지 않는다", async () => {
    const r = rig({ maxRestarts: 10, baseDelayMs: 5_000, maxDelayMs: 30_000 });
    r.supervisor.run();
    for (let i = 0; i < 6; i += 1) {
      await failLatest(r);
      r.fire();
    }
    expect(r.waits).toEqual([5_000, 10_000, 20_000, 30_000, 30_000, 30_000]);
    expect(r.waits.every((ms) => ms <= 30_000)).toBe(true);
  });

  it("PS-03 상한을 다 쓰면 failed 한 번으로 끝나고 더 예약하지 않는다", async () => {
    const r = rig();
    r.supervisor.run();
    for (let i = 0; i < 5; i += 1) {
      await failLatest(r);
      r.fire();
    }
    await failLatest(r, new Error("last one"));
    expect(r.start).toHaveBeenCalledTimes(6);
    expect(r.events("warn", "telegram.polling.restarting")).toHaveLength(5);
    expect(r.events("error", "telegram.polling.failed")).toHaveLength(1);
    expect(r.supervisor.health()).toEqual({ polling: "failed", restarts: 5, lastError: "last one" });
    expect(r.pending).toHaveLength(0);
  });

  it("PS-04 대기 중 stop 하면 깨어나도 다시 시작하지 않는다", async () => {
    const r = rig();
    r.supervisor.run();
    await failLatest(r);
    r.supervisor.stop();
    r.fire();
    await flush();
    expect(r.start).toHaveBeenCalledTimes(1);
    expect(r.supervisor.health().polling).toBe("stopped");
    expect(r.events("error", "telegram.polling.failed")).toHaveLength(0);
  });

  it("PS-05 정상 resolve 는 재시작이 아니다", async () => {
    const r = rig();
    r.supervisor.run();
    r.attempts[0]!.resolve();
    await flush();
    expect(r.start).toHaveBeenCalledTimes(1);
    expect(r.events("warn", "telegram.polling.restarting")).toHaveLength(0);
    expect(r.events("error", "telegram.polling.failed")).toHaveLength(0);
    expect(r.supervisor.health().polling).toBe("stopped");
  });

  it("PS-05b stop 을 부른 뒤 진행 중이던 시도가 reject 돼도 다시 시작하지 않는다", async () => {
    const r = rig();
    r.supervisor.run();
    r.supervisor.stop();
    await failLatest(r);
    expect(r.start).toHaveBeenCalledTimes(1);
    expect(r.pending).toHaveLength(0);
    expect(r.events("error", "telegram.polling.failed")).toHaveLength(0);
    expect(r.supervisor.health().polling).toBe("stopped");
  });

  it("PS-06 연결에 성공한 뒤 실패해도 횟수는 누적된다 — 기본 간격으로 돌아가지 않는다", async () => {
    const r = rig();
    r.supervisor.run();
    for (let i = 0; i < 5; i += 1) {
      r.attempts.at(-1)!.onStart();
      expect(r.supervisor.health().polling).toBe("running");
      await failLatest(r);
      r.fire();
    }
    r.attempts.at(-1)!.onStart();
    await failLatest(r);
    expect(r.waits).toEqual([5_000, 10_000, 20_000, 40_000, 80_000]);
    expect(r.events("error", "telegram.polling.failed")).toHaveLength(1);
  });

  it("PS-07 정책이 없으면 첫 실패가 마지막이다 — 지금 동작", async () => {
    for (const policy of [null, { ...POLICY, maxRestarts: 0 }]) {
      const r = rig(policy);
      r.supervisor.run();
      await failLatest(r);
      expect(r.start).toHaveBeenCalledTimes(1);
      expect(r.events("warn", "telegram.polling.restarting")).toHaveLength(0);
      expect(r.events("error", "telegram.polling.failed")).toHaveLength(1);
      expect(r.waits).toHaveLength(0);
    }
  });

  it("PS-08 대기 타이머는 대기마다 unref 된다", async () => {
    const r = rig();
    r.supervisor.run();
    await failLatest(r);
    r.fire();
    await failLatest(r);
    expect(r.unref).toHaveBeenCalledTimes(2);
  });

  it("PS-09 아무것도 하지 않은 상태도 조회된다", () => {
    const r = rig();
    const health = r.supervisor.health();
    expect(health.restarts).toBe(0);
    expect(POLLING_STATES).toContain(health.polling);
  });
});

/**
 * 받아오기 감시(T-1395) — grammY 가 스스로 재시도하는 `getUpdates` 실패·매달림은 `bot.start()` 를 reject 하지 않아
 * 감독자에 닿지 않았다. transformer 가 `getUpdates` 에만 상한을 걸고 결과를 감독자에 알린다.
 */
function watchRig(opts: { slowBatchMs?: number } = {}) {
  let clock = 1_000_000;
  const logger = new InMemoryStructuredLogger();
  const attempts: Attempt[] = [];
  const start = vi.fn(
    (onStart: () => void) =>
      new Promise<void>((resolve, reject) => {
        attempts.push({ resolve, reject, onStart });
      }),
  );
  const pending: Array<() => void> = [];
  const supervisor = new TelegramPollingSupervisor({
    start,
    policy: POLICY,
    timers: {
      set: (fn) => {
        pending.push(fn);
        return {};
      },
    },
    logger,
    now: () => clock,
    ...(opts.slowBatchMs !== undefined ? { slowBatchMs: opts.slowBatchMs } : {}),
  });
  const bounds: number[] = [];
  const timeouts: AbortController[] = [];
  const abortAfter: AbortAfter = (ms) => {
    bounds.push(ms);
    const c = new AbortController();
    timeouts.push(c);
    return c.signal;
  };
  const events = (level: string, event: string) =>
    logger.snapshot().filter((r) => r.level === level && r.event === event);
  /** 감독자를 돌려 연결까지 마친다(`running`). */
  const connect = () => {
    supervisor.run();
    attempts.at(-1)!.onStart();
  };
  const advance = (ms: number) => {
    clock += ms;
  };
  return { supervisor, attempts, pending, bounds, timeouts, abortAfter, events, connect, advance };
}

type PrevFn = (method: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>;
const okResponse = { ok: true as const, result: [] };
/** 호출을 기록하고 정해 둔 결과를 내는 `prev`. */
function prevReturning(result: unknown) {
  return vi.fn<PrevFn>(async () => (typeof result === "function" ? (result as () => Promise<unknown>)() : result));
}
function call(t: Transformer, prev: ReturnType<typeof prevReturning>, method: string, payload: unknown, signal?: AbortSignal) {
  const fn = t as unknown as (p: PrevFn, m: string, pl: unknown, s?: AbortSignal) => Promise<unknown>;
  return fn(prev, method, payload, signal);
}
const signalOf = (prev: ReturnType<typeof prevReturning>) => prev.mock.calls.at(-1)![2];

describe("getUpdatesWatch — 받아오기 상한과 관측 (T-1395)", () => {
  it("PFW-01 getUpdates 의 상한 = long poll timeout×1000 + margin", async () => {
    const r = watchRig();
    const t = getUpdatesWatch({ observer: r.supervisor, marginMs: 15_000, abortAfter: r.abortAfter });
    await call(t, prevReturning(okResponse), "getUpdates", { offset: 1, timeout: 30 });
    expect(r.bounds).toEqual([45_000]);
  });

  it("PFW-02 timeout 이 없는 getUpdates(bot.stop 의 확인 호출)는 margin 만", async () => {
    const r = watchRig();
    const t = getUpdatesWatch({ observer: r.supervisor, marginMs: 15_000, abortAfter: r.abortAfter });
    await call(t, prevReturning(okResponse), "getUpdates", {});
    expect(r.bounds).toEqual([15_000]);
  });

  it("PFW-03 다른 메서드는 상한·관측 없이 그대로 지난다 — 결과·오류·신호 모두", async () => {
    const r = watchRig();
    const observer = { fetchStarted: vi.fn(), fetchSucceeded: vi.fn(), fetchFailed: vi.fn() };
    const t = getUpdatesWatch({ observer, marginMs: 15_000, abortAfter: r.abortAfter });
    const result = { ok: true, result: { message_id: 1 } };
    const callerSignal = new AbortController().signal;
    for (const method of ["sendMessage", "editMessageText", "sendDocument"]) {
      const prev = prevReturning(result);
      await expect(call(t, prev, method, { chat_id: 1 }, callerSignal)).resolves.toBe(result);
      expect(signalOf(prev)).toBe(callerSignal);
    }
    const boom = new Error("send failed");
    await expect(call(t, prevReturning(() => Promise.reject(boom)), "sendMessage", {})).rejects.toBe(boom);
    expect(r.bounds).toHaveLength(0);
    expect(observer.fetchStarted).not.toHaveBeenCalled();
    expect(observer.fetchSucceeded).not.toHaveBeenCalled();
    expect(observer.fetchFailed).not.toHaveBeenCalled();
  });

  it("PFW-04 getUpdates 의 응답(성공·ok:false)과 오류는 바뀌지 않고 돌아간다", async () => {
    const r = watchRig();
    r.connect();
    const t = getUpdatesWatch({ observer: r.supervisor, marginMs: 15_000, abortAfter: r.abortAfter });
    await expect(call(t, prevReturning(okResponse), "getUpdates", { timeout: 30 })).resolves.toBe(okResponse);
    const bad = { ok: false as const, error_code: 502, description: "Bad Gateway" };
    await expect(call(t, prevReturning(bad), "getUpdates", { timeout: 30 })).resolves.toBe(bad);
    const err = new Error("network down");
    await expect(call(t, prevReturning(() => Promise.reject(err)), "getUpdates", { timeout: 30 })).rejects.toBe(err);
  });

  it("PFW-05 넘긴 신호는 호출자 신호나 상한 신호 어느 쪽이 abort 돼도 abort 된다", async () => {
    const r = watchRig();
    const t = getUpdatesWatch({ observer: r.supervisor, marginMs: 15_000, abortAfter: r.abortAfter });
    let release = () => {};
    const hang = () =>
      new Promise<unknown>((res) => {
        release = () => res(okResponse);
      });

    // The bound fires first.
    const p1 = prevReturning(hang);
    const done1 = call(t, p1, "getUpdates", { timeout: 30 }, new AbortController().signal);
    const s1 = signalOf(p1)!;
    expect(s1.aborted).toBe(false);
    r.timeouts.at(-1)!.abort();
    expect(s1.aborted).toBe(true);
    release();
    await done1;

    // The caller's signal fires first.
    const p2 = prevReturning(hang);
    const caller2 = new AbortController();
    const done2 = call(t, p2, "getUpdates", { timeout: 30 }, caller2.signal);
    expect(signalOf(p2)!.aborted).toBe(false);
    caller2.abort();
    expect(signalOf(p2)!.aborted).toBe(true);
    release();
    await done2;

    // Already aborted: aborted at once.
    const caller3 = new AbortController();
    caller3.abort();
    const p3 = prevReturning(okResponse);
    await call(t, p3, "getUpdates", { timeout: 30 }, caller3.signal);
    expect(signalOf(p3)!.aborted).toBe(true);
  });

  it("PFW-06 margin 이 없으면(pollingWatch 없음) 상한을 걸지 않지만 실패는 관측한다", async () => {
    const r = watchRig();
    r.connect();
    const t = getUpdatesWatch({ observer: r.supervisor, marginMs: undefined, abortAfter: r.abortAfter });
    const callerSignal = new AbortController().signal;
    const prev = prevReturning(() => Promise.reject(new Error("ETIMEDOUT")));
    await expect(call(t, prev, "getUpdates", { timeout: 30 }, callerSignal)).rejects.toThrow("ETIMEDOUT");
    expect(r.bounds).toHaveLength(0);
    expect(signalOf(prev)).toBe(callerSignal);
    expect(r.events("info", "telegram.polling.fetch_failed")).toHaveLength(1);
    expect(r.events("warn", "telegram.polling.fetch_failed")).toHaveLength(0);
  });
});

describe("TelegramPollingSupervisor — 받아오기 관측 (T-1395)", () => {
  it("PFW-10 연속 실패는 첫 번째 info 한 줄, 두 번째에서 warn 한 줄, 그 뒤는 없다 — 필드는 오류 메시지", () => {
    const r = watchRig();
    r.connect();
    for (let i = 0; i < 5; i += 1) r.supervisor.fetchFailed(new Error(`down ${i}`));
    const first = r.events("info", "telegram.polling.fetch_failed");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ errorMessage: "down 0" });
    const failed = r.events("warn", "telegram.polling.fetch_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ errorMessage: "down 1" });
  });

  it("PFW-11 실패 중에는 health 가 restarting · lastError 는 마지막 받아오기 오류 · restarts 는 그대로", () => {
    const r = watchRig();
    r.connect();
    r.supervisor.fetchFailed(new Error("first"));
    r.supervisor.fetchFailed(new Error("Request to 'getUpdates' timed out"));
    expect(r.supervisor.health()).toEqual({
      polling: "restarting",
      restarts: 0,
      lastError: "Request to 'getUpdates' timed out",
    });
    expect(POLLING_STATES).toContain(r.supervisor.health().polling);
  });

  it("PFW-12 성공 한 번이면 running 으로 돌아가고 info fetch_recovered{failures, downMs} — 새 연속 실패는 다시 info 한 줄", () => {
    const r = watchRig();
    r.connect();
    r.supervisor.fetchFailed(new Error("a"));
    r.advance(3_000);
    r.supervisor.fetchFailed(new Error("b"));
    r.advance(4_000);
    r.supervisor.fetchSucceeded();
    expect(r.supervisor.health()).toEqual({ polling: "running", restarts: 0 });
    const recovered = r.events("info", "telegram.polling.fetch_recovered");
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({ failures: 2, downMs: 7_000 });
    r.supervisor.fetchFailed(new Error("c"));
    expect(r.events("info", "telegram.polling.fetch_failed")).toHaveLength(2);
    expect(r.events("warn", "telegram.polling.fetch_failed")).toHaveLength(1);
  });

  it("PFW-13 실패 없이 성공만 이어지면 fetch_recovered 를 남기지 않는다", () => {
    const r = watchRig();
    r.connect();
    r.supervisor.fetchSucceeded();
    r.supervisor.fetchSucceeded();
    expect(r.events("info", "telegram.polling.fetch_recovered")).toHaveLength(0);
  });

  it("PFW-14 상한 신호가 끊은 getUpdates 가 실패로 알려진다 — 매달린 연결이 드러난다", async () => {
    const r = watchRig();
    r.connect();
    const t = getUpdatesWatch({ observer: r.supervisor, marginMs: 15_000, abortAfter: r.abortAfter });
    const prev = vi.fn<PrevFn>(
      (_m, _p, signal) =>
        new Promise((_res, rej) => {
          signal!.addEventListener("abort", () => rej(new Error("The operation was aborted")));
        }),
    );
    const pending = call(t, prev, "getUpdates", { timeout: 30 });
    r.timeouts.at(-1)!.abort();
    await expect(pending).rejects.toThrow("aborted");
    expect(r.events("info", "telegram.polling.fetch_failed")).toHaveLength(1);
    expect(r.events("warn", "telegram.polling.fetch_failed")).toHaveLength(0);
    expect(r.supervisor.health().polling).toBe("restarting");
  });

  it("PFW-15 ok:false 응답도 실패로 센다", async () => {
    const r = watchRig();
    r.connect();
    const t = getUpdatesWatch({ observer: r.supervisor, marginMs: 15_000, abortAfter: r.abortAfter });
    await call(t, prevReturning({ ok: false, error_code: 502, description: "Bad Gateway" }), "getUpdates", { timeout: 30 });
    expect(r.events("info", "telegram.polling.fetch_failed")).toHaveLength(1);
    expect(r.events("warn", "telegram.polling.fetch_failed")).toHaveLength(0);
    expect(r.supervisor.health().polling).toBe("restarting");
  });

  it("PFW-16 stop 뒤의 관측은 무시한다 — bot.stop 이 끊은 요청은 실패가 아니다", () => {
    const r = watchRig();
    r.connect();
    r.supervisor.stop();
    r.supervisor.fetchStarted();
    r.supervisor.fetchFailed(new Error("The operation was aborted"));
    expect(r.events("warn", "telegram.polling.fetch_failed")).toHaveLength(0);
    expect(r.supervisor.health()).toEqual({ polling: "stopped", restarts: 0 });
  });

  it("PFW-17 감독자가 restarting 인 동안은 감독자의 상태·오류가 보인다", async () => {
    const r = watchRig();
    r.connect();
    r.attempts.at(-1)!.reject(conflict());
    await flush();
    r.supervisor.fetchFailed(new Error("aborted"));
    expect(r.supervisor.health()).toEqual({ polling: "restarting", restarts: 1, lastError: conflict().message });
    expect(r.events("info", "telegram.polling.fetch_failed")).toHaveLength(1);
    expect(r.events("warn", "telegram.polling.fetch_failed")).toHaveLength(0);
  });

  it("PFW-18 failed 는 받아오기 관측으로 바뀌지 않는다", async () => {
    const r = watchRig();
    r.connect();
    for (let i = 0; i < POLICY.maxRestarts; i += 1) {
      r.attempts.at(-1)!.reject(conflict());
      await flush();
      r.pending.shift()!();
    }
    r.attempts.at(-1)!.reject(conflict());
    await flush();
    expect(r.supervisor.health().polling).toBe("failed");
    r.supervisor.fetchFailed(new Error("x"));
    expect(r.supervisor.health().polling).toBe("failed");
    r.supervisor.fetchSucceeded();
    expect(r.supervisor.health().polling).toBe("failed");
  });

  it("PFW-19 재연결(onStart)하면 앞 연결의 연속 실패는 지워진다", async () => {
    const r = watchRig();
    r.connect();
    r.supervisor.fetchFailed(new Error("old"));
    r.attempts.at(-1)!.reject(conflict());
    await flush();
    r.pending.shift()!();
    r.attempts.at(-1)!.onStart();
    expect(r.supervisor.health()).toEqual({ polling: "running", restarts: 1, lastError: conflict().message });
  });

  it("PFW-20 한 배치 처리가 slowBatchMs 이상이면 다음 받아오기 때 warn slow_batch{handledMs}", () => {
    const r = watchRig({ slowBatchMs: 60_000 });
    r.connect();
    r.supervisor.fetchSucceeded();
    r.advance(59_999);
    r.supervisor.fetchStarted();
    expect(r.events("warn", "telegram.polling.slow_batch")).toHaveLength(0);
    r.supervisor.fetchSucceeded();
    r.advance(61_000);
    r.supervisor.fetchStarted();
    const slow = r.events("warn", "telegram.polling.slow_batch");
    expect(slow).toHaveLength(1);
    expect(slow[0]).toMatchObject({ handledMs: 61_000 });
    expect(r.supervisor.health().polling).toBe("running");
  });

  it("PFW-21 첫 받아오기·실패 뒤의 받아오기·slowBatchMs 없음은 slow_batch 가 아니다", () => {
    const r = watchRig({ slowBatchMs: 60_000 });
    r.connect();
    r.advance(120_000);
    r.supervisor.fetchStarted();
    r.supervisor.fetchFailed(new Error("x"));
    r.advance(120_000);
    r.supervisor.fetchStarted();
    expect(r.events("warn", "telegram.polling.slow_batch")).toHaveLength(0);

    const n = watchRig();
    n.connect();
    n.supervisor.fetchSucceeded();
    n.advance(600_000);
    n.supervisor.fetchStarted();
    expect(n.events("warn", "telegram.polling.slow_batch")).toHaveLength(0);
  });
});

describe("fetch_failed 의 원인 칸 (T-2138)", () => {
  const EVENT = "telegram.polling.fetch_failed";
  const URL_WITH_TOKEN = `https://api.telegram.org/bot${FAKE_TOKEN}/getUpdates`;
  const httpError = (inner: object) => new HttpError("Network request for 'getUpdates' failed!", inner as Error);
  const aborted = () => httpError({ name: "AbortError", message: "The user aborted a request." });

  /** 넘긴 신호가 끊길 때까지 걸려 있다가 grammY 처럼 `HttpError(AbortError)` 로 실패하는 호출. */
  function hangingCall(marginMs: number | undefined, caller: AbortController) {
    const r = watchRig();
    r.connect();
    const t = getUpdatesWatch({ observer: r.supervisor, marginMs, abortAfter: r.abortAfter });
    const prev = vi.fn<PrevFn>(
      (_method, _payload, signal) => new Promise((_res, reject) => signal!.addEventListener("abort", () => reject(aborted()))),
    );
    return { r, done: call(t, prev, "getUpdates", { timeout: 30 }, caller.signal) };
  }

  it("우리 한도가 끊었으면 timedOut 이 true 이고 겉 문구도 남는다", async () => {
    const { r, done } = hangingCall(15_000, new AbortController());
    r.timeouts.at(-1)!.abort();
    await expect(done).rejects.toThrow();
    expect(r.events("info", EVENT)).toMatchObject([
      { errorMessage: "Network request for 'getUpdates' failed!", timedOut: true, causeName: "AbortError" },
    ]);
    expect(r.events("info", EVENT)[0]).not.toHaveProperty("causeCode");
  });

  it("호출자가 취소했으면 같은 AbortError 여도 timedOut 은 false 다", async () => {
    const caller = new AbortController();
    const { r, done } = hangingCall(15_000, caller);
    caller.abort();
    await expect(done).rejects.toThrow();
    expect(r.events("info", EVENT)).toMatchObject([{ timedOut: false, causeName: "AbortError" }]);
  });

  it("연결 실패는 이름과 코드가 남고 timedOut 은 false 다", async () => {
    const r = watchRig();
    r.connect();
    const t = getUpdatesWatch({ observer: r.supervisor, marginMs: 15_000, abortAfter: r.abortAfter });
    const prev = prevReturning(() => Promise.reject(httpError({ name: "FetchError", code: "ENOTFOUND" })));
    await expect(call(t, prev, "getUpdates", { timeout: 30 })).rejects.toThrow();
    expect(r.events("info", EVENT)).toMatchObject([{ timedOut: false, causeName: "FetchError", causeCode: "ENOTFOUND" }]);
  });

  it.each<[string, number | undefined, unknown]>([
    ["서버가 오류로 답함", 15_000, { ok: false, error_code: 502, description: "Bad Gateway" }],
    ["한도가 없음", undefined, () => Promise.reject(new Error("down"))],
  ])("%s — timedOut 은 false 로 적히고 원인 칸은 없다", async (_name, marginMs, result) => {
    const r = watchRig();
    r.connect();
    const t = getUpdatesWatch({ observer: r.supervisor, marginMs, abortAfter: r.abortAfter });
    await call(t, prevReturning(result), "getUpdates", { timeout: 30 }).catch(() => undefined);
    const [entry] = r.events("info", EVENT);
    expect(entry).toHaveProperty("timedOut", false);
    expect(entry).not.toHaveProperty("causeName");
    expect(entry).not.toHaveProperty("causeCode");
  });

  it("연속 실패의 등급·횟수와 health 는 그대로이고 두 줄 모두 원인 칸이 있다", () => {
    const r = watchRig();
    r.connect();
    for (let i = 0; i < 3; i += 1) r.supervisor.fetchFailed(httpError({ name: "FetchError", code: "ECONNRESET" }));
    const cause = { timedOut: false, causeName: "FetchError", causeCode: "ECONNRESET" };
    expect(r.events("info", EVENT)).toMatchObject([cause]);
    expect(r.events("warn", EVENT)).toMatchObject([cause]);
    expect(r.supervisor.health()).toEqual({
      polling: "restarting",
      restarts: 0,
      lastError: "Network request for 'getUpdates' failed!",
    });
  });

  it("안쪽 오류의 문구·스택·cause 에 토큰이 있어도 로그와 health 에는 없다", () => {
    const r = watchRig();
    r.connect();
    const inner = Object.assign(new Error(`request to ${URL_WITH_TOKEN} failed`, { cause: new Error(URL_WITH_TOKEN) }), {
      name: "FetchError",
      code: "ECONNRESET",
    });
    for (let i = 0; i < 2; i += 1) r.supervisor.fetchFailed(httpError(inner));
    const entries = [...r.events("info", EVENT), ...r.events("warn", EVENT)];
    expect(entries).toHaveLength(2);
    const written = inspect([entries, r.supervisor.health()], { depth: Infinity });
    expect(written).not.toContain(FAKE_TOKEN);
    expect(written).not.toContain("api.telegram.org");
  });
});
