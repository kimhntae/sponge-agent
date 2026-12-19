/**
 * core/routing/chat-admission.ts
 *
 * Chat admission decision. Pure function, no IO.
 *
 * **This module answers only whether a session is created in this chat.** What the created session
 * may do is a question for `session-trust.ts`. Combining the two would express blocking as "the
 * narrowest permission", so "responding with narrow permission" and "not responding" would not be
 * distinguishable.
 *
 * | Chat | Decision |
 * |---|---|
 * | owner 1:1 DM | admitted (`owner-dm`), regardless of list |
 * | chat ID in allowlist | admitted (`allowlist`), groups and others' DMs |
 * | everything else | blocked |
 *
 * Why the default is block: without an allowlist, anyone who finds the bot could trigger a run
 * with the owner's key. The allowlist's only source is `channels.telegram.allowedChatIds` in
 * `sponge.config.json`, and no path widens it at runtime.
 *
 * The decision inputs must **always be filled on the server side** (same principle as
 * `resolveSessionTrust`).
 */

export interface ChatAdmissionInput {
  /** Whether the owner was verified on the server side. */
  readonly ownerVerified: boolean;
  /** Whether this is a one-to-one conversation. */
  readonly isDirect: boolean;
  /** Chat ID provided by the channel. Without it, there is nowhere to send a reply. */
  readonly chatId: number | undefined;
  /** Allowed chat IDs. Omitting it is the same as an empty list. */
  readonly allowedChatIds?: ReadonlySet<number> | undefined;
}

export type ChatAdmission =
  | { readonly admitted: true; readonly via: "owner-dm" | "allowlist" }
  | { readonly admitted: false };

const BLOCKED: ChatAdmission = { admitted: false };

/**
 * Decides whether to accept input from this chat. Blocks when information is insufficient.
 *
 * ⚠️ **The order of the conditions is the priority.** The `chatId` check comes before the owner
 * check: even an owner cannot get a notice or a reply for input that arrives without a chat ID.
 */
export function resolveChatAdmission(input: ChatAdmissionInput): ChatAdmission {
  // Treats `0` as a valid value; falsy checks are not used.
  if (typeof input.chatId !== "number" || !Number.isSafeInteger(input.chatId)) return BLOCKED;
  if (input.ownerVerified === true && input.isDirect === true) {
    return { admitted: true, via: "owner-dm" };
  }
  if (input.allowedChatIds?.has(input.chatId) === true) {
    return { admitted: true, via: "allowlist" };
  }
  return BLOCKED;
}
