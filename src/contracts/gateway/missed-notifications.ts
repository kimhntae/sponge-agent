/**
 * contracts/gateway/missed-notifications.ts
 *
 * Missed out-of-band notifications. With no CLI window to receive them, they queue in the project inbox
 * until the next `session.init` response returns them. Three kinds: cron results (`cronResult`), security
 * alerts (`securityAlert`) and notices sponge tells the owner from code (`notice` — maintenance, T-235).
 * The kind is what a reader of the inbox shows; the live event an open window receives is
 * `missedKindLiveEvent` — a notice still goes out as a cron result event, so the CLI's live protocol and older
 * windows are unchanged. Adding a kind only widens the union: files written before it still pass.
 *
 * A batch can also carry `damage`: the inbox itself was found broken (moved aside) or could not be read, so
 * notifications in it may be gone without a trace (T-1317). It rides in the same batch as the items so the
 * same two-step delivery keeps it until it was shown — the inbox is where notices go when nobody is there to
 * receive them, so news about the inbox has to travel the same way. The field is optional and left out when
 * empty: files and responses without it are unchanged.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { SECURITY_ALERT_EVENT } from "./security-alert.js";

/** Per-project retention cap; when exceeded, the oldest items are dropped and counted in `dropped`. */
export const MISSED_INBOX_MAX_ITEMS = 20;

export const MissedNotificationSchema = Type.Object(
  {
    kind: Type.Union([Type.Literal("cronResult"), Type.Literal("securityAlert"), Type.Literal("notice")]),
    sessionKey: Type.String({ minLength: 1 }),
    text: Type.String(),
    /** Time the notification occurred (epoch ms). */
    ts: Type.Number(),
  },
  { additionalProperties: false },
);
export type MissedNotification = Static<typeof MissedNotificationSchema>;
export type MissedNotificationKind = MissedNotification["kind"];

/**
 * What differs by kind, in one table (T-1227) — a new kind is a new row, not a new comparison in each reader.
 *  - `holdable`: may be kept for its project instead of being shown. A kind that is not must reach a person now:
 *    a room on another project still shows it, and with no room at all it goes to the owner.
 *  - `liveEvent`: the WS event an open window receives (a notice still goes out as a cron result event, so the
 *    CLI's live protocol and older windows are unchanged).
 *  - `cliLevel`: how the CLI start screen shows a kept item.
 *  - `heldCopy`: which one-line held notice a room gets when the item is kept (`null` — never held).
 */
export const NOTICE_KIND_POLICY = {
  cronResult: { holdable: true, liveEvent: "cronResult", cliLevel: "info", heldCopy: "result" },
  securityAlert: { holdable: false, liveEvent: SECURITY_ALERT_EVENT, cliLevel: "warning", heldCopy: null },
  notice: { holdable: true, liveEvent: "cronResult", cliLevel: "info", heldCopy: "notice" },
} as const satisfies Record<
  MissedNotificationKind,
  {
    holdable: boolean;
    liveEvent: "cronResult" | typeof SECURITY_ALERT_EVENT;
    cliLevel: "info" | "warning";
    heldCopy: "result" | "notice" | null;
  }
>;

/** The held-notice wording of a kind that can be held. */
export type HeldNoticeCopy = NonNullable<(typeof NOTICE_KIND_POLICY)[MissedNotificationKind]["heldCopy"]>;

/** The WS event an open window receives for a notification of this kind. */
export function missedKindLiveEvent(kind: MissedNotificationKind): "cronResult" | typeof SECURITY_ALERT_EVENT {
  return NOTICE_KIND_POLICY[kind].liveEvent;
}

/**
 * One finding about the inbox itself. `corrupt`: a broken inbox (or its taken copy) was moved aside to
 * `backupPath`; `lost` is how many notifications it held, when that could still be counted (otherwise the
 * owner reads "some"). It is not `dropped`, which counts items pushed out over the cap. `unreadable`: the file
 * could not be read at all; it stays where it is, and the finding is reported once per gateway start.
 */
export const MissedDamageSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("corrupt"),
      ts: Type.Number(),
      backupPath: Type.String({ minLength: 1 }),
      lost: Type.Optional(Type.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
  Type.Object({ kind: Type.Literal("unreadable"), ts: Type.Number() }, { additionalProperties: false }),
]);
export type MissedDamage = Static<typeof MissedDamageSchema>;

export const MissedNotificationsSchema = Type.Object(
  {
    items: Type.Array(MissedNotificationSchema),
    /** Cumulative count of items dropped over the cap. */
    dropped: Type.Integer({ minimum: 0 }),
    /** Findings about the inbox file itself, oldest first; absent when there are none. */
    damage: Type.Optional(Type.Array(MissedDamageSchema)),
  },
  { additionalProperties: false },
);
export type MissedNotifications = Static<typeof MissedNotificationsSchema>;

/**
 * Returns `undefined` on validation failure instead of throwing. A damaged inbox file or an old/new
 * version mix would kill the session; losing a batch of notifications is the lesser harm (fail-soft).
 */
export function parseMissedNotifications(raw: unknown): MissedNotifications | undefined {
  return Value.Check(MissedNotificationsSchema, raw) ? raw : undefined;
}
