import {
  storeSessionKey,
  DEFAULT_PROJECT_ID,
  type StoreSessionKey,
} from "../../../core/routing/session-key.js";
import { parseProjectSessionKey } from "../../../core/routing/session-key-utils.js";
import type { ChannelDescriptor, ChannelSeat } from "../../../contracts/channels/descriptor.js";
import { BASE_PROMPT_LOCALE } from "../../../core/projects/base-prompt.js";
import { telegramOwnerCommands } from "./commands.js";
import { telegramText } from "./telegram-text.js";

/** First segment of every Telegram session-key rest. */
const TELEGRAM_REST_PREFIX = "tg";

/** The whole rest of a Telegram session key: `tg:<chatId>` with an optional `:topic:<positive id>`. */
const TELEGRAM_REST_SHAPE = new RegExp(`^${TELEGRAM_REST_PREFIX}:(-?\\d+)(?::topic:([1-9]\\d*))?$`);

/**
 * Thread id of the forum General topic.
 *
 * Sends omit `message_thread_id` — Telegram rejects a send to General that carries it. This repository
 * cannot verify that on a real forum; a real forum run checks it (TC-TG-07, which also asks in General).
 * The session key includes it, because General is an independent topic and conversations should diverge.
 */
export const TELEGRAM_GENERAL_TOPIC_ID = 1;

/**
 * Whether this message belongs to a forum topic.
 *
 * ⚠️ **Do not rely on `message_thread_id` alone.** Per the official Telegram definition, that field is
 * "message thread **or** forum topic", so it is also set on **reply threads in ordinary supergroups.**
 * Splitting sessions by it alone would fragment every ordinary reply chain into separate conversations.
 * `is_topic_message` ("True, if the message is sent to a topic in a forum supergroup") is the only
 * signal that confirms the message is in a forum topic.
 */
export function detectForumTopicId(input: {
  isTopicMessage?: boolean | undefined;
  messageThreadId?: number | undefined;
}): number | undefined {
  if (input.isTopicMessage !== true) return undefined;
  const id = input.messageThreadId;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return undefined;
  return id;
}

/**
 * Maps a Telegram chat (plus topic) to a project session key.
 *
 * The caller resolves projectId from the chat binding (lastProject) and passes it in. If it is
 * absent, the session belongs to the default project for quick creation (D7·D18).
 *
 * **Without topicId, the string is exactly the same as before**, so the existing conversation
 * history of non-forum chats (DMs, ordinary groups) is not broken.
 */
export function chatIdToSessionKey(
  chatId: number | string,
  projectId: string = DEFAULT_PROJECT_ID,
  topicId?: number | undefined,
): StoreSessionKey {
  const rest =
    topicId === undefined
      ? `${TELEGRAM_REST_PREFIX}:${chatId}`
      : `${TELEGRAM_REST_PREFIX}:${chatId}:topic:${topicId}`;
  return storeSessionKey({ projectId, rest });
}

/** Telegram delivery target restored from a session key. */
export type TelegramTarget = {
  chatId: number;
  topicId?: number;
};

/**
 * Restores the delivery target from a session key.
 *
 * Why it is needed: some paths, such as bash approval, reach the adapter with only a `sessionKey`,
 * not a `ChannelContext`. **The session key already carries the routing information**, so restoring
 * it here avoids extending `ChannelContext` and touching other channels.
 *
 * This parser lives in the same file as the key builder: if two places know the format, only one
 * gets changed. It reads exactly the two rest shapes `chatIdToSessionKey` writes — `tg:<chatId>` and
 * `tg:<chatId>:topic:<topicId>` — and nothing else. A `tg` segment elsewhere in the key (a project named
 * `tg`, a rest a WS client chose) is not Telegram's: this verdict is also channel ownership, the daily-log
 * label and the delivery-channel inference (`telegramDescriptor`), so a looser match would claim those keys.
 */
export function parseTelegramTarget(sessionKey: string): TelegramTarget | undefined {
  const rest = parseProjectSessionKey(sessionKey)?.rest;
  if (rest === undefined) return undefined;
  const match = TELEGRAM_REST_SHAPE.exec(rest);
  if (!match) return undefined;
  const chatId = Number(match[1]);
  return match[2] === undefined ? { chatId } : { chatId, topicId: Number(match[2]) };
}

/**
 * Key of the map that holds conversation state (pending approvals and so on).
 *
 * Sessions split per topic, so conversation state must use the same boundary. Keying by chatId alone lets
 * **a "yes" in topic B approve a workspace-escape request made in topic A** — a security boundary.
 */
export function telegramConversationKey(chatId: number, topicId?: number | undefined): string {
  return topicId === undefined ? `${chatId}` : `${chatId}:topic:${topicId}`;
}

const BINDING_PREFIX = "telegram:dm:";

/**
 * A chat's project-binding key (`registry.json` `lastProject`).
 *
 * Without topicId it is the room key, the exact string it always was, so existing bindings keep working.
 * With topicId it is that topic's own key: in the owner's 1:1 chat with topic mode on, each topic is one
 * project's window (`project-topics.ts` decides when a topic key is used). Groups and forum groups keep
 * the room key, so every topic of a group shares one binding.
 */
export function telegramBindingKey(chatId: number, topicId?: number | undefined): string {
  return topicId === undefined ? `${BINDING_PREFIX}${chatId}` : `${BINDING_PREFIX}${chatId}:topic:${topicId}`;
}

/** Reverses `telegramBindingKey`. Anything that is not exactly one of its two shapes gives undefined. */
export function parseTelegramBindingKey(bindingKey: string): TelegramTarget | undefined {
  if (!bindingKey.startsWith(BINDING_PREFIX)) return undefined;
  const match = /^(-?\d+)(?::topic:([1-9]\d*))?$/.exec(bindingKey.slice(BINDING_PREFIX.length));
  if (!match) return undefined;
  const chatId = Number(match[1]);
  return match[2] === undefined ? { chatId } : { chatId, topicId: Number(match[2]) };
}

/** Whether a project-binding key is a Telegram chat's — the prefix `telegramBindingKey` writes. */
export function isTelegramBindingKey(bindingKey: string): boolean {
  return bindingKey.startsWith(BINDING_PREFIX);
}

/**
 * Telegram's channel descriptor. It sits in the file that builds the keys so the shape is known in one place.
 * Ownership is `parseTelegramTarget`'s verdict — the same function the adapter uses to route a reply, and the
 * one the daily-log label and the delivery-channel inference read through `ownsSessionKey`.
 */
export const telegramDescriptor: ChannelDescriptor = {
  channelType: "telegram",
  label: "telegram",
  conversationLabel: "Telegram",
  // Tables go out as rich messages (`rich-message.ts`); one Telegram does not take is flattened into list lines
  // (`markdown-html.ts`), so turning this off only stops the model from writing them.
  drawsTables: true,
  ownerCommands: telegramOwnerCommands(telegramText(BASE_PROMPT_LOCALE).commands),
  ownsSessionKey: (sessionKey) => parseTelegramTarget(sessionKey) !== undefined,
  isBindingKey: isTelegramBindingKey,
  classifySeat: classifyTelegramSeat,
};

/**
 * A Telegram seat from its key: the owner's 1:1 chat (`chatId === ownerId` — a private chat's id is its user's id)
 * is the owner's own; a topic in it is too, but keeps its own conversation (pinned). Groups and other people's
 * chats are not the owner's.
 */
function classifyTelegramSeat(sessionKey: string, ownerId: number | undefined): ChannelSeat | undefined {
  const target = parseTelegramTarget(sessionKey);
  if (!target) return undefined;
  return { owner: ownerId !== undefined && target.chatId === ownerId, pinned: target.topicId !== undefined };
}
