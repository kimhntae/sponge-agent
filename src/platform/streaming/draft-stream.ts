/**
 * DraftStream
 *
 * Absorbs provider text deltas and emits "the full text to show on screen now,"
 * sampled over time.
 *
 * Why it is needed: the granularity of a provider's `onChunk` differs by provider. Most stream per
 * token; a block-granular one (`TtftContext.granularity` is `block`) emits per assistant block. Turning one delta
 * directly into one user-visible output makes the same feature either flood messages or send
 * one message per block, depending on the provider. This class absorbs that granularity so that
 * consumers do not depend on it.
 *
 * Why it knows no IO: rendering goes out only through the injected `onRender` callback. As a
 * result, it is not coupled to any channel (Telegram included), and a fake timer makes it unit-testable.
 * It follows the same design as `SerialReplySender` and `TypingIndicator` in this directory.
 *
 * Core invariant — `committedLength`:
 *   "The number of **body** characters already delivered to the user."
 *   It advances only after a render of the current body succeeds — not one that `replaceBody` overtook.
 *   On exit, the caller only needs to send `body.slice(committedLength)` through another path.
 *   This single number handles the four cases (normal finish, limit exceeded, render failure,
 *   first render failure) with the same code, so neither duplication nor loss can occur structurally.
 */

/** Why streaming was given up. Either way, the caller is responsible for delivering the final body. */
export type DraftGiveUpReason = "render_failed" | "truncated";

export type DraftStreamOptions = {
  /**
   * Renders the full text to display. Rejecting gives up streaming.
   * (This class absorbs exceptions and does not propagate them to the caller; a preview failure
   * must not break final response delivery.)
   */
  onRender: (text: string) => Promise<void>;
  /** Minimum interval between renders (ms). Defaults to 1000. */
  throttleMs?: number;
  /** Clock for the render throttle. Defaults to `Date.now`; timers stay on `setTimeout`. */
  nowMs?: () => number;
  /** Upper bound on rendered text. Stops gracefully when overflow is expected. */
  maxLength?: number;
  /** Notice that streaming was given up. Log only; it is not a user warning. */
  onGiveUp?: (info: { reason: DraftGiveUpReason; committedLength: number }) => void;
};

const DEFAULT_THROTTLE_MS = 1_000;
const DEFAULT_MAX_LENGTH = 4_096;

export class DraftStream {
  private readonly onRender: (text: string) => Promise<void>;
  private readonly throttleMs: number;
  private readonly nowMs: () => number;
  private readonly maxLength: number;
  private readonly onGiveUp: DraftStreamOptions["onGiveUp"];

  /** Accumulated body. */
  private bodyText = "";
  /** Body character count that reached the user through successful renders. */
  private committed = 0;
  /**
   * Number of `replaceBody` calls. A render compares it before and after, to tell whether the body it drew is
   * still the current one. Comparing text or length cannot tell: a replacement may keep either. `pushDelta`
   * does not count, because the drawn text stays the start of the body.
   */
  private replacements = 0;

  private streaming = true;
  private sealed = false;
  /** Render in progress. Blocks nested renders to prevent out-of-order updates. */
  private inFlight = false;
  /** Render in progress. finalize must await it so that committed matches what was actually delivered. */
  private inFlightRender: Promise<void> | null = null;
  /** Set once finalize starts. Throttle and trailing-edge timers do not start new renders. */
  private finalizing = false;
  /** Whether a change arrived during a render (guarantees the trailing edge). */
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Time of the last successful render; `null` means "render at the next opportunity" (before the first render, or after `replaceBody`). */
  private lastRenderAt: number | null = null;
  private renders = 0;

  constructor(options: DraftStreamOptions) {
    this.onRender = options.onRender;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.maxLength = options.maxLength ?? DEFAULT_MAX_LENGTH;
    this.onGiveUp = options.onGiveUp;
  }

  // ---------------------------------------------------------------------------
  // Input
  // ---------------------------------------------------------------------------

  /** Accumulates new non-overlapping text (the onChunk contract in contracts/execution.ts). */
  pushDelta(text: string): void {
    if (this.sealed || text.length === 0) return;
    this.bodyText += text;
    this.markDirty();
  }

  /**
   * Replaces the whole body.
   *
   * Why this method exists: when the model says it will correct what it just said, calling the
   * send API directly to edit the message means **the next throttle tick overwrites it with the
   * accumulated body.** Content would then have two owners, and one side always loses. So this
   * method provides a path that asks the owner to replace it —
   * then throttle, the limit, failure handling, and the committedLength invariant all apply unchanged.
   *
   * Why committed is reset to 0: what was already sent is no longer valid,
   * so the "delivered characters" count also starts again from 0. Even if a render fails,
   * the whole new body is delivered as the remainder on exit, so it remains correct in content terms.
   * A render already in flight is of the old body, so finishing it successfully leaves the count at 0 and
   * the new body is still rendered (T-1799).
   *
   * `throttled: true` is for consumers that replace often — for example a tool status board that
   * rewrites the whole body on every event. Rendering immediately would turn each replacement into
   * one edit and make throttle ineffective.
   */
  replaceBody(text: string, options: { throttled?: boolean } = {}): void {
    if (this.sealed) return;
    this.bodyText = text;
    this.committed = 0;
    this.replacements += 1;
    // An explicit, user-visible action, so it renders at the next opportunity without waiting for throttle.
    if (options.throttled !== true) this.lastRenderAt = null;
    this.markDirty();
  }

  // ---------------------------------------------------------------------------
  // Finish
  // ---------------------------------------------------------------------------

  /**
   * Performs the final render and seals the stream.
   *
   * If streaming was already given up, it does not render: calling the API again after giving up
   * would defeat the purpose of giving up. In that case the caller sends the remaining body
   * from committedLength onward.
   */
  async finalize(): Promise<void> {
    if (this.sealed) return;
    this.finalizing = true;
    this.clearTimer();

    // Waits for the render in progress. Sealing without waiting leaves committed at 0, so the caller
    // sends the full text itself, and the late preview also arrives, showing the same answer twice.
    // (With a block-granular provider the body arrives as one block right before the run ends, so they always overlap.)
    if (this.inFlightRender) await this.inFlightRender;

    if (this.streaming && this.committed < this.bodyText.length) {
      await this.renderNow();
    }

    this.sealed = true;
    this.streaming = false;
  }

  /** Cleans up without rendering (prevents timer leaks). */
  abandon(): void {
    this.clearTimer();
    this.sealed = true;
    this.streaming = false;
  }

  /**
   * Seals without rendering, then waits for a render already in progress.
   *
   * For a caller that throws the shown text away (removes the message it was drawn into): `abandon` alone
   * returns while the first send may still be in flight, so the message that send creates would appear after
   * the caller looked and stay. Never rejects — a failed render is absorbed like any other preview failure.
   */
  async discard(): Promise<void> {
    this.abandon();
    if (this.inFlightRender) await this.inFlightRender;
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  /** The full accumulated body. */
  get body(): string {
    return this.bodyText;
  }

  /** Body characters delivered to the user. body.slice(committedLength) is the remainder. */
  get committedLength(): number {
    return this.committed;
  }

  /**
   * Whether `replaceBody` ever took effect. With `committedLength` 0, whatever earlier renders left on screen is
   * not this body. Never goes back to false: one stream writes one message, and the next message gets its own.
   */
  get wasReplaced(): boolean {
    return this.replacements > 0;
  }

  /** Number of successful renders so far (for observation). */
  get renderCount(): number {
    return this.renders;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private markDirty(): void {
    if (!this.streaming) return;
    this.dirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (!this.streaming || this.finalizing || this.inFlight || this.timer !== null) return;

    // The first render is immediate, without waiting, so the user sees the response start right away.
    const elapsed = this.lastRenderAt === null ? Infinity : this.nowMs() - this.lastRenderAt;
    if (elapsed >= this.throttleMs) {
      void this.renderNow();
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.dirty) void this.renderNow();
    }, this.throttleMs - elapsed);
  }

  /**
   * Renders the current state.
   *
   * If the limit is exceeded, the body is cut at a safe boundary, rendered once, and streaming
   * is given up, unless the body was replaced meanwhile. After the cut, the caller continues with split sends.
   */
  private async renderNow(): Promise<void> {
    if (this.inFlight || !this.streaming) return;

    let bodySlice = this.bodyText;
    let truncated = false;
    if (bodySlice.length > this.maxLength) {
      // The body exceeds the limit. End the preview here; the caller continues with the rest.
      bodySlice = truncateAtBoundary(this.bodyText, this.maxLength);
      truncated = true;
    }

    // If the cut result equals what was already sent, there is no reason to call the API.
    if (truncated && bodySlice.length <= this.committed) {
      this.streaming = false;
      this.clearTimer();
      this.onGiveUp?.({ reason: "truncated", committedLength: this.committed });
      return;
    }

    const text = bodySlice;

    // Nothing to show (whitespace-only included): for example `replaceBody("")`, or only whitespace deltas so
    // far. Empty text cannot be rendered by any channel (Telegram returns 400), so sending it would give up
    // streaming. The next non-blank change renders normally.
    if (text.trim().length === 0) {
      this.dirty = false;
      return;
    }

    this.inFlight = true;
    this.dirty = false;
    const replacementsAtStart = this.replacements;
    const render = this.onRender(text);
    // Wait-only copy; the catch below handles failures, so this swallows them to avoid unhandled rejections.
    this.inFlightRender = render.then(
      () => undefined,
      () => undefined,
    );
    try {
      await render;
      // This render drew a body that replaceBody has since thrown away, so neither its length nor its cut at
      // the limit says anything about the new one. Keep the 0 that replaceBody set, and keep streaming.
      if (this.replacements !== replacementsAtStart) truncated = false;
      else this.committed = bodySlice.length;
      this.renders += 1;
      this.lastRenderAt = this.nowMs();
    } catch (err) {
      // Preview failures are absorbed; the caller's independent path is responsible for final delivery.
      this.streaming = false;
      this.clearTimer();
      this.dirty = false;
      void err;
      this.onGiveUp?.({ reason: "render_failed", committedLength: this.committed });
      return;
    } finally {
      this.inFlight = false;
      this.inFlightRender = null;
    }

    if (truncated) {
      this.streaming = false;
      this.clearTimer();
      this.onGiveUp?.({ reason: "truncated", committedLength: this.committed });
      return;
    }

    // Applies changes that arrived during the render (trailing edge).
    if (this.dirty) this.schedule();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Cuts the text to at most the limit. Prefers a newline boundary, but if the boundary is too early
 * (too much would be cut away), it hard-cuts. This follows the same principle as `splitForTelegram`.
 * The result is always the start of the text, so `text.slice(result.length)` is exactly the rest.
 */
export function truncateAtBoundary(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const hardCut = text.slice(0, maxLength);
  const lastNewline = hardCut.lastIndexOf("\n");
  // Uses a newline as the boundary only if it lies past half the limit; earlier means too much is dropped.
  if (lastNewline > maxLength / 2) return hardCut.slice(0, lastNewline);
  return hardCut;
}
