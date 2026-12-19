/**
 * contracts/sessions/session-store-file.ts
 *
 * The per-project session store file (`state/projects/<id>/sessions.json`): a map from store session key
 * (a channel seat) to one entry — which conversation that seat shows. The conversation's own record is in
 * `conversations.json` (`conversation-list-file.ts`).
 * The file is read back on every start and can be edited by hand, so it is external input.
 *
 * `parseSessionStoreFile` keeps the entries that fit the schema and names the keys it rejected, so the
 * reader can back the original file up before a later write drops them. Unknown extra fields on an
 * entry pass through untouched: a newer sponge may have written them, and so did older builds (the
 * per-seat conversation fields from before `conversations.json`) — they are neither read nor dropped.
 *
 * The file's version is `$version` (T-1737): read, not written — absent means 1.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { isRecord } from "../parse.js";
import { newerFormatOf, RESERVED_VERSION_KEY, type NewerFormat } from "../persisted-format.js";

export const SessionEntrySchema = Type.Object({
  /** The conversation this seat shows now — a key of the project's `conversations.json`. */
  sessionId: Type.String(),
  updatedAt: Type.Number(),
  createdAt: Type.Optional(Type.Number()),
  /**
   * Epoch ms when this seat last attached to a conversation or added a turn. A seat follows a newer owner
   * conversation only when that one was written after this (`core/sessions/conversation-list.ts`).
   */
  seenAt: Type.Optional(Type.Number()),
  sessionFile: Type.Optional(Type.String()),
});

export type SessionEntry = Static<typeof SessionEntrySchema>;

export type ParsedSessionStoreFile = {
  readonly entries: Record<string, SessionEntry>;
  /** Keys whose value did not fit `SessionEntrySchema`; they are left out of `entries`. */
  readonly rejectedKeys: readonly string[];
  /** Set when a newer build wrote the file (a higher `$version`); `entries` is then empty. */
  readonly newer?: NewerFormat;
};

/**
 * The file's version marker. The top level is a map of seats, so it is `$version` (`RESERVED_VERSION_KEY` in
 * `contracts/persisted-format.ts`, T-1737). The envelope is open: every other key is a seat, checked one by one.
 */
export const SessionStoreEnvelopeSchema = Type.Object({ [RESERVED_VERSION_KEY]: Type.Optional(Type.Literal(1)) });

/**
 * The entries of a store file's JSON, or null when the value is not a map at all or its version marker is not a
 * version (the file is corrupt). A file of a higher version is `newer` (T-1737, `contracts/persisted-format.ts`) with
 * no entries: its seats are not judged by this build's schema, and the store never writes it. An older file not moved
 * forward (T-1732) is read the same way.
 */
export function parseSessionStoreFile(value: unknown): ParsedSessionStoreFile | null {
  if (!isRecord(value)) return null;
  const newer = newerFormatOf(SessionStoreEnvelopeSchema, value);
  if (newer !== undefined && newer.kind !== "fields") return { entries: {}, rejectedKeys: [], newer };
  if (!Value.Check(SessionStoreEnvelopeSchema, value)) return null;
  const entries: Record<string, SessionEntry> = {};
  const rejectedKeys: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (key === RESERVED_VERSION_KEY) continue;
    if (Value.Check(SessionEntrySchema, item)) entries[key] = item;
    else rejectedKeys.push(key);
  }
  return { entries, rejectedKeys };
}
