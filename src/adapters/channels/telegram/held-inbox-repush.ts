/**
 * adapters/channels/telegram/held-inbox-repush.ts
 *
 * Pushes the owner's inbox again, a few times and further apart, after one of this adapter's result sends failed
 * and the delivery kept the text in the inbox (T-1660). Receiving can be fine while a send fails (a new connection
 * timing out right after the Mac woke): then neither receive recovery (T-1550) nor the owner's next message comes
 * soon, and the result waited until the owner wrote to that topic.
 *
 *  - `kick()`: a send failed. Starts the schedule when idle. While a wait is pending it only restarts the count
 *    (one timer at a time: two pushes of the same inbox would race over its order). While a push is in flight the
 *    schedule starts over after it, even when that push reports everything out: the new item may have been kept
 *    after the push took the inbox.
 *  - each fire calls `push`: `true` means every target went out or had nothing (stop), `false` or a throw means
 *    something is still kept (next wait). Stopping that way logs which attempt it was; "cleared", not "delivered",
 *    because the owner's own message may have shown the inbox in the meantime. After the last wait it stops and logs
 *    it; from then on the owner's next message or receive recovery shows the inbox, as before.
 *  - `settle()`: the inbox went out another way (receive recovery's push) — the pending retries are dropped.
 *    `stop()`: the adapter stopped. Both work by generation: `PollingTimers` has no clear, so a stale timer that
 *    fires finds its generation gone and does nothing.
 *
 * The send path itself is unchanged: it is the owner inbox push (`sendMissed`); a send step is never retried at
 * the transport, where a lost reply could post the text twice (`telegram-sender.ts`).
 */
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { errorMessage } from "../../../contracts/errors.js";
import type { PollingTimers } from "./polling-supervisor.js";

/** The waits before each push: seconds to minutes after a wake-up timeout clears, growing so a long outage is not hammered. */
export const HELD_REPUSH_DELAYS_MS: readonly number[] = [30_000, 120_000, 480_000, 1_800_000];

export type HeldInboxRepushDeps = {
  /** Pushes the owner's inbox; `true` when nothing is left kept for the targets it covers. */
  readonly push: () => Promise<boolean>;
  readonly timers: PollingTimers;
  readonly logger?: StructuredLogger | undefined;
  readonly delaysMs?: readonly number[];
};

export class HeldInboxRepush {
  private readonly delays: readonly number[];
  /** Bumped on every settle/stop and on every new wait: a timer of an older generation is ignored. */
  private generation = 0;
  private state: "idle" | "waiting" | "pushing" = "idle";
  private attempt = 0;
  private kickedWhilePushing = false;
  private stopped = false;

  constructor(private readonly deps: HeldInboxRepushDeps) {
    this.delays = deps.delaysMs ?? HELD_REPUSH_DELAYS_MS;
  }

  kick(): void {
    if (this.stopped) return;
    if (this.state === "pushing") {
      this.kickedWhilePushing = true;
      return;
    }
    // A new failure is a new event: the count starts over, the pending wait (if any) is replaced by the first one.
    this.attempt = 0;
    this.schedule();
  }

  settle(): void {
    this.generation += 1;
    this.state = "idle";
    this.attempt = 0;
    this.kickedWhilePushing = false;
  }

  stop(): void {
    this.stopped = true;
    this.settle();
  }

  private schedule(): void {
    const delayMs = this.delays[this.attempt];
    if (delayMs === undefined) {
      this.deps.logger?.warn("telegram.missed.repush_gave_up", { attempts: this.delays.length });
      this.settle();
      return;
    }
    this.generation += 1;
    const generation = this.generation;
    this.state = "waiting";
    this.deps.logger?.info("telegram.missed.repush_scheduled", { attempt: this.attempt + 1, delayMs });
    this.deps.timers.set(() => void this.fire(generation), delayMs).unref?.();
  }

  private async fire(generation: number): Promise<void> {
    if (generation !== this.generation) return;
    this.state = "pushing";
    this.kickedWhilePushing = false;
    let clear: boolean;
    try {
      clear = await this.deps.push();
    } catch (error) {
      this.deps.logger?.warn("telegram.missed.repush_failed", { error: errorMessage(error) });
      clear = false;
    }
    // Settled or stopped while the push ran: that decision stands.
    if (generation !== this.generation) return;
    if (this.kickedWhilePushing) {
      this.attempt = 0;
      this.schedule();
      return;
    }
    if (clear) {
      this.deps.logger?.info("telegram.missed.repush_cleared", { attempt: this.attempt + 1 });
      this.settle();
      return;
    }
    this.attempt += 1;
    this.schedule();
  }
}
