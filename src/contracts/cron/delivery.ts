/**
 * contracts/cron/delivery.ts
 *
 * Contract for sending cron run results back to the **channel that created the job**.
 *
 * Why it is needed: a cron run is submitted by the scheduler, not by any channel.
 * So the Telegram adapter ignored runs it had not submitted itself (zero results), and the
 * WS gateway fell back to `broadcast` for unregistered runs, sending them to **every connected client**.
 * Both are opposite symptoms of the same gap: nobody knew who should receive the result.
 *
 * The delivery address is the **origin session key** as-is; no per-channel address type is created.
 * This repo already uses session keys as routing carriers (`parseTelegramTarget`
 * restores chatId and topicId from a Telegram key), so following the same convention is consistent.
 *
 * `app` knows only this port interface, and per-channel implementations and assembly are handled
 * by `entrypoints/gateway`. New channels must leave `app` and `core` unchanged (channel extensibility).
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { OutgoingFile } from "../channels/file-send.js";
import type { TextFormat } from "../channels/text-format.js";
import type { MissedNotificationKind } from "../gateway/missed-notifications.js";

export const CronDeliveryTargetSchema = Type.Object(
  {
    /** Origin channel. Same union as `ChannelType` in `contracts/channels/chat-type.ts`. */
    channelType: Type.Union([Type.Literal("telegram"), Type.Literal("cli")]),
    /** Key of the session that created the job. The per-channel delivery target is restored from this. */
    sessionKey: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

export type CronDeliveryTarget = Static<typeof CronDeliveryTargetSchema>;

/**
 * Where a notice that is not a run's answer goes (T-1227):
 *  - `origin`: the conversation that made it (a cron result, a security alert, a missed-run notice);
 *  - `owner`: the owner, about one project (a system job warning, a structure proposal, a settings-file job's
 *    notice) — every surface attached now is tried, a per-project conversation (a topic) first.
 */
export type NoticeAddress =
  | { readonly kind: "origin"; readonly target: CronDeliveryTarget }
  | {
      readonly kind: "owner";
      readonly projectId: string;
      /**
       * Owner surfaces not to try, by name (`cli` or a channel name). For a notice about that surface itself —
       * a channel that stopped receiving (T-1550) is no place to count the notice as read. Absent: every surface.
       */
      readonly skipSurfaces?: readonly string[];
    };

/**
 * How one delivery ended. `landedKeys` are the session keys of the conversations the text itself was posted
 * into — where the user would answer it; the caller records the text there (T-229, T-232). It can be empty when a
 * surface delivered without naming its conversation. `held`: kept in the project inbox only (a room may have got
 * a one-line held notice). `lost`: nowhere — the delivery has already logged it.
 */
export type DeliveryOutcome =
  | { readonly status: "delivered"; readonly landedKeys: readonly string[] }
  | { readonly status: "held" }
  | { readonly status: "lost"; readonly reason: string };

/**
 * The one delivery of a notice. **It never rejects**: the inbox fallback, keeping a text at most once, and the
 * loss log all happen inside it, once, so no caller writes a fallback of its own.
 */
export type NoticeDelivery = (notice: {
  readonly address: NoticeAddress;
  readonly text: string;
  readonly kind: MissedNotificationKind;
  /**
   * Files that go with the text (a scheduled result's `send_file`, T-1914). Only kept: when the text is held, the
   * inbox item keeps their paths so whoever shows it later can send them. A delivered text's files are the caller's
   * to send — they go to the conversation it landed in. Absent or empty: none.
   */
  readonly files?: readonly OutgoingFile[];
  /** How the text is read when the inbox keeps it (T-2014). Absent: plain — a notice is sponge's own sentence. */
  readonly format?: TextFormat;
}) => Promise<DeliveryOutcome>;

/**
 * Port for delivering cron results — `NoticeDelivery` at an `origin` address with the cron result kind.
 *
 * A delivery failure must not kill an in-progress run or the runtime (NFR): the port **never rejects**. A text
 * that reached neither a conversation nor the inbox comes back as `lost` (T-850's fallback is inside the port).
 * The landed key is decided at delivery time and can differ from `target.sessionKey` (a deleted topic is routed
 * again as its room; another project's result goes to that project's topic).
 */
export interface CronDeliveryPort {
  /**
   * `files`: the run's files, kept with the item when the text is held (`NoticeDelivery`'s `files`). `format`: absent
   * means the run's own answer, so Markdown; `plain` when sponge wrote the body (the run did not finish).
   */
  deliver(
    target: CronDeliveryTarget,
    text: string,
    files?: readonly OutgoingFile[],
    format?: TextFormat,
  ): Promise<DeliveryOutcome>;
}

/**
 * Payload that the Gateway broadcasts as a `cronResult` WS event when delivering to a CLI/WS target
 * (`cronDeliveryPort` in `entrypoints/gateway/assembly/out-of-band.ts`). Unlike `CronDeliveryTarget`, the
 * `channelType` is not included, since it has already been consumed.
 */
export const CronResultPayloadSchema = Type.Object(
  {
    sessionKey: Type.String({ minLength: 1 }),
    text: Type.String(),
  },
  { additionalProperties: false },
);
export type CronResultPayload = Static<typeof CronResultPayloadSchema>;

/** Validates fail-soft so a new server with an old CLI does not crash (same as `cronActivity`). */
export function parseCronResultPayload(raw: unknown): CronResultPayload | undefined {
  return Value.Check(CronResultPayloadSchema, raw) ? raw : undefined;
}
