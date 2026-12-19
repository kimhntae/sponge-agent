/**
 * contracts/channels/owner-claim.ts
 *
 * The shapes the setup wizard's owner claim takes from outside: what Telegram answers, and the saved channel
 * section. Every reader returns `undefined` for a wrong shape and never throws — a throwing grammY handler makes
 * grammY print the error itself. Unknown fields are allowed: Telegram adds new ones.
 *
 * Who may become the owner is decided in `core/setup/owner-claim.ts`, from these values only.
 */
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { SavedChannelOwner } from "./setup.js";

/** A username that can be shown and put in a link. */
export const USERNAME_PATTERN = "^[A-Za-z0-9_]{1,64}$";

/**
 * Fields that mean the message was not typed by its sender in this chat (forwarded, edited, sent through or on
 * behalf of someone else). Only their presence matters, so their values are not read.
 */
const INDIRECT_MARKERS = [
  "sender_chat",
  "forward_origin",
  "is_automatic_forward",
  "via_bot",
  "edit_date",
  "sender_business_bot",
] as const;

export type IndirectMarker = (typeof INDIRECT_MARKERS)[number];

export interface ClaimMessage {
  readonly chat: { readonly id: number; readonly type: string };
  readonly from: {
    readonly id: number;
    readonly isBot: boolean;
    readonly firstName: string;
    readonly lastName?: string;
    readonly username?: string;
  };
  readonly text: string;
  /** The indirect-message fields that are present. */
  readonly markers: readonly IndirectMarker[];
}

// Group ids are negative, so a group message already fails here; `core` still checks the chat type.
const IdSchema = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const NameSchema = Type.String({ maxLength: 256 });

const ClaimMessageSchema = Type.Object({
  chat: Type.Object({ id: IdSchema, type: Type.String({ maxLength: 32 }) }),
  from: Type.Object({
    id: IdSchema,
    is_bot: Type.Boolean(),
    first_name: NameSchema,
    last_name: Type.Optional(NameSchema),
    username: Type.Optional(NameSchema),
  }),
  text: Type.String({ maxLength: 4096 }),
  sender_chat: Type.Optional(Type.Unknown()),
  forward_origin: Type.Optional(Type.Unknown()),
  is_automatic_forward: Type.Optional(Type.Unknown()),
  via_bot: Type.Optional(Type.Unknown()),
  edit_date: Type.Optional(Type.Unknown()),
  sender_business_bot: Type.Optional(Type.Unknown()),
});

export function parseClaimMessage(input: unknown): ClaimMessage | undefined {
  if (!Value.Check(ClaimMessageSchema, input)) return undefined;
  const { chat, from, text } = input;
  return {
    chat: { id: chat.id, type: chat.type },
    from: {
      id: from.id,
      isBot: from.is_bot,
      firstName: from.first_name,
      ...(from.last_name !== undefined ? { lastName: from.last_name } : {}),
      ...(from.username !== undefined ? { username: from.username } : {}),
    },
    text,
    markers: INDIRECT_MARKERS.filter((marker) => input[marker] !== undefined),
  };
}

const BotInfoSchema = Type.Object({ username: Type.String({ pattern: USERNAME_PATTERN }) });

/** The bot's username from a `getMe` answer. */
export function parseBotUsername(input: unknown): string | undefined {
  return Value.Check(BotInfoSchema, input) ? input.username : undefined;
}

const WebhookInfoSchema = Type.Object({ pending_update_count: Type.Integer({ minimum: 0 }) });

/** The pending update count from a `getWebhookInfo` answer. `undefined` means unknown, never zero. */
export function parsePendingUpdateCount(input: unknown): number | undefined {
  return Value.Check(WebhookInfoSchema, input) ? input.pending_update_count : undefined;
}

const SavedOwnerIdSchema = Type.Object({ ownerId: Type.Number() });
const SavedTokenSchema = Type.Object({ botToken: Type.String({ pattern: "\\S" }) });

/**
 * The owner and token in a saved channel section, whether or not the section is enabled. Field by field: a wrong
 * field counts as missing, and nothing else in the section is looked at.
 */
export function parseSavedChannelOwner(section: unknown): SavedChannelOwner | undefined {
  if (!Value.Check(SavedOwnerIdSchema, section)) return undefined;
  const { ownerId } = section;
  return Value.Check(SavedTokenSchema, section) ? { ownerId, token: section.botToken.trim() } : { ownerId };
}
