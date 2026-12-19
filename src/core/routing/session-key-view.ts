/**
 * core/routing/session-key-view.ts
 *
 * Reads a store key (`StoreSessionKey`) once: its project, its rest, and its kind. Code that already holds
 * a store key uses this instead of re-parsing the string with `projectIdOfSessionKey` or
 * `parseProjectSessionKey`, which stay for plain strings (contracts input). A plain string asks its kind
 * with `sessionKindOf`.
 *
 * The view names the key; it is not a trust decision. Whether a cron key belongs to a registered job is
 * still decided with a registry lookup (`session-trust.ts`).
 */
import { MAIN_SESSION_REST, normalizeStoreSessionKey, type StoreSessionKey } from "./session-key.js";
import { parseProjectSessionKey } from "./session-key-utils.js";
import { restKind, type PrefixedSessionKind } from "./session-kind.js";

/** What a store key is: `main` for a project's main session, a prefixed kind, or `other`. */
export type SessionKeyKind = "main" | PrefixedSessionKind | "other";

export type SessionKeyView = {
  readonly key: StoreSessionKey;
  readonly projectId: string;
  readonly rest: string;
  readonly kind: SessionKeyKind;
};

/**
 * Read a store key once. The key is canonical (only `storeSessionKey` makes one), so its projectId
 * is already normalized and is not normalized again. A key that does not parse breaks that invariant and
 * throws instead of quietly falling back to the default project.
 */
export function describeSessionKey(key: StoreSessionKey): SessionKeyView {
  const parsed = parseProjectSessionKey(key);
  if (parsed === null) throw new Error(`not a store session key: ${JSON.stringify(key)}`);
  const kind = restKind(parsed.rest) ?? (parsed.rest === MAIN_SESSION_REST ? "main" : "other");
  return { key, projectId: parsed.projectId, rest: parsed.rest, kind };
}

/**
 * The kind of a key that arrives as a plain string (a client-chosen or event-carried key). It is
 * normalized into a store key first, which can only make a key match more kinds, never fewer, so a
 * kind check on it never widens trust.
 */
export function sessionKindOf(sessionKey: string): SessionKeyKind {
  return describeSessionKey(normalizeStoreSessionKey(sessionKey)).kind;
}
