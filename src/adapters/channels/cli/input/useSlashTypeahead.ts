import { useEffect, useMemo, useState } from "react";
import type { CommandDescriptor } from "../slash-handler.js";
import { truncateToWidth } from "../truncate-to-width.js";

/**
 * Slash-command typeahead state.
 *
 * Pure matching logic (`isTypeaheadActive` / `matchCommands` / `acceptCommand`)
 * is unit-testable in isolation; `useSlashTypeahead` wraps it with a selection
 * index for the input component. Suggestions come from
 * `SlashCommandHandler.listCommands()` (the single command source), so typeahead
 * never maintains its own command list.
 */

export const MAX_SUGGESTIONS = 8;

/** Active only while typing the command name itself (`/` prefix, no space yet). */
export function isTypeaheadActive(buffer: string): boolean {
  return buffer.startsWith("/") && !buffer.includes(" ");
}

/** Prefix-match command names (case-insensitive), capped. */
export function matchCommands(buffer: string, commands: CommandDescriptor[]): CommandDescriptor[] {
  if (!isTypeaheadActive(buffer)) return [];
  const prefix = buffer.slice(1).toLowerCase();
  return commands
    .filter((c) => c.name.toLowerCase().startsWith(prefix))
    .slice(0, MAX_SUGGESTIONS);
}

/**
 * The built-in command whose arguments are being typed (`/project `, `/project de`), when it has a form to show
 * (T-2104). Kept apart from the candidates on purpose: it is a reminder, so ↑↓, Tab and Enter must not see it. The name
 * is matched as the REPL runs it, case included. Skills have no form; a shell-mode buffer starts with `!`.
 */
export function argsHintFor(buffer: string, commands: readonly CommandDescriptor[]): CommandDescriptor | undefined {
  const name = /^\/([^ ]+) /.exec(buffer)?.[1];
  if (name === undefined) return undefined;
  return commands.find((c) => c.kind === "builtin" && c.args !== undefined && c.name === name);
}

/**
 * What follows `/name` on a line of `width` cells: the argument form, then the description. The form comes first, so a
 * narrow terminal cuts the description before it.
 */
export function commandHintText(command: CommandDescriptor, width: number): string {
  const name = `/${command.name}`;
  const form = command.args === undefined ? "" : ` ${command.args}`;
  return truncateToWidth(`${name}${form}  ${command.description}`, width).slice(name.length);
}

/** The text to replace the buffer with on accept: `/name ` (ready for args). */
export function acceptCommand(command: CommandDescriptor): string {
  return `/${command.name} `;
}

/**
 * The result of Enter on a candidate. A skill is not run at once, because request text follows
 * the name, so it is filled in as `/name `. A built-in runs at once (e.g. `/clear`).
 */
export function enterAction(command: CommandDescriptor): "run" | "complete" {
  return command.kind === "skill" ? "complete" : "run";
}

/** What Enter does with the buffer: submit it, or fill the input box (`pos`: cursor after the fill, default end). */
export type EnterOutcome = { kind: "submit"; text: string } | { kind: "fill"; text: string; pos?: number };

/**
 * The outcome of Enter on the buffer state. If there is a candidate, it confirms the selected one
 * (run or fill, per the `enterAction` policy); otherwise it submits the buffer as is. The key path
 * and the "letters + Enter in one chunk" path (`coalesced-enter.ts`) share this same verdict.
 */
export function resolveEnter(
  buffer: string,
  commands: CommandDescriptor[],
  selectedIndex = 0,
): EnterOutcome {
  const chosen = matchCommands(buffer, commands)[selectedIndex];
  if (!chosen) return { kind: "submit", text: buffer };
  const accepted = acceptCommand(chosen);
  return enterAction(chosen) === "complete"
    ? { kind: "fill", text: accepted }
    : { kind: "submit", text: accepted.trim() };
}

/**
 * The `/word` under the cursor: from its `/` to the end of the word (UTF-16 offsets). `leading` is a
 * token at the very start of the buffer — the only place a built-in command runs.
 */
export type ActiveToken = { start: number; end: number; leading: boolean };

export type Suggestions = { suggestions: CommandDescriptor[]; token: ActiveToken | null };

/** The `/word` the cursor sits in or right after, or null (the cursor must be past the `/`). */
export function findActiveToken(text: string, pos: number): ActiveToken | null {
  let start = pos;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start -= 1;
  if (text[start] !== "/" || pos <= start) return null;
  let end = pos;
  while (end < text.length && !/\s/.test(text[end]!)) end += 1;
  return { start, end, leading: start === 0 };
}

/**
 * Candidates for the cursor position. A leading token keeps the whole-buffer rule of `matchCommands`
 * (built-ins and skills). A token in the middle offers **skills only** — a built-in there would not
 * run — and only when `midEnabled` (off in shell mode, where `/…` is plain text).
 */
export function matchSuggestions(
  text: string,
  pos: number,
  commands: CommandDescriptor[],
  midEnabled = true,
): Suggestions {
  if (isTypeaheadActive(text)) {
    return { suggestions: matchCommands(text, commands), token: { start: 0, end: text.length, leading: true } };
  }
  if (!midEnabled) return { suggestions: [], token: null };
  const token = findActiveToken(text, pos);
  if (!token || token.leading) return { suggestions: [], token: null };
  const prefix = text.slice(token.start + 1, pos).toLowerCase();
  const suggestions = commands
    .filter((c) => c.kind === "skill" && c.name.toLowerCase().startsWith(prefix))
    .slice(0, MAX_SUGGESTIONS);
  return { suggestions, token };
}

/** The buffer and cursor after accepting `command` over `token` (a leading token replaces the whole buffer). */
export function applyAccept(
  text: string,
  token: ActiveToken,
  command: CommandDescriptor,
): { text: string; pos: number } {
  if (token.leading) {
    const filled = acceptCommand(command);
    return { text: filled, pos: filled.length };
  }
  const name = `/${command.name}`;
  const rest = text.slice(token.end);
  const spaced = /^\s/.test(rest);
  const next = text.slice(0, token.start) + name + (spaced ? "" : " ") + rest;
  return { text: next, pos: token.start + name.length + 1 };
}

/**
 * `resolveEnter` for a cursor position. A leading token behaves exactly as `resolveEnter`; a candidate
 * in the middle only fills (the skill name is completed, the request is not sent).
 */
export function resolveEnterAt(
  text: string,
  pos: number,
  commands: CommandDescriptor[],
  selectedIndex = 0,
  midEnabled = true,
): EnterOutcome {
  const { suggestions, token } = matchSuggestions(text, pos, commands, midEnabled);
  const chosen = suggestions[selectedIndex];
  if (!chosen || !token) return { kind: "submit", text };
  if (token.leading) return resolveEnter(text, commands, selectedIndex);
  const filled = applyAccept(text, token, chosen);
  return { kind: "fill", text: filled.text, pos: filled.pos };
}

export type SlashTypeahead = {
  active: boolean;
  suggestions: CommandDescriptor[];
  selectedIndex: number;
  moveUp: () => void;
  moveDown: () => void;
  /** The buffer and cursor after accepting the selected suggestion; works for a token in the middle too. */
  acceptAt: () => { text: string; pos: number } | null;
};

export function useSlashTypeahead(
  buffer: string,
  commands: CommandDescriptor[],
  pos: number = buffer.length,
  midEnabled = true,
): SlashTypeahead {
  const { suggestions, token } = useMemo(
    () => matchSuggestions(buffer, pos, commands, midEnabled),
    [buffer, pos, commands, midEnabled],
  );
  const [selectedIndex, setSelectedIndex] = useState(0);

  // Reset selection whenever the suggestion set changes (buffer edit or cursor moving to another word).
  useEffect(() => {
    setSelectedIndex(0);
  }, [buffer, pos]);

  const active = suggestions.length > 0;

  const moveUp = () => {
    if (suggestions.length === 0) return;
    setSelectedIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
  };

  const moveDown = () => {
    if (suggestions.length === 0) return;
    setSelectedIndex((i) => (i + 1) % suggestions.length);
  };

  const acceptAt = (): { text: string; pos: number } | null => {
    const chosen = suggestions[selectedIndex];
    return chosen && token ? applyAccept(buffer, token, chosen) : null;
  };

  return { active, suggestions, selectedIndex, moveUp, moveDown, acceptAt };
}
