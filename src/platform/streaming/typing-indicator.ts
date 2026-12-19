/**
 * TypingIndicator
 *
 * The "typing…" signal of one agent run. `start()` sends it at once and again every `intervalMs` (a
 * channel lets the indicator lapse after a few seconds); `stop()` ends it and seals the object, so a
 * callback arriving late cannot bring the indicator back. A run that never reports its end is cut off
 * `ttlMs` after the last `start()` or `refresh()`, so a long run that keeps reporting activity keeps it on.
 */

export type TypingIndicatorOptions = {
  /** Sends one typing signal to the channel. */
  send: () => void | Promise<void>;
  /** How often the signal is sent again. */
  intervalMs?: number;
  /** Longest the indicator stays on if `stop()` never comes. */
  ttlMs?: number;
};

const DEFAULT_INTERVAL_MS = 6_000;
const DEFAULT_TTL_MS = 120_000;

export class TypingIndicator {
  private readonly send: () => void | Promise<void>;
  private readonly intervalMs: number;
  private readonly ttlMs: number;

  private on = false;
  private sealed = false;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private ttlTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: TypingIndicatorOptions) {
    this.send = options.send;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  }

  /** Turns the indicator on. Does nothing once it is on or after `stop()`. */
  start(): void {
    if (this.on || this.sealed) return;
    this.on = true;
    void this.send();
    this.intervalTimer = setInterval(() => void this.send(), this.intervalMs);
    this.armTtl();
  }

  /**
   * Reports that the run is still alive: the safety limit restarts from now. Does nothing unless the
   * indicator is on, so it can neither start nor revive one.
   */
  refresh(): void {
    if (!this.on || this.sealed) return;
    this.armTtl();
  }

  private armTtl(): void {
    if (this.ttlTimer !== null) clearTimeout(this.ttlTimer);
    this.ttlTimer = setTimeout(() => this.clearTimers(), this.ttlMs);
  }

  /** Turns the indicator off for good. Safe to call more than once. */
  stop(): void {
    this.sealed = true;
    this.clearTimers();
  }

  private clearTimers(): void {
    this.on = false;
    if (this.intervalTimer !== null) clearInterval(this.intervalTimer);
    if (this.ttlTimer !== null) clearTimeout(this.ttlTimer);
    this.intervalTimer = null;
    this.ttlTimer = null;
  }
}
