/**
 * adapters/channels/cli/builtin-commands.ts
 *
 * The CLI REPL's built-in slash commands: name, order and argument shape. The one list the REPL's help, typeahead
 * and dispatch (`slash-handler.ts`) and the model-facing conversation line read (T-1403) — the Gateway assembly
 * passes the names to the prompt, so a command added here is handled and announced together.
 *
 * Kept free of imports on purpose: the Gateway reads it without pulling in the REPL's screen code. The assembly
 * pairs the names with the REPL help's descriptions (`cliOwnerCommands`) for the conversation line (T-1443).
 * Descriptions come from the copy file, keyed by name — a command added here without a description there fails to
 * compile (`commandDescriptors`).
 */
export const BUILTIN_COMMANDS = [
  { name: "help" },
  { name: "clear" },
  { name: "resume" },
  { name: "session" },
  { name: "model" },
  { name: "project", args: "[list|use <name>|new <name>|delete [<name>]]" },
  { name: "skills",  args: "[list|show <n>|approve <n> [--user]|new <n>|delete <n>|trash|restore <entry>|on|off <n>]" },
  { name: "abort" },
  { name: "compact" },
  { name: "usage" },
  { name: "context", args: "[<key> <value>|clear]" },
  // The only hint that carries a human word, so it comes from the copy file.
  { name: "grants",  args: null },
  { name: "bypass",  args: "[on|off]" },
  { name: "structure", args: "[apply [n,n]|reject|undo|rename <n> <path>]" },
  { name: "browser", args: "login <url>|clear|history" },
  { name: "exit" },
] as const;

/** Every built-in command name in list order, as typed without the slash. */
export const CLI_OWNER_COMMANDS: readonly string[] = BUILTIN_COMMANDS.map((command) => command.name);

/** A built-in command name as typed without the slash. */
export type BuiltinCommandName = (typeof BUILTIN_COMMANDS)[number]["name"];

/** A command's argument form; `grantsArgs` stands in for the one that carries a human word (`args: null`). */
export function builtinArgs(command: (typeof BUILTIN_COMMANDS)[number], grantsArgs: string): string | undefined {
  return "args" in command ? command.args ?? grantsArgs : undefined;
}

/**
 * The list with each command's meaning and argument form, for the owner's conversation line (T-1443, T-2104). The
 * meanings are the REPL help's own copy (`slash.commands` of the CLI copy) and `grantsArgs` is its `slash.grantsArgs`,
 * passed in so this file keeps no imports; a command added above without a meaning there fails to compile here as it
 * does in the REPL help. The shape is the channel descriptor's `ChannelOwnerCommand`, written out for the same reason.
 */
export function cliOwnerCommands(
  descriptions: Readonly<Record<BuiltinCommandName, string>>,
  grantsArgs: string,
): readonly { readonly name: string; readonly description: string; readonly args?: string }[] {
  return BUILTIN_COMMANDS.map((command) => {
    const args = builtinArgs(command, grantsArgs);
    return { name: command.name, description: descriptions[command.name], ...(args === undefined ? {} : { args }) };
  });
}
