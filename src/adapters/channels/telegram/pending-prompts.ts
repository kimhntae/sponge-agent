/**
 * adapters/channels/telegram/pending-prompts.ts
 *
 * One registry for everything the Telegram adapter keeps while it waits for the user: button data (a token in
 * the callback data, the meaning here) and held state (a held message, an open question, a picker's message id).
 *
 * **Why tokens.** Telegram caps callback data at 64 bytes, and a button that carries a position or a name breaks
 * two ways: a position read against a newer list opens another item, and a 64-character project name does not
 * fit (the whole keyboard is then refused). A button carries a 16-hex token instead; what it stands for — and the
 * chat and topic it was shown in — stays here. A token nobody issued, or one already spent or expired, finds
 * nothing, so an old or forged press changes nothing.
 *
 * **One lifetime rule.** Every entry lives `PROMPT_TTL_MS` at most (a registry may be given its own `ttlMs` for a
 * wait that is a judgment, not an answer — skill draft buttons live a day) and a registry keeps `PROMPT_CAP` entries at
 * most (the oldest goes first). Before this file each holder had its own rule (a FIFO cap only, a TTL only, none,
 * or expiry checked only when read), so a forgotten wait could outlive its question by hours. Expired entries are
 * swept on every call, not only when the same token is read again.
 *
 * Lives in memory: a gateway restart forgets every entry, and the buttons then answer as expired.
 * It is used by Telegram only, so it stays in this folder (a second channel with buttons would move it up).
 */
import { randomBytes } from "node:crypto";

/** How long a button or held state stays valid: the same as the approval deadline (`APPROVAL_TIMEOUT_MS`). */
export const PROMPT_TTL_MS = 120_000;

/** How many entries one registry keeps; past it the oldest goes, as after a restart. */
export const PROMPT_CAP = 50;

/** A fresh 16-hex token: short enough for callback data, long enough not to be guessed. */
export function newPromptToken(): string {
  return randomBytes(8).toString("hex");
}

export type PendingPromptsOptions = {
  readonly ttlMs?: number | undefined;
  readonly cap?: number | undefined;
  readonly nowMs: () => number;
};

export class PendingPrompts<T> {
  private readonly ttlMs: number;
  private readonly cap: number;
  private readonly nowMs: () => number;
  /** Token → value and when it expires, oldest first (Map keeps insertion order). */
  private readonly entries = new Map<string, { readonly value: T; readonly expiresAtMs: number }>();

  constructor(options: PendingPromptsOptions) {
    this.ttlMs = options.ttlMs ?? PROMPT_TTL_MS;
    this.cap = options.cap ?? PROMPT_CAP;
    this.nowMs = options.nowMs;
  }

  /** Registers `value` under a new token. Past the cap the oldest entry is dropped. */
  open(value: T): string {
    this.sweep();
    const token = newPromptToken();
    this.entries.set(token, { value, expiresAtMs: this.nowMs() + this.ttlMs });
    while (this.entries.size > this.cap) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return token;
  }

  /** The value behind a live token, without spending it. Undefined when unknown, spent or expired. */
  peek(token: string): T | undefined {
    this.sweep();
    return this.entries.get(token)?.value;
  }

  /** The value behind a live token, spent by this call: a second press finds nothing. */
  spend(token: string): T | undefined {
    const value = this.peek(token);
    if (value !== undefined) this.entries.delete(token);
    return value;
  }

  /** The first live entry the predicate accepts, with its token (for state looked up by conversation). */
  find(pred: (value: T) => boolean): { readonly token: string; readonly value: T } | undefined {
    this.sweep();
    for (const [token, entry] of this.entries) {
      if (pred(entry.value)) return { token, value: entry.value };
    }
    return undefined;
  }

  /** Drops every entry the predicate accepts (a topic deleted, a newer question asked). */
  dropWhere(pred: (value: T) => boolean): void {
    for (const [token, entry] of this.entries) {
      if (pred(entry.value)) this.entries.delete(token);
    }
  }

  private sweep(): void {
    const now = this.nowMs();
    for (const [token, entry] of this.entries) {
      if (entry.expiresAtMs <= now) this.entries.delete(token);
    }
  }
}
