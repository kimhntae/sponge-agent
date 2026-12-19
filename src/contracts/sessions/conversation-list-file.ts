/**
 * contracts/sessions/conversation-list-file.ts
 *
 * The per-project conversation list (`state/projects/<id>/conversations.json`): one item per conversation
 * (`sessionId`, one jsonl), whichever channel seat started or continues it. `sessions.json` keeps only the
 * seats and which conversation each one shows; what belongs to the conversation itself (stats, name,
 * when it was closed, where the daily log is cut) lives here, so two seats that show one conversation
 * read and write the same record.
 *
 * The file is read back on every start and can be edited by hand, so it is external input: items are
 * checked one by one, so one bad item never costs the whole list. An item that does not fit — a value a newer
 * build added (a new `kind`) or a hand edit — is not used here but **stays in the file** as it is (`kept`):
 * every write puts it back, so going back to the build that wrote it brings the conversation back (T-1627,
 * `contracts/persisted-format.ts`). Unknown extra fields pass through, as in `sessions.json`.
 *
 * A file a newer build wrote is `newer` (T-1542, `contracts/persisted-format.ts`) and is never written over: the
 * envelope (`version`, `conversations`) is judged by the shared rule, so a higher `version` and an unknown
 * top-level field (T-1628) both count — this build's serializer writes only the two fields it knows, so writing
 * would drop the newer build's data. With a higher version no item is used; with only unknown top-level fields
 * the known conversations are still read (the known view). Unknown fields inside an item or its `usage` are
 * kept, as above. A file without `version` (none was ever written without it, but a hand edit may drop it)
 * reads as version 1.
 *
 * Deleting this file goes back to the old behavior: the next start builds it again from `sessions.json`,
 * which still carries the old per-seat fields.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { isRecord } from "../parse.js";
import { newerFormatOf, type NewerFormat } from "../persisted-format.js";

export const CONVERSATION_LIST_VERSION = 1;

/**
 * Who the conversation is for. Decided once when the conversation is made, from the seat's trust, and
 * never changed: only `owner-direct` conversations form the owner's list that seats attach to and that
 * `/resume` offers across channels.
 */
export const ConversationKindSchema = Type.Union([
  Type.Literal("owner-direct"),
  Type.Literal("third-party"),
  Type.Literal("cron"),
  Type.Literal("subagent"),
]);
export type ConversationKind = Static<typeof ConversationKindSchema>;

export const ConversationUsageSchema = Type.Object({
  totalRuns: Type.Number(),
  completedRuns: Type.Number(),
  failedRuns: Type.Number(),
  toolCalls: Type.Number(),
  assistantMessages: Type.Number(),
  totalInputTokens: Type.Number(),
  totalOutputTokens: Type.Number(),
  totalCacheReadTokens: Type.Number(),
  totalCacheWriteTokens: Type.Number(),
  lastModel: Type.Optional(Type.String()),
});
export type ConversationUsage = Static<typeof ConversationUsageSchema>;

export const ConversationItemSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  /** Epoch ms. */
  createdAt: Type.Number(),
  /** Epoch ms of the last turn added to the conversation (or its creation). */
  updatedAt: Type.Number(),
  /**
   * The seat that started it: its channel (for display), its session key (for scoping) and whether that
   * seat keeps its own conversation (a Telegram topic, whose screen cannot be redrawn). Pinning holds that
   * seat only: the seat neither follows nor goes back, while other owner seats may still attach to the
   * conversation (work begun in a topic continues in a CLI window).
   */
  origin: Type.Object({
    channel: Type.String(),
    seat: Type.String({ minLength: 1 }),
    pinned: Type.Optional(Type.Boolean()),
  }),
  kind: ConversationKindSchema,
  /** First line the user typed; empty until known. */
  preview: Type.String(),
  /** Set while no seat shows the conversation and it has turns; cleared when it is taken up again. */
  closedAt: Type.Optional(Type.Number()),
  /**
   * Epoch ms of the `/clear` that started this conversation. Daily-log lines before it are not injected,
   * so a conversation cut by `/clear` is not revived from the log. Absent for a conversation that did not
   * start from `/clear` — it sees the whole daily log.
   */
  logCutAt: Type.Optional(Type.Number()),
  lastRunId: Type.Optional(Type.String()),
  usage: ConversationUsageSchema,
  label: Type.Optional(Type.String()),
  tags: Type.Optional(Type.Array(Type.String())),
});
export type ConversationItem = Static<typeof ConversationItemSchema>;

/**
 * The file's top object alone: the two fields this build writes. Items are checked one by one below, not here,
 * so an unknown field this schema reports is a top-level one.
 */
const ConversationListEnvelopeSchema = Type.Object(
  {
    version: Type.Optional(Type.Literal(CONVERSATION_LIST_VERSION)),
    conversations: Type.Record(Type.String(), Type.Unknown()),
  },
  { additionalProperties: false },
);

export type ParsedConversationListFile = {
  readonly entries: Record<string, ConversationItem>;
  /** Ids whose item did not fit (or whose key did not match its `sessionId`); left out of `entries`. */
  readonly rejectedKeys: readonly string[];
  /**
   * Those items as they are in the file, by key — written back unchanged by `serializeConversationListFile`.
   * Present only when there are some and the file is not `newer`.
   */
  readonly kept?: Readonly<Record<string, unknown>>;
  /**
   * Set when a newer build wrote the file, or it is an older one not moved forward (T-1732); it must not be written
   * over. `entries` is empty unless only top-level fields are unknown, when it holds the known conversations.
   */
  readonly newer?: NewerFormat;
};

/** The items of the file's JSON, or null when the value is not this file at all (it is corrupt). */
export function parseConversationListFile(value: unknown): ParsedConversationListFile | null {
  if (!isRecord(value)) return null;
  const newer = newerFormatOf(ConversationListEnvelopeSchema, value);
  if (newer !== undefined && newer.kind !== "fields") return { entries: {}, rejectedKeys: [], newer };
  if (!isRecord(value.conversations)) return null;
  const entries: Record<string, ConversationItem> = {};
  const rejectedKeys: string[] = [];
  const kept: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value.conversations)) {
    if (Value.Check(ConversationItemSchema, item) && item.sessionId === key) entries[key] = item;
    else {
      rejectedKeys.push(key);
      kept[key] = item;
    }
  }
  return {
    entries,
    rejectedKeys,
    // A newer file is never written, so what it would keep does not matter.
    ...(rejectedKeys.length > 0 && newer === undefined ? { kept } : {}),
    ...(newer !== undefined ? { newer } : {}),
  };
}

/**
 * The file to write: this build's conversations, and the items it could not read (`kept`) as they were. A key in
 * both is this build's — it wrote that conversation since (session ids are not reused, so this is a hand edit).
 */
export function serializeConversationListFile(
  entries: Record<string, ConversationItem>,
  kept: Readonly<Record<string, unknown>> = {},
): unknown {
  return { version: CONVERSATION_LIST_VERSION, conversations: { ...kept, ...entries } };
}

export function emptyConversationUsage(): ConversationUsage {
  return {
    totalRuns: 0,
    completedRuns: 0,
    failedRuns: 0,
    toolCalls: 0,
    assistantMessages: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
  };
}
