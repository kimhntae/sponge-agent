/**
 * SerialReplySender
 *
 * Delivers the blocks of one run's reply to a channel in order, one at a time. Each delivery has a
 * time limit. If one fails or runs out of time, the blocks still waiting are dropped and `onAbort` tells
 * the channel, so the loss is reported instead of silent. After `stop()` no new block is accepted; blocks
 * already waiting are still delivered.
 *
 * What did not reach the channel is kept, in order, for `undelivered()` (T-1518): the block that failed, the
 * blocks dropped behind it, and blocks sent after the failure. The channel decides what to do with them (Telegram
 * keeps them in the project inbox and shows them before the owner's next message). `idle()` waits for the
 * delivery in flight, so the list is complete once it settles. Blocks refused after a plain `stop()` are not on
 * it: stopping is the channel's own choice, not a loss.
 *
 * A block is plain text by default. A channel that must know what a delivery left on screen (Telegram
 * deletes an abandoned failover attempt's overflow messages, T-1358) uses its own block type that carries
 * the text plus where to record the result, and waits on the promise `send` returns.
 *
 * The time limit counts awake time (`AwakeTimer`, T-1564): it bounds a network request, not a person's wait, so a
 * delivery the machine slept through is not failed the instant it wakes — that would drop every waiting block.
 */
import { errorMessage } from "../../contracts/errors.js";
import { realTimeTimer, type AwakeTimer } from "../clock/wake-signal.js";

export type SerialReplySenderOptions<T = string> = {
  /** Delivers one block to the channel. */
  deliver: (block: T) => Promise<void>;
  /** Time limit of one delivery. */
  sendTimeoutMs?: number;
  /** What the time limit counts — the gateway's wake signal. Absent: wall time. */
  timer?: AwakeTimer;
  /** Called once when a delivery fails or times out, with how many waiting blocks were dropped. */
  onAbort?: (info: { reason: string; droppedCount: number }) => void;
};

const DEFAULT_SEND_TIMEOUT_MS = 15_000;

export class SerialReplySender<T = string> {
  private readonly deliver: (block: T) => Promise<void>;
  private readonly sendTimeoutMs: number;
  private readonly timer: AwakeTimer;
  private readonly onAbort: ((info: { reason: string; droppedCount: number }) => void) | undefined;

  /** Tail of the delivery chain — each new block waits for the one before it. */
  private tail: Promise<void> = Promise.resolve();
  /** Blocks accepted but not yet started, in send order. */
  private readonly waiting: T[] = [];
  /** Blocks that never reached the channel, in send order. */
  private readonly lost: T[] = [];
  private stopped = false;
  private aborted = false;

  constructor(options: SerialReplySenderOptions<T>) {
    this.deliver = options.deliver;
    this.sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.timer = options.timer ?? realTimeTimer;
    this.onAbort = options.onAbort;
  }

  /**
   * Queues a block for delivery. Ignored after `stop()`; after a failed delivery it is not delivered but kept
   * for `undelivered()`. The returned promise settles once this block is done — delivered, failed, or skipped —
   * and never rejects: a failure is reported through `onAbort`, and callers that only queue may ignore it.
   */
  send(block: T): Promise<void> {
    if (this.aborted) {
      this.lost.push(block);
      return Promise.resolve();
    }
    if (this.stopped) return Promise.resolve();
    this.waiting.push(block);
    const done = this.tail.then(() => this.deliverOne());
    this.tail = done;
    return done;
  }

  /** Refuses new blocks; the ones already queued are still delivered. */
  stop(): void {
    this.stopped = true;
  }

  /** Settles once no delivery is in flight or queued. Never rejects. */
  idle(): Promise<void> {
    return this.tail;
  }

  /** The blocks that did not reach the channel so far, oldest first (a copy). */
  undelivered(): T[] {
    return [...this.lost];
  }

  private async deliverOne(): Promise<void> {
    const block = this.waiting.shift();
    if (block === undefined || this.aborted) return;
    try {
      await this.withTimeout(block);
    } catch (err) {
      this.aborted = true;
      const reason = errorMessage(err);
      const dropped = this.waiting.splice(0);
      this.lost.push(block, ...dropped);
      this.onAbort?.({ reason, droppedCount: dropped.length });
    }
  }

  private withTimeout(block: T): Promise<void> {
    return new Promise((resolve, reject) => {
      const cancel = this.timer.awakeTimeout(this.sendTimeoutMs, () => {
        reject(new Error(`send timed out after ${this.sendTimeoutMs}ms`));
      });
      Promise.resolve()
        .then(() => this.deliver(block))
        .then(resolve, reject)
        .finally(cancel);
    });
  }
}
