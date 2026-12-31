/**
 * adapters/channels/telegram/owner-command-parts.ts
 *
 * What the owner commands (`owner-command-handler.ts`), the topic-mode project flow (`topic-project-flow.ts`)
 * and the skill draft buttons (`skill-draft-buttons.ts`) share: where a command or button belongs, how a run
 * is started from a command, the `/project` picker keyboard, and the trust a button press gets. Kept apart so
 * the flows do not import the handler that owns them.
 */
import type { TurnAttached } from "./held-turns.js";
import { InlineKeyboard, type Api } from "grammy";
import type { OwnerCommandCaller } from "../../../contracts/commands/owner-commands.js";
import { resolveSessionTrust } from "../../../core/routing/session-trust.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { chatIdToSessionKey, telegramBindingKey } from "./session-key.js";
import type { PendingPrompts } from "./pending-prompts.js";
import { removeButtons } from "./remove-buttons.js";

/**
 * The "new project" button at the bottom of a held topic's picker (T-943): `prj:new:<token>`. One press per picker;
 * it spends the held message. Like every picker button its token keeps the chat and topic it was shown in.
 */
export const PROJECT_NEW_CALLBACK = /^prj:new:([0-9a-f]{16})$/;

/** The chat and topic a button or a wait belongs to: answers go there, and a deleted topic drops it. */
export type PromptPlace = { readonly chatId: number; readonly topicId: number | undefined };

/**
 * What a `/project` picker token stands for, in the one registry every picker shares: a project and the binding
 * the pick acts on (as when the picker was shown), or the "new project" button of a held topic's picker.
 */
export type ProjectPickButton =
  | (PromptPlace & { readonly kind: "project"; readonly name: string; readonly bindingKey: string })
  | (PromptPlace & { readonly kind: "new" });

/** Where an owner command came from and where its answer goes. */
export type OwnerCommandContext = {
  readonly chatId: number;
  readonly sessionKey: string;
  readonly caller: OwnerCommandCaller;
  readonly isDirect: boolean;
  readonly topicId: number | undefined;
  /** Whether the sender is the verified owner, for a run this command starts (a new project's first run). */
  readonly ownerVerified: boolean;
};

/**
 * Starts an agent run in a chat as if `message` had arrived there: the same path, trust and rendering as
 * an ordinary message (the adapter owns it). Used for the first run of a new project.
 */
export type StartTelegramRun = (run: {
  readonly chatId: number;
  readonly topicId: number | undefined;
  readonly sessionKey: string;
  readonly message: string;
  readonly ownerVerified: boolean;
  readonly isDirect: boolean;
} & (OwnerMessageOfRun | NoMessageOfRun)) => void;

/** The owner's message a run answers (a held topic message, or the one that bound the topic). */
type OwnerMessageOfRun = {
  /** Reactions target it. */
  readonly incomingMessageId: number | undefined;
  readonly attached: TurnAttached | undefined;
  /** Required, so a path that runs a message cannot forget that it was forwarded. */
  readonly forwarded: boolean;
};

/** A run no message started: a new project's first run. */
type NoMessageOfRun = { readonly [K in keyof OwnerMessageOfRun]?: undefined };

/**
 * The `/project` picker (`prj:use:<token>` — `PROJECT_USE_CALLBACK`): one button per project, the current one marked; `newLabel` adds the "new project" button
 * last. Each button's token keeps the project and where the picker is (`place`).
 */
export function projectKeyboard(
  pickButtons: PendingPrompts<ProjectPickButton>,
  projects: readonly string[],
  current: string | undefined,
  place: PromptPlace & { readonly bindingKey: string },
  newLabel?: string,
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const projectName of projects) {
    const token = pickButtons.open({ ...place, kind: "project", name: projectName });
    keyboard.text(projectName === current ? `→ ${projectName}` : projectName, `prj:use:${token}`).row();
  }
  if (newLabel !== undefined) {
    const token = pickButtons.open({ kind: "new", chatId: place.chatId, topicId: place.topicId });
    keyboard.text(newLabel, `prj:new:${token}`);
  }
  return keyboard;
}

/** Removes a picker's buttons. The choice already happened, so a failure only leaves stale buttons. */
export async function closePicker(
  api: Api,
  logger: StructuredLogger | undefined,
  chatId: number,
  pickerMessageId: number | undefined,
): Promise<void> {
  if (pickerMessageId === undefined) return;
  await removeButtons(api, chatId, pickerMessageId, logger, "telegram.project.picker_close_failed");
}

/** The caller of a command arriving as a callback (a button press): the same trust a message would get. */
export function buttonCaller(
  resolveProject: ((channelKey: string) => string | undefined) | undefined,
  chatId: number,
  ownerVerified: boolean,
  isDirect: boolean,
): OwnerCommandCaller {
  const sessionKey = chatIdToSessionKey(chatId, resolveProject?.(telegramBindingKey(chatId)));
  return channelCaller(ownerVerified, isDirect, sessionKey);
}

/**
 * The caller of a message or press in a Telegram chat, for the access rules (`authorizeOwnerCommand`): the
 * trust the server judges for that chat plus the owner check itself, which `stop` and `model.default` read.
 */
export function channelCaller(ownerVerified: boolean, isDirect: boolean, sessionKey: string): OwnerCommandCaller {
  return {
    source: "channel-message",
    trust: resolveSessionTrust({ ownerVerified, isDirect, sessionKey, isRegisteredCron: false }),
    ownerVerified,
  };
}
