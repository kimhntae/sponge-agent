/**
 * app/notifications/status-notice-board.ts
 *
 * The one place a health notice is registered (T-1824). What is registered here reaches every place that shows the
 * Gateway's health — `sponge gateway status`, the `sponge chat` attach notice and `sponge doctor` through the
 * `status` RPC's `notices`, and the owner notice — so adding a notice is one registration, not a new wire field and
 * a line in each display.
 *
 * Three kinds of registration, by what the notice is about:
 *
 * - **`watch`** — a condition read afresh on every ask (the project list cannot be read, files kept read-only for
 *   their format). It goes away by itself once fixed. Its source already tells the owner by its own rule.
 * - **`countWrites`** — writes of one store that never reached the disk since start (`WriteFailureCount`). Shown
 *   while the count is above 0; the owner is told once per start, at the first failure — failing writes tend to
 *   fail in runs, so one notice per failure would flood the owner.
 * - **`record`** — a problem a store reported and its source already told the owner about (a damaged conversation
 *   list, an unreadable schedule file). Kept for this start, since nothing re-reads it; the same line once.
 *
 * Lines come in worded (as `sponge gateway status` prints them): the assembly binds the words, the board only keeps
 * them in registration order. Owner notices made before `connect` wait — the board is made before the channels are
 * attached, the rule `user-store-damage.ts` follows. A failed send is logged, never thrown into the store whose
 * write failed.
 */
import { errorMessage } from "../../contracts/errors.js";
import type { StatusNotice } from "../../contracts/gateway/status-notices.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { WriteFailureCount } from "../../platform/observability/write-failure-count.js";

/** Sends one line to the owner on every attached channel. */
export type StatusNoticeOwnerSend = (text: string) => Promise<void> | void;

/** The words of one counted store. */
export type WriteFailureWords = {
  /** The status line for `count` failures. */
  readonly line: (count: number) => string;
  /** The owner notice sent once, at the first failure. */
  readonly ownerLine: string;
};

type Slot =
  | { readonly id: string; readonly kind: "watch"; readonly read: () => string | undefined | Promise<string | undefined> }
  | { readonly id: string; readonly kind: "count"; readonly failures: WriteFailureCount; readonly words: WriteFailureWords }
  | { readonly id: string; readonly kind: "record"; readonly lines: string[] };

export class StatusNoticeBoard {
  private readonly slots: Slot[] = [];
  private send: StatusNoticeOwnerSend | undefined;
  private readonly pending: { id: string; text: string }[] = [];

  constructor(private readonly deps: { readonly logger: StructuredLogger }) {}

  /** A condition read on every ask; `read` gives the line while it holds and `undefined` once it does not. */
  watch(id: string, read: () => string | undefined | Promise<string | undefined>): void {
    this.slots.push({ id, kind: "watch", read });
  }

  /**
   * A store's failed writes. The owner is told once, at the first failure — or at once, when the count is already
   * above 0 (a write that failed before the board heard of the store).
   */
  countWrites(id: string, failures: WriteFailureCount, words: WriteFailureWords): void {
    this.slots.push({ id, kind: "count", failures, words });
    if (failures.count() > 0) this.tellOwner(id, words.ownerLine);
    else failures.onFirst(() => this.tellOwner(id, words.ownerLine));
  }

  /** A problem already told to the owner by its source, kept to show for the rest of this start. */
  record(id: string, text: string): void {
    let slot = this.slots.find((s): s is Extract<Slot, { kind: "record" }> => s.id === id && s.kind === "record");
    if (!slot) {
      slot = { id, kind: "record", lines: [] };
      this.slots.push(slot);
    }
    if (!slot.lines.includes(text)) slot.lines.push(text);
  }

  /** Connects the owner notice path and sends what was told before it. */
  connect(send: StatusNoticeOwnerSend): void {
    this.send = send;
    for (const { id, text } of this.pending.splice(0)) this.deliver(send, id, text);
  }

  /** The notices now, in registration order. */
  async current(): Promise<StatusNotice[]> {
    const notices: StatusNotice[] = [];
    for (const slot of this.slots) {
      if (slot.kind === "watch") {
        const text = await this.readWatch(slot);
        if (text !== undefined && text !== "") notices.push({ id: slot.id, text });
      } else if (slot.kind === "count") {
        const count = slot.failures.count();
        if (count > 0) notices.push({ id: slot.id, text: slot.words.line(count) });
      } else {
        for (const text of slot.lines) notices.push({ id: slot.id, text });
      }
    }
    return notices;
  }

  /** A watch that fails to read is left out of this answer and logged — one broken check must not hide the rest. */
  private async readWatch(slot: Extract<Slot, { kind: "watch" }>): Promise<string | undefined> {
    try {
      return await slot.read();
    } catch (error: unknown) {
      this.deps.logger.warn("status_notice.read_failed", { id: slot.id, error: errorMessage(error) });
      return undefined;
    }
  }

  private tellOwner(id: string, text: string): void {
    if (!this.send) {
      this.pending.push({ id, text });
      return;
    }
    this.deliver(this.send, id, text);
  }

  private deliver(send: StatusNoticeOwnerSend, id: string, text: string): void {
    const failed = (error: unknown): void => {
      this.deps.logger.warn("status_notice.owner_notice_failed", { id, error: errorMessage(error) });
    };
    try {
      const sent = send(text);
      if (sent instanceof Promise) sent.catch(failed);
    } catch (error: unknown) {
      failed(error);
    }
  }
}
