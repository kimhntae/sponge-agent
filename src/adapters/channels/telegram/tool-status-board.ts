/**
 * adapters/channels/telegram/tool-status-board.ts
 *
 * Builds the text of **a single status message** that shows one run's tool progress.
 *
 * Why a separate message from the body: Telegram sends no push notification for message **edits**.
 * Editing tool lines and the answer in one message fires the notification once, on the first tool line.
 * The real answer then arrives tens of seconds later as a silent edit, so a user who had
 * switched chats never learns it arrived. Tool progress goes into one silent status message, and the
 * answer starts as a new message, so the notification sounds **when the answer begins**.
 *
 * Passes the received labels through unchanged. Whether to show arguments or names only is up to the adapter.
 *
 * Attempt boundary (T-1356): when a failover starts the next attempt, `endAttempt` marks every call so far as
 * run by an earlier attempt. Those lines stay on the board and in the summary — a tool that ran may have had
 * side effects, so it is never hidden — and the CLI marks its tool blocks the same way (T-1350). A call the
 * earlier attempt left unfinished is closed too: no result for it will come from the next attempt.
 * It is pure state with no IO, so it is tested in isolation.
 */
import type { TelegramText } from "./telegram-text.js";

/** Recent tool calls shown in the status message. Earlier calls are folded into a count only. */
const MAX_VISIBLE_CALLS = 10;
/** Number of labels listed in the final summary (after deduplication). */
const MAX_SUMMARY_LABELS = 10;

type Call = { label: string; done: boolean; earlierAttempt: boolean };

export class ToolStatusBoard {
  /** toolUseId → call. Insertion order is the display order. */
  private readonly calls = new Map<string, Call>();

  /** Receives only the board's own slice of the channel copy, already in the configured language. */
  constructor(private readonly text: TelegramText["toolBoard"]) {}

  /** Tool started. Ignores an id it has already seen. Returns true if the state changed. */
  start(toolUseId: string, label: string): boolean {
    if (this.calls.has(toolUseId)) return false;
    this.calls.set(toolUseId, { label, done: false, earlierAttempt: false });
    return true;
  }

  /** Tool finished. Returns false for an unknown id or one that has already finished. */
  finish(toolUseId: string): boolean {
    const call = this.calls.get(toolUseId);
    if (!call || call.done) return false;
    call.done = true;
    return true;
  }

  /**
   * The run started its next attempt: every call so far belongs to an earlier attempt. Returns true if any
   * line changed, so the caller redraws the status message only when there is something new to show.
   */
  endAttempt(): boolean {
    let changed = false;
    for (const call of this.calls.values()) {
      if (call.earlierAttempt) continue;
      call.earlierAttempt = true;
      call.done = true;
      changed = true;
    }
    return changed;
  }

  get isEmpty(): boolean {
    return this.calls.size === 0;
  }

  /** Tool labels in order of use, deduplicated. */
  labels(): string[] {
    const seen: string[] = [];
    for (const { label } of this.calls.values()) {
      if (!seen.includes(label)) seen.push(label);
    }
    return seen;
  }

  /**
   * Renders progress: running calls get a gear prefix and a running suffix, finished calls a check mark, and
   * calls of an earlier attempt a check mark plus the earlier-attempt mark.
   */
  render(): string {
    const all = [...this.calls.values()];
    const visible = all.slice(-MAX_VISIBLE_CALLS);
    const hidden = all.length - visible.length;
    const lines = visible.map(({ label, done, earlierAttempt }) => {
      if (earlierAttempt) return `✓ ${label} · ${this.text.earlierAttempt}`;
      return done ? `✓ ${label}` : this.text.running(label);
    });
    if (hidden > 0) lines.unshift(this.text.earlier(hidden));
    return lines.join("\n");
  }

  /** Label list for the final summary. Long lists are folded into a count. */
  summary(): string {
    const labels = this.labels();
    const shown = labels.slice(0, MAX_SUMMARY_LABELS).join(", ");
    const rest = labels.length - MAX_SUMMARY_LABELS;
    return rest > 0 ? this.text.andMore(shown, rest) : shown;
  }
}
