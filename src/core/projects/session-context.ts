/**
 * core/projects/session-context.ts
 *
 * Session-scoped temporary context: key-value pairs the user adds with `/context <key> <value>`.
 * Pure functions. No IO.
 *
 * ## How this differs from the existing three layers
 *
 * `PROJECT.md` (identity and rules), `memory.md` (memory), and `todo.md` (to-dos) are all
 * **file-backed permanent layers**.
 * Putting "remember the ticket number only for this conversation" there would survive the session and pollute
 * the personal layer. This layer is defined by **session lifetime**. If something must be permanent,
 * `memory.md` is already the place for it.
 *
 * ## Goes into `variable`, not `stable`
 *
 * The stable block in `assembly.ts` is a contract protecting the prompt cache prefix. Session
 * context is changed by the user often, so putting it in stable would make every value change
 * invalidate the entire cache. `variable` is where such values belong.
 *
 * ## Over-budget input is rejected, not silently truncated
 *
 * Without a limit, every entry the user adds raises the cost of **every request** (managed files
 * are budgeted via `ProjectBudgets`, so leaving only this layer unlimited would be a loophole).
 * Silent truncation would quietly drop values the user believes were stored, so it rejects the
 * input and returns the reason instead.
 */

export type SessionContextEntry = { key: string; value: string };

/**
 * Total budget (in characters). Set much smaller than the managed-file budget
 * (`DEFAULT_BUDGETS`), since this is a temporary note.
 */
export const SESSION_CONTEXT_BUDGET_CHARS = 2_000;

/** Maximum key length. Keys go into tag attributes, so the limit is kept short. */
const MAX_KEY_LENGTH = 40;

/**
 * Why a set was refused. A reason and the values behind it, not a sentence: the gateway handler words
 * it in the display language, so this layer stays unaware of language.
 */
export type SetSessionContextFailure =
  | { ok: false; reason: "invalid_key"; maxKeyLength: number }
  | { ok: false; reason: "empty_value" }
  | { ok: false; reason: "budget_exceeded"; budgetChars: number; size: number };

export type SetSessionContextResult = { ok: true; entries: SessionContextEntry[] } | SetSessionContextFailure;

/**
 * Every way a `/context` set can be refused, as the caller of the session executor sees it: the pure
 * failures above plus the one decided outside this file — the session is not the owner's 1:1 session
 * (trust gate, in the executor).
 */
export type SessionContextRefusal =
  | SetSessionContextFailure
  | { ok: false; reason: "not_owner_session" };

/**
 * Key normalization: only lowercase alphanumerics, hyphens, and underscores.
 *
 * The rule keeps the model from seeing arbitrary strings in tag attributes.
 * An empty result means the key is invalid.
 */
export function normalizeContextKey(raw: string): string | undefined {
  const normalized = raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (normalized.length === 0 || normalized.length > MAX_KEY_LENGTH) return undefined;
  return normalized;
}

/** Current total (in characters). Both keys and values go into the prompt, so both are counted. */
export function sessionContextSize(entries: ReadonlyArray<SessionContextEntry>): number {
  return entries.reduce((sum, e) => sum + e.key.length + e.value.length, 0);
}

/**
 * Sets one entry (pure: returns a new array without mutating the input array).
 *
 * An existing key is overwritten. The budget is checked against the **total after the
 * overwrite**. If an edit that shrinks an existing value were rejected for exceeding the
 * budget, the user would have no way out.
 */
export function setSessionContextEntry(
  entries: ReadonlyArray<SessionContextEntry>,
  rawKey: string,
  rawValue: string,
): SetSessionContextResult {
  const budgetChars = SESSION_CONTEXT_BUDGET_CHARS;
  const key = normalizeContextKey(rawKey);
  if (!key) {
    return { ok: false, reason: "invalid_key", maxKeyLength: MAX_KEY_LENGTH };
  }
  const value = rawValue.trim();
  if (value.length === 0) {
    return { ok: false, reason: "empty_value" };
  }

  const next = [...entries.filter((e) => e.key !== key), { key, value }];
  const size = sessionContextSize(next);
  if (size > budgetChars) {
    return { ok: false, reason: "budget_exceeded", budgetChars, size };
  }
  return { ok: true, entries: next };
}

/**
 * Block to include in the system prompt. Returns `undefined` when there are no entries,
 * since an empty block would waste that space on every run.
 *
 * The format follows the `<project_memory>` and `<daily_log>` convention in `assembly.ts`.
 */
export function renderSessionContext(
  entries: ReadonlyArray<SessionContextEntry>,
): string | undefined {
  if (entries.length === 0) return undefined;
  const blocks = entries.map((e) => `<context name="${e.key}">\n${e.value}\n</context>`);
  return blocks.join("\n");
}
