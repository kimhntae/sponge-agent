/**
 * core/commands/owner-command-parse.ts
 *
 * Argument grammar of the owner commands `/grants`, `/bypass`, `/project`, `/browser` and `/skills`, one copy for every
 * surface. The Telegram adapter, the CLI and the owner command service all parse with these functions,
 * so the same text means the same command everywhere (`/structure` keeps its parser in
 * `contracts/projects/structure-review.ts`, which predates this file). Pure, no IO.
 *
 * A failed parse carries no sentence. A channel asks the owner command service for the answer
 * (`answerUnparsed`: refusal, then the not-served notice, then the usage line); the CLI answers it locally
 * with the usage line, without a gateway round trip, since its caller is always the owner.
 *
 * The command types live in `contracts/commands/owner-commands.ts`, because the service's port takes them.
 */
import type {
  BrowserCommand,
  BypassCommand,
  GrantsCommand,
  OwnerCommandRequest,
  ProjectCommand,
} from "../../contracts/commands/owner-commands.js";
import { parseStructureCommand } from "../../contracts/projects/structure-review.js";

/** A slash command split into its name and the rest. `/name@bot args` is the form Telegram's menu fills in. */
export type SlashCommand = { readonly name: string; readonly args: string };

/**
 * Splits `/name[@bot] [args]`. Returns undefined for text that is not a slash command. `/grantsfoo` is
 * the command `grantsfoo`, not `grants`.
 */
export function splitSlashCommand(text: string): SlashCommand | undefined {
  const match = /^\/([A-Za-z][\w-]*)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return undefined;
  return { name: match[1]!.toLowerCase(), args: (match[2] ?? "").trim() };
}

/** What a channel serves of `/skills`; `switch` is `on` or `off`. Deleting, the trash and user promotion stay in the CLI. */
export type SkillsCommand =
  | { readonly kind: "list" }
  | { readonly kind: "show"; readonly name: string }
  | { readonly kind: "approve"; readonly name: string }
  | { readonly kind: "switch"; readonly name: string; readonly enabled: boolean };

/** `ok: false` means "answer with the usage line"; there is only one way to get a command wrong. */
export type CommandParse<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

const words = (args: string): string[] => args.trim().split(/\s+/).filter(Boolean);

/** `` (list) · `revoke <n>` with n a positive integer. */
export function parseGrantsCommand(args: string): CommandParse<GrantsCommand> {
  const parts = words(args);
  if (parts.length === 0) return { ok: true, value: { kind: "list" } };
  const n = Number(parts[1]);
  if (parts.length !== 2 || parts[0] !== "revoke" || !Number.isInteger(n) || n < 1) return { ok: false };
  return { ok: true, value: { kind: "revoke", n } };
}

/** `` (show the state) · `on` · `off`. */
export function parseBypassCommand(args: string): CommandParse<BypassCommand> {
  const arg = args.trim();
  if (arg === "") return { ok: true, value: { kind: "get" } };
  if (arg === "on" || arg === "off") return { ok: true, value: { kind: "set", on: arg === "on" } };
  return { ok: false };
}

/**
 * `login <address>` · `clear` · `history`. The address is one word, kept as typed; whether it may be opened is checked by
 * whoever opens it (the address rules of spec PM-28).
 */
export function parseBrowserCommand(args: string): CommandParse<BrowserCommand> {
  const [sub, url, ...rest] = words(args);
  if (sub === "clear" && url === undefined) return { ok: true, value: { kind: "clear" } };
  if (sub === "history" && url === undefined) return { ok: true, value: { kind: "history" } };
  if (sub === "login" && url !== undefined && rest.length === 0) return { ok: true, value: { kind: "login", url } };
  return { ok: false };
}

/**
 * `` (the switch picker) · `list` (the status table) · `use <name>` · `new <name> [description…]` ·
 * `delete [<name>]` (no name: pick one). For `new`, everything after the name is the description, kept as
 * typed (inner spaces too) without quotes. Name validity is checked by whoever acts on it.
 */
export function parseProjectCommand(args: string): CommandParse<ProjectCommand> {
  const [sub, name, ...rest] = words(args);
  if (sub === undefined) return { ok: true, value: { kind: "pick" } };
  if (sub === "list" && name === undefined) return { ok: true, value: { kind: "list" } };
  if (sub === "delete" && name === undefined) return { ok: true, value: { kind: "delete" } };
  if (sub === "new" && name !== undefined) {
    const description = textAfterName(args);
    return { ok: true, value: description ? { kind: "new", name, description } : { kind: "new", name } };
  }
  if ((sub === "use" || sub === "delete") && name !== undefined && rest.length === 0) {
    return { ok: true, value: { kind: sub, name } };
  }
  return { ok: false };
}

/**
 * The text after the first two words of `args` (`new` and the name), trimmed at both ends only; empty when there is
 * none. `/project new` and the CLI's `/skills new` read their free text with it, so the two mean the same.
 */
export function textAfterName(args: string): string {
  const match = /^\s*\S+\s+\S+(?:\s+([\s\S]*))?$/.exec(args);
  return (match?.[1] ?? "").trim();
}

/**
 * `` or `list` · `show <name>` · `approve <name>` · `on <name>` · `off <name>`. Anything else — `approve <name> --user`, `delete`,
 * `trash`, `restore` — is a usage line, not a narrower command: running `approve x` for `approve x --user`
 * would quietly do something other than what was typed. Name validity is checked by whoever acts on it.
 */
export function parseSkillsCommand(args: string): CommandParse<SkillsCommand> {
  const [sub, name, ...rest] = words(args);
  if (sub === undefined || (sub === "list" && name === undefined)) return { ok: true, value: { kind: "list" } };
  if ((sub === "on" || sub === "off") && name !== undefined && rest.length === 0) {
    return { ok: true, value: { kind: "switch", name, enabled: sub === "on" } };
  }
  if ((sub === "show" || sub === "approve") && name !== undefined && rest.length === 0) {
    return { ok: true, value: { kind: sub, name } };
  }
  return { ok: false };
}

/** Reads the text after `/<name>` into the request the owner command service dispatches. */
export function parseOwnerCommand(name: OwnerCommandRequest["name"], args: string): CommandParse<OwnerCommandRequest> {
  switch (name) {
    case "grants": {
      const parsed = parseGrantsCommand(args);
      return parsed.ok ? { ok: true, value: { name, command: parsed.value } } : { ok: false };
    }
    case "bypass": {
      const parsed = parseBypassCommand(args);
      return parsed.ok ? { ok: true, value: { name, command: parsed.value } } : { ok: false };
    }
    case "project": {
      const parsed = parseProjectCommand(args);
      return parsed.ok ? { ok: true, value: { name, command: parsed.value } } : { ok: false };
    }
    case "structure": {
      const parsed = parseStructureCommand(args);
      return parsed.ok ? { ok: true, value: { name, command: parsed.value } } : { ok: false };
    }
    case "browser": {
      const parsed = parseBrowserCommand(args);
      return parsed.ok ? { ok: true, value: { name, command: parsed.value } } : { ok: false };
    }
  }
}
