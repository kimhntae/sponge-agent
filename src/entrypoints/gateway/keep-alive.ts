/**
 * entrypoints/gateway/keep-alive.ts
 *
 * Gateway keep-alive reason collector. It reads live state (channels, schedules, runs, system jobs)
 * and passes it to `keepAliveReasons`. The idle decision (`onIdle`) and the `status` RPC both use
 * **this one collector**: if the inputs were gathered separately in two places, the reasons shown
 * could diverge from the actual decision.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import type { TwoReceiverNotice } from "../../adapters/tools/cron/cron-tool-deps.js";
import { gatewayText } from "./gateway-text.js";
import type { KeepAliveReason } from "../../contracts/gateway/payloads.js";
import { keepAliveReasons } from "../../core/gateway/idle-policy.js";
import { GATEWAY_FIRST_CLIENT_RECHECK_MS } from "../../core/gateway/first-client-limit.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { IdleTrigger } from "../../adapters/gateway/in-memory-ws-gateway.js";

export interface KeepAliveSources {
  /**
   * Whether an OS service started this process, read from the marker env var the service definition sets.
   * Constant for the process lifetime.
   */
  readonly serviceManaged: boolean;
  /** Whether at least one remote channel is currently running. */
  readonly channelsActive: () => boolean;
  /** The number of user and config schedules (message jobs). 0 when the scheduler is off. */
  readonly userCronJobs: () => number;
  /** The number of unfinished runs. */
  readonly activeRuns: () => number;
  /** The number of system job runs currently in progress. */
  readonly systemJobsInFlight: () => number;
}

export function createKeepAliveCollector(sources: KeepAliveSources): () => KeepAliveReason[] {
  return () =>
    keepAliveReasons({
      serviceManaged: sources.serviceManaged,
      channelsActive: sources.channelsActive(),
      userCronJobs: sources.userCronJobs(),
      activeRuns: sources.activeRuns(),
      systemJobsInFlight: sources.systemJobsInFlight(),
    });
}

/**
 * Handles the case where no client is attached. It stays running if there are reasons (logging them),
 * otherwise it shuts down. `collect` receives the **same** collector passed to the `status` RPC.
 * `shutdown` is called only once: if other triggers arrive while the shutdown procedure runs, it does
 * not start again. `shutdown` writes the shutdown log (logging here too would make one shutdown
 * produce two `gateway.shutdown` lines).
 */
export function createIdleHandler(deps: {
  readonly collect: () => KeepAliveReason[];
  readonly logger: StructuredLogger;
  readonly shutdown: (trigger: IdleTrigger) => void;
}): (trigger: IdleTrigger) => void {
  let shuttingDown = false;
  return (trigger) => {
    if (shuttingDown) return;
    const reasons = deps.collect();
    if (reasons.length > 0) {
      deps.logger.info("gateway.idle.kept-alive", { trigger, reasons: reasons.map((reason) => reason.kind) });
      return;
    }
    shuttingDown = true;
    deps.shutdown(trigger);
  };
}

/**
 * Creates a trigger that makes idle re-check at points where a reason to stay may disappear.
 *
 * The check is deferred by one tick (`setImmediate`). When the end event is emitted, the run store
 * and scheduler may still hold the item, so checking right there would read it as "still present".
 */
export function createIdleRecheck(
  checkIdle: (trigger: IdleTrigger) => void,
  defer: (fn: () => void) => void = (fn) => void setImmediate(fn),
): (trigger: IdleTrigger) => void {
  return (trigger) => defer(() => checkIdle(trigger));
}

/** Starts a timer and returns its cancel. */
export type FirstClientTimer = (onLimit: () => void, ms: number) => () => void;

/** The default timer: a `setTimeout` that does not keep the process alive (the WS server does). */
const unrefFirstClientTimer: FirstClientTimer = (onLimit, ms) => {
  const handle = setTimeout(onLimit, ms);
  handle.unref();
  return () => clearTimeout(handle);
};

/**
 * The first-client limit (T-1314): once armed, it calls `check` a single time after `limitMs` — the Gateway's
 * `checkFirstClient`, which feeds the same idle verdict as a last disconnect. Arming twice keeps the first timer.
 * `dispose` releases the timer and is harmless to call twice; it sits in the assembly's resident resource list,
 * so a shutdown or a test teardown leaves no timer that would judge a Gateway already gone.
 *
 * `holdWhile` (T-2083): asked when the limit passes and at every look after it. While it answers true — the process
 * that launched this Gateway is still alive, so its client may still be booting — `check` waits and the timer looks
 * again after `recheckMs`; `onDefer` is told the first time only. Without `holdWhile` the limit alone decides.
 */
export function createFirstClientDeadline(deps: {
  readonly check: () => void;
  readonly limitMs: number;
  readonly startTimer?: FirstClientTimer;
  readonly holdWhile?: () => boolean;
  readonly recheckMs?: number;
  readonly onDefer?: () => void;
}): { readonly arm: () => void; readonly dispose: () => Promise<void> } {
  const startTimer = deps.startTimer ?? unrefFirstClientTimer;
  const recheckMs = deps.recheckMs ?? GATEWAY_FIRST_CLIENT_RECHECK_MS;
  let cancel: (() => void) | undefined;
  let disposed = false;
  let deferred = false;
  const look = (): void => {
    if (disposed) return;
    if (deps.holdWhile?.() === true) {
      if (!deferred) {
        deferred = true;
        deps.onDefer?.();
      }
      cancel = startTimer(look, recheckMs);
      return;
    }
    disposed = true;
    deps.check();
  };
  return {
    arm: () => {
      if (disposed || cancel !== undefined) return;
      cancel = startTimer(look, deps.limitMs);
    },
    dispose: async () => {
      disposed = true;
      cancel?.();
    },
  };
}

/** Whether this is a run-ended event. Re-checks happen only for these three. */
export function isRunEndedEvent(event: { stream: string }): boolean {
  return event.stream === "run.completed" || event.stream === "run.failed" || event.stream === "run.aborted";
}

/**
 * Called right after a schedule is registered (`registrationNotice` of `cron_create`).
 * Returns the notice only in session mode, and only when the registration makes the user's
 * schedule count exactly 1. Users who already had schedules are not shown it again.
 */
export function createRegistrationNotice(sources: {
  readonly serviceManaged: boolean;
  readonly userCronJobs: () => number;
  readonly locale: Locale;
}): () => TwoReceiverNotice | undefined {
  // The model reads its sentence (model-copy catalog) in the tool result; the user reads theirs on screen.
  const notice: TwoReceiverNotice = {
    forModel: MODEL_COPY.results.sessionModeCronNotice,
    forUser: gatewayText(sources.locale).sessionModeCronNotice,
  };
  return () => (!sources.serviceManaged && sources.userCronJobs() === 1 ? notice : undefined);
}
