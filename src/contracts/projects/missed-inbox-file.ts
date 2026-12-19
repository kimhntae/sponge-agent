/**
 * contracts/projects/missed-inbox-file.ts
 *
 * How the missed-notification inbox reads its file on disk (`missed-notifications.json` and its taken file) — the
 * shape of `contracts/gateway/missed-notifications.ts` under the newer-file rule (`contracts/persisted-format.ts`,
 * T-1542). Kept apart from that file: it is part of the Gateway wire contract, and how a store reads its file is not.
 *
 * The file has a format `version` the wire shape does not (T-1627): read, not written — a file without it is
 * version 1. A build that widens a value (a new notification `kind`) writes a higher one, which this build keeps
 * read-only as a newer file instead of moving the whole inbox aside as broken. The version is read off here, so
 * what the store hands on is the inbox batch alone.
 *
 * ## Files kept with an item (T-1914)
 *
 * A scheduled result can carry files (`send_file`, T-1863). When the result is held instead of shown, the inbox
 * keeps the **paths** of those files with its item — never a copy — so whoever shows the item later can send them
 * if they are still there, or say why not. So an inbox item is the wire item plus an optional `files` field, and
 * that field never reaches the wire: the CLI checks the whole `session.init` answer, so one unknown field in a
 * missed item would make an older window drop the answer entirely. The Gateway takes `files` off before answering
 * (`adapters/gateway/handlers/session-init-handler.ts`).
 *
 * ## How an item's text is read (T-2014)
 *
 * `format: "markdown"` marks a text the model wrote (a finished scheduled run's result, the rest of a reply). Whoever
 * puts the item in says so; `kind` cannot tell, as a `cronResult` may be sponge's own failure notice and a `notice`
 * the rest of the model's reply. Absent means plain: items kept before the field existed show every character as it
 * is, rather than lose a `*` from a notice. Like `files`, it never reaches the wire.
 *
 * The format version stays 1: an item without `files` or `format` reads as before, and a build older than this one reads an
 * item with either as an unknown field inside an item — a newer file, left alone, not moved aside.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { MissedNotificationSchema, MissedNotificationsSchema } from "../gateway/missed-notifications.js";
import type { ParseResult } from "../parse.js";
import { persistedFormatWith } from "../persisted-format.js";

/** A file kept with a held item: the fields of `OutgoingFile` (`contracts/channels/file-send.ts`), the path real. */
export const HeldFileSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    kind: Type.Union([Type.Literal("photo"), Type.Literal("document")]),
    caption: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type HeldFile = Static<typeof HeldFileSchema>;

/** An inbox item: the wire item, plus the files its result carried and the mark of a Markdown text (see the header). */
export const InboxItemSchema = Type.Object(
  {
    ...MissedNotificationSchema.properties,
    files: Type.Optional(Type.Array(HeldFileSchema, { minItems: 1 })),
    format: Type.Optional(Type.Literal("markdown")),
  },
  { additionalProperties: false },
);
export type InboxItem = Static<typeof InboxItemSchema>;

/** A batch of inbox items — the wire batch with `items` as inbox items. */
export const InboxBatchSchema = Type.Object(
  { ...MissedNotificationsSchema.properties, items: Type.Array(InboxItemSchema) },
  { additionalProperties: false },
);
export type InboxBatch = Static<typeof InboxBatchSchema>;

export const MissedInboxFileSchema = Type.Object(
  { version: Type.Optional(Type.Literal(1)), ...InboxBatchSchema.properties },
  { additionalProperties: false },
);

function parseMissedInboxFile(raw: unknown): ParseResult<InboxBatch> {
  if (!Value.Check(MissedInboxFileSchema, raw)) {
    return { ok: false, issues: [...Value.Errors(MissedInboxFileSchema, raw)].map((e) => ({ path: e.path, message: e.message })) };
  }
  const { version: _version, ...inbox } = raw;
  return { ok: true, value: inbox };
}

export const missedNotificationsFormat = persistedFormatWith(MissedInboxFileSchema, parseMissedInboxFile);
