/**
 * core/routing/inline-button-policy.ts
 *
 * Decides whether the Telegram interactive lists and questions come with buttons: the `/project` picker (also
 * in topic mode), the `/project delete` pick and yes/no, topic mode's new-project question, the `/resume`
 * list, the model re-pick question and the skill draft's approve/view buttons. The approval window is not
 * one of them: it attaches its buttons without reading this policy (`adapters/channels/telegram/approvals.ts`).
 *
 * Why there is no "which chat" axis: every one of those is shown only to the owner, and where it may appear
 * is already decided by the command's own rules — `/project`, `/resume` and topic mode work only in the
 * owner's 1:1 chat, and the skill draft buttons are offered only there. The model question may appear in an
 * allowed group, but its list goes out as text either way and only the owner's press is accepted, so buttons
 * expose nothing more. A chat axis here would repeat what those rules already know.
 *
 * Which chats get a reply at all is a separate question → `chat-admission.ts`.
 */

import type { InlineButtonPolicy } from "../../contracts/config/wizard-config.js";

export type { InlineButtonPolicy } from "../../contracts/config/wizard-config.js";

/**
 * Policy applied when unset.
 *
 * - `on`  — the lists come with buttons (default)
 * - `off` — no buttons on any of the above (the approval window keeps its own). This declares that the
 *           interactive UI is not used: the `/project` picker sends no list and points to `/project use <name>`,
 *           `/project delete <name>` deletes as typed, a new topic is bound to a free project without a picker
 *           (or, when none is free, asked for a new project's name), `/resume` still lists the conversations
 *           and points to the CLI, a skill draft is announced without its buttons (`/skills approve <name>`
 *           still works), and the model question lists its choices as numbers to type.
 *
 * The config file's old values `dm` and `all` read as `on` → `contracts/config/wizard-config.ts`.
 */
export const DEFAULT_INLINE_BUTTON_POLICY: InlineButtonPolicy = "on";

/** Whether the interactive list may be shown with buttons. Anything but `on` is closed. */
export function allowsInlineButtons(policy: InlineButtonPolicy): boolean {
  return policy === "on";
}
