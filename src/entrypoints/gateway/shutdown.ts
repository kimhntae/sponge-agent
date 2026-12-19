/**
 * entrypoints/gateway/shutdown.ts
 *
 * The outer frame of the Gateway shutdown procedure. It runs only once, forces exit when the deadline passes,
 * and logs **why it ended** exactly once. The procedure is three ordered steps the assembly fills in
 * (`createShutdownSteps` in `assembly/gateway-core.ts`): `release` closes every intake (channels, schedulers,
 * WS server, then the pid file), `drain` ends the runs still going and waits for the queued writes, and
 * `dispose` closes resident resources such as the MCP server and the persistent shell. The order is fixed
 * here rather than inside one assembly closure, so a step cannot be dropped or moved without a type error
 * or a failing test.
 */
import type { ChannelAdapter } from "../../contracts/channels/adapter.js";
import type { IdleTrigger } from "../../adapters/gateway/in-memory-ws-gateway.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

/**
 * The shutdown trigger: either a signal was received, or no CLI is attached and no reason to stay remains.
 */
export type ShutdownCause =
  | { readonly reason: "signal"; readonly signal: "SIGTERM" | "SIGINT" }
  | { readonly reason: "idle"; readonly trigger: IdleTrigger };

export interface ShutdownDeps {
  readonly logger: StructuredLogger;
  /** Step 1 — closes every intake, so nothing new starts while the rest runs. */
  readonly release: () => Promise<void>;
  /**
   * Step 2 — ends the runs still going and waits for the queued writes (transcript, session files), so the
   * exit that follows does not drop them.
   */
  readonly drain: () => Promise<void>;
  /** Step 3 — closes resident resources. After it, `gateway.shutdown` is written and the process exits with 0. */
  readonly dispose: () => Promise<void>;
  readonly exit: (code: number) => void;
  /**
   * The upper bound for the whole shutdown procedure. Even if a step stalls, the process ends
   * instead of being left half-stopped (F-9).
   */
  readonly deadlineMs: number;
  /** The deadline timer. By default, a `setTimeout` that does not keep the process alive. */
  readonly startDeadline?: (onDeadline: () => void, ms: number) => void;
}

/**
 * Creates the shutdown function. It runs only once, for the first trigger that fires.
 * If a signal arrives during an idle shutdown (or the reverse), it does not restart,
 * and only the first trigger's `gateway.shutdown` log is written.
 */
export function createShutdown(deps: ShutdownDeps): (cause: ShutdownCause) => Promise<void> {
  const startDeadline = deps.startDeadline ?? ((onDeadline, ms) => void setTimeout(onDeadline, ms).unref());
  let started = false;
  return async (cause) => {
    if (started) return;
    started = true;
    startDeadline(() => {
      deps.logger.warn("gateway.shutdown.forced", { ...cause, afterMs: deps.deadlineMs });
      deps.exit(1);
    }, deps.deadlineMs);
    // A step that fails is logged and the next one still runs: an unclosed intake is no reason to drop the
    // queued writes. Only the overall deadline ends the process with 1.
    for (const [step, run] of [["release", deps.release], ["drain", deps.drain], ["dispose", deps.dispose]] as const) {
      try {
        await run();
      } catch (err) {
        deps.logger.warn("gateway.shutdown.step.failed", { step, error: errorMessage(err) });
      }
    }
    deps.logger.info("gateway.shutdown", { ...cause });
    deps.exit(0);
  };
}

export interface StopChannelsOptions {
  /**
   * The upper bound for waiting on one adapter's `stop()`. When it is exceeded, waiting stops
   * and cleanup moves on to the next step.
   */
  readonly timeoutMs: number;
  /**
   * The timeout timer. Released by `cancel`. By default, a `setTimeout` that does not keep the process
   * alive.
   */
  readonly startTimer?: (onTimeout: () => void, ms: number) => () => void;
}

/**
 * Stops all registered channel adapters. `release` calls this first without waiting on it, so inbound
 * traffic is cut off while the other intakes close. Adapters stop in parallel. If one throws or never returns (exceeding the limit),
 * the rest of the cleanup still continues. Errors and timeouts are logged.
 */
export async function stopChannelAdapters(
  channels: ReadonlyMap<string, ChannelAdapter>,
  logger: StructuredLogger,
  options: StopChannelsOptions,
): Promise<void> {
  await Promise.all(
    [...channels.entries()].map(([channel, adapter]) =>
      raceDeadline({ channel }, () => adapter.stop(), {
        logger,
        timeoutMs: options.timeoutMs,
        startTimer: options.startTimer,
        events: { done: "gateway.channel.stopped", timeout: "gateway.channel.stop.timeout", failed: "gateway.channel.stop.failed" },
      }),
    ),
  );
}

/**
 * Resources that must be closed on shutdown (the MCP tool server socket, the persistent shell, etc.).
 * The assembly order specifier passes them in with names attached.
 */
export interface ShutdownResource {
  /** The name that appears in logs. */
  readonly name: string;
  /** Must be harmless when called twice: `RunningGateway.dispose` calls the same list again. */
  readonly dispose: () => Promise<void>;
  /**
   * This resource's own wait bound, for one whose cleanup takes longer than the shared bound for a reason of its
   * own (a project Chrome closing). Without it, the shared `timeoutMs` of `disposeResources` applies.
   */
  readonly timeoutMs?: number;
  /**
   * Ends at once what `dispose` could not close within the bound (a project Chrome still running, T-1759). Called
   * once, the moment the bound passes, and never when `dispose` ended in time. Synchronous: the process exits right
   * after, and the shutdown has no time left to wait. Without it, a resource past its bound is left as it is.
   */
  readonly forceDispose?: () => void;
}

export interface DisposeResourcesOptions {
  /**
   * The upper bound for waiting on one resource's cleanup, for a resource that sets no `timeoutMs` of its own.
   * When it is exceeded, waiting stops.
   * The resource's `forceDispose` runs if it has one; otherwise the cleanup itself is left to finish, since the
   * process is about to end.
   */
  readonly timeoutMs: number;
  /**
   * The deadline timer. Released by `cancel`. By default, a `setTimeout` that does not keep the process
   * alive.
   */
  readonly startTimer?: StopChannelsOptions["startTimer"];
}

/**
 * The shutdown `dispose` step. After inbound traffic (channels and WS) is cut off and the drain is done,
 * the resident resources are closed. They close in parallel. If one throws or never returns
 * (exceeding the limit), the others and the shutdown are not blocked. Errors and timeouts are logged. A resource
 * its `forceDispose` ended is logged as `forced`, not `timeout`: it was closed, not left behind.
 */
export async function disposeResources(
  resources: readonly ShutdownResource[],
  logger: StructuredLogger,
  options: DisposeResourcesOptions,
): Promise<void> {
  await Promise.all(
    resources.map((resource) =>
      raceDeadline({ name: resource.name }, () => resource.dispose(), {
        logger,
        timeoutMs: resource.timeoutMs ?? options.timeoutMs,
        startTimer: options.startTimer,
        events: {
          done: "gateway.resource.disposed",
          timeout: resource.forceDispose ? "gateway.resource.dispose.forced" : "gateway.resource.dispose.timeout",
          failed: "gateway.resource.dispose.failed",
        },
        ...(resource.forceDispose ? { onTimeout: resource.forceDispose } : {}),
      }),
    ),
  );
}

/** A queue of writes the shutdown drain waits for (transcript lines, session files), named for the logs. */
export interface PendingWrites {
  readonly name: string;
  /** Resolves once everything queued so far is written. */
  readonly settle: () => Promise<void>;
}

/**
 * The write half of the shutdown `drain`: waits for every queue in parallel, each under its own deadline, so
 * one stalled disk write cannot hold resource cleanup until the forced exit. Never throws; done, timeout and
 * failure are logged under `gateway.writes.*` (not `gateway.resource.*`: nothing is closed here).
 */
export async function settleWrites(
  writes: readonly PendingWrites[],
  logger: StructuredLogger,
  options: DisposeResourcesOptions,
): Promise<void> {
  await Promise.all(
    writes.map((queue) =>
      raceDeadline({ name: queue.name }, () => queue.settle(), {
        logger,
        timeoutMs: options.timeoutMs,
        startTimer: options.startTimer,
        events: { done: "gateway.writes.settled", timeout: "gateway.writes.settle.timeout", failed: "gateway.writes.settle.failed" },
      }),
    ),
  );
}

/** The default deadline timer: a `setTimeout` that does not keep the process alive, released by its cancel. */
const unrefTimer: NonNullable<StopChannelsOptions["startTimer"]> = (onTimeout, ms) => {
  const handle = setTimeout(onTimeout, ms);
  handle.unref();
  return () => clearTimeout(handle);
};

/**
 * One shutdown step under a deadline — one function because channel stop, write settling and resource cleanup change for
 * the same reason: how a stalled step is cut off (timer unref, when it is cancelled). The task races the timer;
 * the outcome (done, timed out, failed) is logged under the caller's event names with `subject` as its
 * fields, it never throws, and the timer is released in every case. A task that throws synchronously, before
 * it makes a promise, takes the failed path too. On timeout `onTimeout` runs before the outcome is logged, so a
 * throw from it is logged as failed; the task itself is left running: the process is ending.
 */
async function raceDeadline(
  subject: Readonly<Record<string, string>>,
  task: () => Promise<void>,
  step: {
    readonly logger: StructuredLogger;
    readonly timeoutMs: number;
    readonly startTimer: StopChannelsOptions["startTimer"];
    readonly events: { readonly done: string; readonly timeout: string; readonly failed: string };
    readonly onTimeout?: () => void;
  },
): Promise<void> {
  const { logger, timeoutMs, events } = step;
  const startTimer = step.startTimer ?? unrefTimer;
  let cancel: () => void = () => {};
  const timedOut = new Promise<"timeout">((resolve) => {
    cancel = startTimer(() => resolve("timeout"), timeoutMs);
  });
  try {
    const outcome = await Promise.race([Promise.resolve().then(task).then(() => "done" as const), timedOut]);
    if (outcome === "timeout") {
      step.onTimeout?.();
      logger.warn(events.timeout, { ...subject, timeoutMs });
    } else {
      logger.info(events.done, { ...subject });
    }
  } catch (err) {
    logger.warn(events.failed, { ...subject, error: errorMessage(err) });
  } finally {
    cancel();
  }
}
