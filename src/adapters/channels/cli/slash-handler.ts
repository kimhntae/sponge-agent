import type { SkillCatalogSource } from "../../../contracts/skills/draft-admin.js";
import { BUILTIN_COMMANDS, builtinArgs } from "./builtin-commands.js";
import { nearestBuiltin } from "./command-typo.js";
import type { CliText } from "./cli-text.js";
import { displayWidth, padToWidth } from "./usage-screen.js";

type SlashText = CliText["slash"];

export type ParsedSlashCommand = {
  commandName: string;
  args: string;
  raw: string;
};

/**
 * A slash command candidate. Single source of truth for the built-in command
 * list — `buildHelpText()` and `listCommands()` (slash typeahead) both derive
 * from `commandDescriptors()`, so adding a command means editing one array.
 */
export type CommandDescriptor = {
  name: string;
  description: string;
  /** Optional argument hint shown in help and typeahead, e.g. "[on|off]". */
  args?: string;
  /** Input to the typeahead Enter policy; filled in by `listCommands()`. */
  kind?: "builtin" | "skill";
};

/** The built-in command list (`builtin-commands.ts`) in one display language. */
export function commandDescriptors(text: SlashText): CommandDescriptor[] {
  return BUILTIN_COMMANDS.map((command) => {
    const descriptor: CommandDescriptor = { name: command.name, description: text.commands[command.name] };
    const args = builtinArgs(command, text.grantsArgs);
    if (args !== undefined) descriptor.args = args;
    return descriptor;
  });
}

export type SlashHandleResult =
  | { kind: "output";       text: string }
  | { kind: "clear" }
  | { kind: "resume" }
  | { kind: "session-info" }
  | { kind: "usage" }
  | { kind: "context"; args: string }
  | { kind: "grants"; args: string }
  | { kind: "bypass"; args: string }
  | { kind: "structure"; args: string }
  | { kind: "browser"; args: string }
  | { kind: "abort" }
  | { kind: "compact" }

  | { kind: "open-model-picker" }
  | { kind: "project"; args: string }
  | { kind: "skill"; args: string }
  | { kind: "exit" }
  /** A name one letter off a built-in (T-2104): `text` is shown and `input`, the corrected line, fills the input box. */
  | { kind: "typo"; text: string; input: string }
  | { kind: "submit"; message: string };

/**
 * One active skill reported by the gateway. Used as a typeahead and highlight candidate and, by `source`,
 * as a read-only line of `/skills list`; the server holds the body. `source` is absent when an older
 * gateway did not send it.
 */
export type SkillCatalogEntry = { name: string; description?: string; source?: SkillCatalogSource };

/**
 * Merges the active skill catalog into the built-in candidates. On a name clash the built-in wins,
 * the same priority `dispatch` uses when it matches built-ins before skills (otherwise a candidate
 * would show as a skill while execution runs the built-in).
 */
export function withSkillCatalog(
  base: readonly CommandDescriptor[],
  catalog: readonly SkillCatalogEntry[],
): CommandDescriptor[] {
  const taken = new Set(base.map((c) => c.name));
  const skills: CommandDescriptor[] = [];
  for (const s of catalog) {
    if (taken.has(s.name)) continue;
    taken.add(s.name);
    skills.push({ name: s.name, description: s.description ?? "", kind: "skill" });
  }
  return [...base, ...skills];
}

export class SlashCommandHandler {
  constructor(private readonly text: SlashText) {}

  /**
   * `skillCatalog` is the active skill list the gateway reported (`skill.list`), the same one typeahead
   * uses: `/help` lists it, and a name in it is never taken for a typo. `undefined` means it has not arrived yet —
   * then no typo is judged, because the name may be a skill. Required so a caller cannot forget to pass it.
   */
  handle(input: string, skillCatalog: readonly SkillCatalogEntry[] | undefined): SlashHandleResult {
    if (!input.startsWith("/")) {
      // A bare `q` is a normal message: a one-letter answer is a plausible thing to send the agent.
      if (/^(exit|quit)$/i.test(input.trim())) return { kind: "exit" };
      return { kind: "submit", message: input };
    }
    const parsed = this.parse(input);
    return this.dispatch(parsed, skillCatalog);
  }

  private parse(input: string): ParsedSlashCommand {
    const withoutSlash = input.slice(1);
    const spaceIdx = withoutSlash.indexOf(" ");
    if (spaceIdx === -1) {
      return { commandName: withoutSlash, args: "", raw: input };
    }
    return {
      commandName: withoutSlash.slice(0, spaceIdx),
      args: withoutSlash.slice(spaceIdx + 1).trim(),
      raw: input,
    };
  }

  private dispatch(cmd: ParsedSlashCommand, skillCatalog: readonly SkillCatalogEntry[] | undefined): SlashHandleResult {
    switch (cmd.commandName) {
      case "help":    return { kind: "output", text: this.buildHelpText(skillCatalog ?? []) };
      case "clear":   return { kind: "clear" };
      // Takes no argument: the conversation is picked from a list (T-021).
      case "resume":  return { kind: "resume" };
      case "session": return { kind: "session-info" };
      case "model":   return { kind: "open-model-picker" };
      // `/project` and `/skills` pass args through as a raw string and do not parse subcommands.
      // The entrypoint's command handlers (`entrypoints/cli/owner-commands.ts`, `session-commands.ts`) parse them and sends `project.*` and `skill.*` RPCs.
      case "project": return { kind: "project", args: cmd.args };
      // ⚠️ Built-ins match before skill names: a skill named `skills` cannot be invoked
      // as `/skills`. Same behavior as the existing reserved names such as `help`, `clear`, and `model`.
      case "skills":  return { kind: "skill", args: cmd.args };
      case "abort":   return { kind: "abort" };
      case "compact": return { kind: "compact" };
      case "usage":   return { kind: "usage" };
      case "context": return { kind: "context", args: cmd.args };
      case "grants":  return { kind: "grants", args: cmd.args };
      case "bypass":  return { kind: "bypass", args: cmd.args };
      case "structure": return { kind: "structure", args: cmd.args };
      case "browser": return { kind: "browser", args: cmd.args };
      case "exit":    return { kind: "exit" };
      // Skill names and unknown commands go to the agent as typed. The agent reads a named skill with
      // `skill_view`, which is where the approval check lives — the CLI never attaches a skill body itself.
      // The exception is a slip of a built-in's name, which the agent could only guess about.
      default: return this.typoOf(cmd, skillCatalog) ?? { kind: "submit", message: cmd.raw };
    }
  }

  /** Only the name is corrected; whatever follows it stays as typed. Running it is left to the user's next Enter. */
  private typoOf(cmd: ParsedSlashCommand, skillCatalog: readonly SkillCatalogEntry[] | undefined): SlashHandleResult | undefined {
    if (skillCatalog === undefined || skillCatalog.some((skill) => skill.name === cmd.commandName)) return undefined;
    const suggestion = nearestBuiltin(cmd.commandName);
    if (suggestion === undefined) return undefined;
    return {
      kind: "typo",
      text: this.text.typo(cmd.commandName, suggestion),
      input: `/${suggestion}${cmd.raw.slice(1 + cmd.commandName.length)}`,
    };
  }

  /**
   * Built-in slash command candidates for typeahead. Derived from the single
   * `commandDescriptors()` source so no separate command list can drift; skills are merged in by
   * `withSkillCatalog`.
   */
  listCommands(): CommandDescriptor[] {
    return commandDescriptors(this.text).map((c) => ({ ...c, kind: "builtin" as const }));
  }

  private buildHelpText(skillCatalog: readonly SkillCatalogEntry[]): string {
    const visible = commandDescriptors(this.text);
    const labelOf = (c: CommandDescriptor) => `/${c.name}${c.args ? ` ${c.args}` : ""}`;
    // The width is not hardcoded: if more commands with long args hints (`/skills …`) are added,
    // the `—` alignment would break. Labels can hold Korean arg hints (two cells per character), so
    // widths are display cells, not code points.
    const width = Math.max(...visible.map((c) => displayWidth(labelOf(c)))) + 2;
    const commandLines = visible.map((c) => `  ${padToWidth(labelOf(c), width)}— ${c.description}`);
    const lines: string[] = [
      this.text.helpHeader,
      ...commandLines,
      "",
      this.text.shortcutsHeader,
      this.text.shortcutEnter,
      this.text.shortcutShell,
    ];
    // Same merge rule as typeahead, so a skill shadowed by a built-in is not listed as runnable.
    const skills = withSkillCatalog(visible, skillCatalog).filter((c) => c.kind === "skill");
    if (skills.length > 0) {
      lines.push("", this.text.loadedSkills);
      for (const skill of skills) {
        lines.push(`  /${skill.name}  — ${skill.description}`);
      }
    }
    lines.push("", this.text.passthrough);
    return lines.join("\n");
  }
}
