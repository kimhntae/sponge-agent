/**
 * TelegramPollingSupervisor — 수신 복구·수신 failed 를 밖으로 한 번씩 알린다 (T-1550).
 *
 * 복구는 fetch 실패 연속이 끝날 때와 재시작 뒤 첫 getUpdates 성공 — `onStart` 가 아니다(grammY 는 첫 getUpdates
 * 전에 부르고 409 는 그 뒤에 난다). failed 는 재시작 한도에서 한 번. stop 뒤에는 아무것도 부르지 않고, 콜백이
 * 던져도 폴링 상태는 그대로다.
 */
import { describe, expect, it, vi } from "vitest";
import {
  TelegramPollingSupervisor,
  type PollingRestartPolicy,
  type PollingTimers,
} from "../../../../src/adapters/channels/telegram/polling-supervisor.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const POLICY: PollingRestartPolicy = { maxRestarts: 5, baseDelayMs: 5_000, maxDelayMs: 300_000 };
type Attempt = { resolve: () => void; reject: (err: unknown) => void; onStart: () => void };
const conflict = () => new Error("Call to 'getUpdates' failed! (409: Conflict: terminated by other getUpdates request)");
const flush = () => new Promise((r) => setTimeout(r, 0));

function rig(opts: { recovered?: () => void; failed?: (error: string) => void; fetched?: () => void } = {}) {
  const attempts: Attempt[] = [];
  const start = vi.fn(
    (onStart: () => void) =>
      new Promise<void>((resolve, reject) => {
        attempts.push({ resolve, reject, onStart });
      }),
  );
  const pending: Array<() => void> = [];
  const timers: PollingTimers = {
    set: (fn) => {
      pending.push(fn);
      return {};
    },
  };
  const logger = new InMemoryStructuredLogger();
  const onReceiveRecovered = vi.fn(opts.recovered ?? (() => {}));
  const onReceiveFailed = vi.fn(opts.failed ?? ((_error: string) => {}));
  const onFetchSucceeded = vi.fn(opts.fetched ?? (() => {}));
  const supervisor = new TelegramPollingSupervisor({ start, policy: POLICY, timers, logger, onReceiveRecovered, onReceiveFailed, onFetchSucceeded });
  /** 재시작을 부르는 실패: 지금 시도를 reject 하고, 대기가 걸렸으면 깨워 다음 시도를 연다. */
  const failAndRestart = async (err: unknown = conflict()) => {
    attempts.at(-1)!.reject(err);
    await flush();
    pending.shift()?.();
  };
  const events = (level: string, event: string) => logger.snapshot().filter((r) => r.level === level && r.event === event);
  return { supervisor, attempts, onReceiveRecovered, onReceiveFailed, onFetchSucceeded, failAndRestart, events };
}

describe("TelegramPollingSupervisor — 수신 콜백 (T-1550)", () => {
  it("RRV-01 fetch 실패 연속 뒤 성공: 복구 1회, fetch_recovered info 도 그대로", () => {
    const r = rig();
    r.supervisor.run();
    r.attempts[0]!.onStart();
    r.supervisor.fetchFailed(new Error("ETIMEDOUT"));
    r.supervisor.fetchFailed(new Error("ETIMEDOUT"));
    expect(r.onReceiveRecovered).not.toHaveBeenCalled();
    r.supervisor.fetchSucceeded();
    expect(r.onReceiveRecovered).toHaveBeenCalledTimes(1);
    expect(r.events("info", "telegram.polling.fetch_recovered")).toHaveLength(1);
  });

  it("RRV-02 연속이 끝난 뒤 이어지는 성공에서는 다시 부르지 않는다", () => {
    const r = rig();
    r.supervisor.run();
    r.attempts[0]!.onStart();
    r.supervisor.fetchFailed(new Error("x"));
    r.supervisor.fetchFailed(new Error("x"));
    r.supervisor.fetchFailed(new Error("x"));
    r.supervisor.fetchSucceeded();
    r.supervisor.fetchSucceeded();
    expect(r.onReceiveRecovered).toHaveBeenCalledTimes(1);
  });

  it("RRV-03 재시작 없는 첫 연결과 그 뒤 성공은 복구가 아니다", () => {
    const r = rig();
    r.supervisor.run();
    r.attempts[0]!.onStart();
    r.supervisor.fetchSucceeded();
    r.supervisor.fetchSucceeded();
    r.supervisor.fetchSucceeded();
    expect(r.onReceiveRecovered).not.toHaveBeenCalled();
  });

  it("RRV-04 재시작 뒤 onStart 에서는 아니고, 첫 getUpdates 성공에서 1회", async () => {
    const r = rig();
    r.supervisor.run();
    await r.failAndRestart();
    r.attempts.at(-1)!.onStart();
    expect(r.onReceiveRecovered).not.toHaveBeenCalled();
    r.supervisor.fetchSucceeded();
    expect(r.onReceiveRecovered).toHaveBeenCalledTimes(1);
    r.supervisor.fetchSucceeded();
    expect(r.onReceiveRecovered).toHaveBeenCalledTimes(1);
    expect(r.supervisor.health().polling).toBe("running");
  });

  it("RRV-16 재시작마다 409 가 이어져 한도에 닿으면 복구 0회, failed 1회", async () => {
    const r = rig();
    r.supervisor.run();
    for (let i = 0; i < 6; i++) {
      r.attempts.at(-1)!.onStart();
      await r.failAndRestart();
    }
    expect(r.supervisor.health().polling).toBe("failed");
    expect(r.onReceiveRecovered).not.toHaveBeenCalled();
    expect(r.onReceiveFailed).toHaveBeenCalledTimes(1);
  });

  it("RRV-17 재시작 뒤 첫 성공과 실패 연속의 끝이 같은 성공이어도 1회", async () => {
    const r = rig();
    r.supervisor.run();
    await r.failAndRestart();
    r.attempts.at(-1)!.onStart();
    r.supervisor.fetchFailed(new Error("ETIMEDOUT"));
    r.supervisor.fetchSucceeded();
    expect(r.onReceiveRecovered).toHaveBeenCalledTimes(1);
  });

  it("RFN-01 재시작 한도에서 failed: 마지막 오류로 1회, polling.failed error 로그 그대로, 그 뒤 추가 없음", async () => {
    const r = rig();
    r.supervisor.run();
    for (let i = 0; i < 5; i++) await r.failAndRestart();
    expect(r.onReceiveFailed).not.toHaveBeenCalled();
    r.attempts.at(-1)!.reject(new Error("401: Unauthorized"));
    await flush();
    expect(r.onReceiveFailed).toHaveBeenCalledTimes(1);
    expect(r.onReceiveFailed).toHaveBeenCalledWith("401: Unauthorized");
    expect(r.events("error", "telegram.polling.failed")).toHaveLength(1);
    r.supervisor.fetchFailed(new Error("x"));
    expect(r.onReceiveFailed).toHaveBeenCalledTimes(1);
  });

  it("RRV-05 stop 뒤에는 복구도 failed 도 부르지 않는다", async () => {
    const r = rig();
    r.supervisor.run();
    await r.failAndRestart();
    r.attempts.at(-1)!.onStart();
    r.supervisor.fetchFailed(new Error("x"));
    r.supervisor.stop();
    r.supervisor.fetchSucceeded();
    r.attempts.at(-1)!.reject(conflict());
    await flush();
    expect(r.onReceiveRecovered).not.toHaveBeenCalled();
    expect(r.onReceiveFailed).not.toHaveBeenCalled();
  });

  it("RRV-06 콜백이 던져도 상태 전이는 그대로이고 다음 복구에 다시 불린다 — 던진 것은 warn 로그", async () => {
    const r = rig({
      recovered: () => {
        throw new Error("boom");
      },
      failed: () => {
        throw new Error("boom");
      },
    });
    r.supervisor.run();
    r.attempts[0]!.onStart();
    r.supervisor.fetchFailed(new Error("x"));
    expect(() => r.supervisor.fetchSucceeded()).not.toThrow();
    expect(r.supervisor.health().polling).toBe("running");
    r.supervisor.fetchFailed(new Error("x"));
    r.supervisor.fetchSucceeded();
    expect(r.onReceiveRecovered).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 6; i++) await r.failAndRestart();
    expect(r.supervisor.health().polling).toBe("failed");
    expect(r.onReceiveFailed).toHaveBeenCalledTimes(1);
    expect(r.events("warn", "telegram.polling.callback_failed")).toHaveLength(3);
  });
});

describe("TelegramPollingSupervisor — 받기 성공 알림 (T-1974)", () => {
  it("T1 getUpdates 가 성공할 때마다 알리고, 실패는 알리지 않는다", () => {
    const r = rig();
    r.supervisor.run();
    r.attempts[0]!.onStart();
    r.supervisor.fetchFailed(new Error("ETIMEDOUT"));
    expect(r.onFetchSucceeded).not.toHaveBeenCalled();
    r.supervisor.fetchSucceeded();
    r.supervisor.fetchSucceeded();
    expect(r.onFetchSucceeded).toHaveBeenCalledTimes(2);
  });

  it("T2 콜백이 던져도 성공 처리와 폴링은 그대로다", async () => {
    const r = rig({ fetched: () => { throw new Error("boom"); } });
    r.supervisor.run();
    r.attempts[0]!.onStart();
    r.supervisor.fetchFailed(new Error("x"));
    expect(() => r.supervisor.fetchSucceeded()).not.toThrow();
    r.supervisor.fetchSucceeded();
    await flush();
    expect(r.onFetchSucceeded).toHaveBeenCalledTimes(2);
    expect(r.onReceiveRecovered).toHaveBeenCalledTimes(1);
    expect(r.attempts).toHaveLength(1);
  });
});
