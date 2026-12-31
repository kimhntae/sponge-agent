/**
 * adapters/channels/telegram/commands.ts
 *
 * The slash commands the owner can type on Telegram — the one list both the command handling and the model-facing
 * conversation line read (T-1403). The adapter answers the conversation commands itself, before any run; the owner
 * command service answers the rest (`owner-command-handler.ts`). The channel descriptor (`session-key.ts`) carries
 * the whole list to the prompt, so a command added here is handled and announced together.
 *
 * Names are as typed, without the slash. `/skill-name <message>` is not a command: the bot passes it to the agent.
 * Neither is any of these in a forwarded message (T-2253, `ownerCommandIn`).
 *
 * A name only the CLI has (`cliOnlyCommandIn`) is not a command here either, but it does not reach the agent: the
 * model would act as if the command had run. The CLI's names are handed in, so this channel keeps no copy of them.
 */
import type { ChannelOwnerCommand } from "../../../contracts/channels/descriptor.js";
import type { SlashCommand } from "../../../core/commands/owner-command-parse.js";

/** Commands the adapter answers itself before a run: the default model, aborting the run, and picking a conversation. */
export const TELEGRAM_CONVERSATION_COMMANDS = ["model", "stop", "resume"] as const;

/** Commands the owner command service answers (owner DM only, decided by the service). */
export const TELEGRAM_OWNER_SERVICE_COMMANDS = ["project", "skills", "grants", "bypass", "structure", "browser"] as const;

export type TelegramConversationCommand = (typeof TELEGRAM_CONVERSATION_COMMANDS)[number];
export type TelegramOwnerServiceCommand = (typeof TELEGRAM_OWNER_SERVICE_COMMANDS)[number];

export type TelegramOwnerCommand = TelegramOwnerServiceCommand | TelegramConversationCommand;

/** Every command the owner can type on Telegram, service commands first. */
export const TELEGRAM_OWNER_COMMANDS: readonly TelegramOwnerCommand[] = [
  ...TELEGRAM_OWNER_SERVICE_COMMANDS,
  ...TELEGRAM_CONVERSATION_COMMANDS,
];

/**
 * The owner command a message gives, or undefined when it gives none. The one place that answers this: the adapter
 * runs no command it did not get from here. A forwarded message never gives one — its sender is the owner, but the
 * words were not typed here, so someone else's `/bypass on` would run as the owner's. It then goes on as any slash
 * line that is not a command.
 */
export function ownerCommandIn(slash: SlashCommand | undefined, forwarded: boolean): SlashCommand | undefined {
  if (slash === undefined || forwarded) return undefined;
  return TELEGRAM_OWNER_COMMANDS.some((name) => name === slash.name) ? slash : undefined;
}

/**
 * The name a message gives when it is a command only the CLI has, or undefined. A name both channels have is this
 * channel's own command, and a forwarded message gives none, as in `ownerCommandIn`.
 */
export function cliOnlyCommandIn(
  slash: SlashCommand | undefined,
  forwarded: boolean,
  cliCommands: readonly string[],
): string | undefined {
  if (slash === undefined || forwarded || ownerCommandIn(slash, forwarded) !== undefined) return undefined;
  return cliCommands.includes(slash.name) ? slash.name : undefined;
}

/**
 * The argument form of each command as Telegram accepts it (T-2104), for the conversation line only — the `/` menu
 * does not show it. Telegram's own list, not the CLI's: `/skills` takes fewer subcommands here. A test feeds every
 * form to the parsers that read the typed text (`core/commands/owner-command-parse.ts`), so a form they refuse fails.
 * Written in the base prompt's language.
 */
const TELEGRAM_COMMAND_ARGS: Readonly<Record<TelegramOwnerCommand, string | undefined>> = {
  project: "[list|use <name>|new <name> [description]|delete [<name>]]",
  skills: "[list|show <name>|approve <name>|on <name>|off <name>]",
  grants: "[revoke <number>]",
  bypass: "[on|off]",
  structure: "[apply [n,n]|reject|undo|rename <n> <path>]",
  browser: "login <url>|clear|history",
  model: undefined,
  stop: undefined,
  resume: undefined,
};

/**
 * The list with each command's meaning and argument form, for the owner's conversation line (T-1443). The meanings are the channel's
 * own copy (`telegram-text.ts` `commands`), passed in so this file stays free of copy; a command added above
 * without a meaning there fails to compile here.
 */
export function telegramOwnerCommands(
  descriptions: Readonly<Record<TelegramOwnerCommand, string>>,
): readonly ChannelOwnerCommand[] {
  return TELEGRAM_OWNER_COMMANDS.map((name) => {
    const args = TELEGRAM_COMMAND_ARGS[name];
    return { name, description: descriptions[name], ...(args === undefined ? {} : { args }) };
  });
}

/** One entry of Telegram's `/` menu, as `setMyCommands` takes it. */
export interface TelegramMenuCommand {
  readonly command: string;
  readonly description: string;
}

/**
 * The `/` menu the bot registers on startup: the same list and the same meanings the conversation line carries,
 * so the menu cannot drift from them (no second copy of the wording). Telegram's own limits (name 1-32 of
 * a-z0-9_, description 1-256 characters) hold for the current copy and are pinned by a test.
 */
export function telegramCommandMenu(
  descriptions: Readonly<Record<TelegramOwnerCommand, string>>,
): readonly TelegramMenuCommand[] {
  return TELEGRAM_OWNER_COMMANDS.map((command) => ({ command, description: descriptions[command] }));
}
