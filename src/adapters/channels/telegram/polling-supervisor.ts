/**
 * adapters/channels/telegram/polling-supervisor.ts
 *
 * Restarts the bot's long polling when it ends in failure, and keeps the state the `health` RPC reports.
 *
 * grammY retries network errors, 5xx and 429 inside its own loop; `bot.start()` rejects only on what it will
 * not retry — 401 (token revoked), 409 (another instance polls the same token) and a failed setup (`getMe`).
 * Before this, such a rejection ended in one log line and the Gateway stayed up with Telegram silently dead.
 *
 * Why the counter never resets: a 409 comes from `getUpdates`, after the connection succeeded (`onStart`), so
 * resetting on a successful start would knock against the other instance at the base delay forever. The cap
 * covers the Gateway's lifetime; a 401 is not fixable by retrying either, and the cap stops it.
 *
 * A normal end (`bot.start()` resolving after `stop`) or a failure after `stop()` is never restarted. The wait
 * timer is unref'd so a pending restart does not keep the process alive at shutdown. The delay and the clock
 * are injected: the policy values by the gateway assembly (`entrypoints/gateway/assembly/telegram.ts`).
 *
 * The fetch watch (T-1395): what grammY retries by itself never rejects `bot.start()`, so it never reached this
 * supervisor — a `getUpdates` that failed over and over, or one that hung on a dead connection until grammY's
 * 500 s client timeout, left the state `running` and the log empty while no update came in.
 * `getUpdatesWatch` wraps only `getUpdates`: it bounds each call to its long-poll wait plus a margin, so a hung
 * call fails and grammY retries it, and it reports every call's outcome here. A failure streak logs its first failure
 * at info (a call cut by the Mac waking up fails once and the retry succeeds), warns once if the second consecutive
 * call fails too, and logs once when a call succeeds again, and while it lasts `health()` reports `restarting` — the state the
 * CLI already warns about ("reconnecting"), which is what grammY is doing. A long gap between a `getUpdates`
 * returning and the next one starting is the update handling taking that long; it is logged at the next call so
 * a later stall can be told apart (fetch side vs. handler side). After `stop()` nothing is reported: `bot.stop()`
 * cancels the call in flight on purpose. A logged failure says why as far as it can without the bot token: the inner
 * error's name and code (`http-error-cause.ts`) and whether it was this watch's bound that cut the call (`timedOut`) —
 * the name alone does not tell, since any cancelled request is an `AbortError` (T-2138).
 *
 * Telling the owner (T-1550): receiving coming back and receiving stopping for good are passed out once each, so
 * the adapter can act on them — `onReceiveRecovered` when a fetch failure streak ends and when the first
 * `getUpdates` after a restart succeeds, `onReceiveFailed` when the failure is final. Not at `onStart`: grammY calls
 * it before the first `getUpdates`, which is where a 409 comes from, so a restart that knocks into the other
 * instance again would read as a recovery every time. The first connection is no recovery either: nothing was
 * missed while there was none. Neither is called after `stop()`. A callback that throws is logged; the polling goes on.
 */
import type { Transformer } from "grammy";
import type { ChannelHealth } from "../../../contracts/channels/adapter.js";
import { errorMessage } from "../../../contracts/errors.js";
import { httpErrorCause } from "./http-error-cause.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

/** Restart policy: at most `maxRestarts` restarts, waiting `baseDelayMs × 2^(n-1)` capped at `maxDelayMs`. */
export type PollingRestartPolicy = {
  readonly maxRestarts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
};

/** The wait before a restart. The handle's `unref`, when present, is called once per wait. */
export type PollingTimers = {
  set(fn: () => void, ms: number): { unref?(): unknown };
};

/** Real timers: the global `setTimeout`, looked up at call time. */
export const SYSTEM_POLLING_TIMERS: PollingTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
};

/**
 * The fetch watch's values: the slack added to a `getUpdates` call's own long-poll wait before it is cut, and
 * how long the handling of one batch may take before it is logged.
 */
export type PollingWatchPolicy = {
  readonly marginMs: number;
  readonly slowBatchMs: number;
};

/** A signal that aborts after `ms`. Real: `AbortSignal.timeout`. */
export type AbortAfter = (ms: number) => AbortSignal;

export const SYSTEM_ABORT_AFTER: AbortAfter = (ms) => AbortSignal.timeout(ms);

/** What the fetch watch reports about each `getUpdates` call. */
export type FetchObserver = {
  fetchStarted(): void;
  fetchSucceeded(): void;
  /** `timedOut`: the watch's own bound had passed, so it was the watch that cut the call. */
  fetchFailed(err: unknown, timedOut: boolean): void;
};

export type PollingSupervisorDeps = {
  /** Starts polling once; resolves when polling ends normally. `onStart` fires once connected. */
  readonly start: (onStart: () => void) => Promise<void>;
  /** Absent = no restart: the first failure is final (the behavior before restarts existed). */
  readonly policy: PollingRestartPolicy | undefined;
  readonly timers: PollingTimers;
  readonly logger: StructuredLogger | undefined;
  /** The clock of the fetch watch. When omitted, the system clock. */
  readonly now?: () => number;
  /** A batch whose handling took at least this long is logged. When omitted, never. */
  readonly slowBatchMs?: number;
  /** Receiving is back after a fetch failure streak or a restart (see the header). Called synchronously. */
  readonly onReceiveRecovered?: () => void;
  /**
   * Called after every successful `getUpdates`: the Bot API answered, so the machine reaches the outside right now
   * (T-1974). Unlike `onReceiveRecovered` it does not wait for a failure streak to have been noticed.
   */
  readonly onFetchSucceeded?: () => void;
  /** Receiving stopped for good: the restart cap was reached or there is no restart policy. */
  readonly onReceiveFailed?: (error: string) => void;
};

export class TelegramPollingSupervisor implements FetchObserver {
  private polling: ChannelHealth["polling"] = "stopped";
  private restarts = 0;
  private lastError: string | undefined;
  private stopping = false;
  /** Consecutive failed `getUpdates` calls; 0 once one succeeds. */
  private fetchFailures = 0;
  private fetchError: string | undefined;
  private fetchFailingSince = 0;
  /** A restart happened and no `getUpdates` has succeeded since: the next success is a recovery. */
  private recoveryPending = false;
  /** When the last `getUpdates` succeeded, i.e. when the handling of its batch began. */
  private lastFetchOkAt: number | undefined;

  constructor(private readonly deps: PollingSupervisorDeps) {}

  /** Starts polling; failures are handled here and never reach the caller. */
  run(): void {
    this.stopping = false;
    this.attempt();
  }

  /** No restart after this, including for a failure of the polling now ending. */
  stop(): void {
    this.stopping = true;
    this.polling = "stopped";
  }

  health(): ChannelHealth {
    // A fetch failure streak shows only over `running`: a restart or a final failure of the supervisor says more.
    const fetchFailing = this.polling === "running" && this.fetchFailures > 0;
    const lastError = fetchFailing ? this.fetchError : this.lastError;
    return {
      polling: fetchFailing ? "restarting" : this.polling,
      restarts: this.restarts,
      ...(lastError !== undefined ? { lastError } : {}),
    };
  }

  fetchStarted(): void {
    if (this.stopping) return;
    const slowMs = this.deps.slowBatchMs;
    if (slowMs === undefined || this.lastFetchOkAt === undefined) return;
    const handledMs = this.now() - this.lastFetchOkAt;
    if (handledMs >= slowMs) this.deps.logger?.warn("telegram.polling.slow_batch", { handledMs });
  }

  fetchSucceeded(): void {
    if (this.stopping) return;
    const at = this.now();
    if (this.fetchFailures > 0) {
      this.deps.logger?.info("telegram.polling.fetch_recovered", {
        failures: this.fetchFailures,
        downMs: at - this.fetchFailingSince,
      });
    }
    const recovered = this.fetchFailures > 0 || this.recoveryPending;
    this.recoveryPending = false;
    this.fetchFailures = 0;
    this.fetchError = undefined;
    this.lastFetchOkAt = at;
    this.tell("fetched", () => this.deps.onFetchSucceeded?.());
    if (recovered) this.tell("recovered", () => this.deps.onReceiveRecovered?.());
  }

  fetchFailed(err: unknown, timedOut = false): void {
    if (this.stopping) return;
    const message = errorMessage(err);
    const fields = { errorMessage: message, timedOut, ...httpErrorCause(err) };
    if (this.fetchFailures === 0) {
      this.fetchFailingSince = this.now();
      this.deps.logger?.info("telegram.polling.fetch_failed", fields);
    } else if (this.fetchFailures === 1) {
      // A one-off failure is routine (a call cut at wake-up); a second in a row is what is worth a warning.
      this.deps.logger?.warn("telegram.polling.fetch_failed", fields);
    }
    this.fetchFailures += 1;
    this.fetchError = message;
    // No batch is being handled after a failed call, so the next start is not a slow batch.
    this.lastFetchOkAt = undefined;
  }

  /** Runs one injected callback; its throw is logged so the polling state above it stays as it is. */
  private tell(what: "fetched" | "recovered" | "failed", fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.deps.logger?.warn("telegram.polling.callback_failed", { what, error: errorMessage(err) });
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private attempt(): void {
    this.polling = "starting";
    this.deps
      .start(() => {
        if (this.stopping) return;
        this.polling = "running";
        // A new connection starts a new streak; failures before a restart are the supervisor's to report.
        this.fetchFailures = 0;
        this.fetchError = undefined;
        this.lastFetchOkAt = undefined;
      })
      .then(
        () => {
          this.polling = "stopped";
        },
        (err: unknown) => this.onFailure(err),
      );
  }

  private onFailure(err: unknown): void {
    if (this.stopping) {
      this.polling = "stopped";
      return;
    }
    const message = errorMessage(err);
    this.lastError = message;
    const policy = this.deps.policy;
    if (!policy || this.restarts >= policy.maxRestarts) {
      this.polling = "failed";
      this.deps.logger?.error("telegram.polling.failed", { error: message, restarts: this.restarts });
      this.tell("failed", () => this.deps.onReceiveFailed?.(message));
      return;
    }
    this.restarts += 1;
    this.recoveryPending = true;
    const delayMs = Math.min(policy.baseDelayMs * 2 ** (this.restarts - 1), policy.maxDelayMs);
    this.polling = "restarting";
    this.deps.logger?.warn("telegram.polling.restarting", { attempt: this.restarts, delayMs, errorMessage: message });
    const timer = this.deps.timers.set(() => {
      if (!this.stopping) this.attempt();
    }, delayMs);
    timer.unref?.();
  }
}

/**
 * The grammY API transformer of the fetch watch (see the file header). Calls other than `getUpdates` pass
 * through untouched. A `getUpdates` call gets a signal that also aborts after its `timeout` (seconds, the
 * long-poll wait; absent = 0) plus `marginMs`, and its outcome — a throw or an `ok: false` response is a
 * failure — goes to `observer`. The response or the error itself is returned or rethrown as it was.
 */
export function getUpdatesWatch(deps: {
  readonly observer: FetchObserver;
  readonly marginMs: number | undefined;
  readonly abortAfter: AbortAfter;
}): Transformer {
  return async (prev, method, payload, signal) => {
    if (method !== "getUpdates") return prev(method, payload, signal);
    deps.observer.fetchStarted();
    const bound =
      deps.marginMs === undefined ? undefined : boundSignal(payload, signal, deps.marginMs, deps.abortAfter);
    try {
      // grammY types the signal with its `abort-controller` polyfill; its client only listens for "abort", which a
      // native signal does too. The cast is at the library boundary.
      const response = await prev(method, payload, bound ? (bound.signal as unknown as typeof signal) : signal);
      if (response.ok) deps.observer.fetchSucceeded();
      else deps.observer.fetchFailed(new Error(`getUpdates: ${response.error_code} ${response.description}`), false);
      return response;
    } catch (err) {
      deps.observer.fetchFailed(err, bound?.timedOut() ?? false);
      throw err;
    } finally {
      bound?.release();
    }
  };
}

/** The part of an abort signal that grammY's polyfill and a native one share. */
type AbortSource = {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void): void;
  removeEventListener(type: "abort", listener: () => void): void;
};

/**
 * A signal that aborts when the caller's does or when the bound passes. Combined by hand, not with
 * `AbortSignal.any`: the caller's signal is grammY's polyfill, which `any` rejects. `release` drops the listeners,
 * since the caller's signal lives as long as the polling. `timedOut` tells whether the bound has passed.
 */
function boundSignal(
  payload: unknown,
  signal: AbortSource | undefined,
  marginMs: number,
  abortAfter: AbortAfter,
): { signal: AbortSignal; timedOut: () => boolean; release: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const limit = abortAfter(longPollSeconds(payload) * 1000 + marginMs);
  const sources: AbortSource[] = [limit];
  if (signal) sources.push(signal);
  for (const source of sources) {
    if (source.aborted) abort();
    else source.addEventListener("abort", abort);
  }
  return {
    signal: controller.signal,
    timedOut: () => limit.aborted,
    release: () => {
      for (const source of sources) source.removeEventListener("abort", abort);
    },
  };
}

/** The `timeout` of a `getUpdates` payload, in seconds; 0 when absent or not a number. */
function longPollSeconds(payload: unknown): number {
  if (typeof payload !== "object" || payload === null) return 0;
  const timeout: unknown = Reflect.get(payload, "timeout");
  return typeof timeout === "number" && timeout > 0 ? timeout : 0;
}
