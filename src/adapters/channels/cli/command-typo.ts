/**
 * adapters/channels/cli/command-typo.ts
 *
 * Whether a slash name the REPL does not know is a slip of a built-in command's name (T-2104). Only a difference of
 * one letter counts: anything further off still goes to the agent, which is where an unapproved skill is explained.
 * The caller rules out active skills first — this file knows the built-in names only. Pure.
 */
import { BUILTIN_COMMANDS, type BuiltinCommandName } from "./builtin-commands.js";

/** Shorter names are one letter away from too many words to guess at. */
const MIN_TYPED_LENGTH = 4;

/**
 * The first built-in command (in list order) whose name is one letter away from `typed`, given without the slash.
 * Undefined for a built-in name itself, a short name and a path (`/tmp/a`).
 */
export function nearestBuiltin(typed: string): BuiltinCommandName | undefined {
  if (typed.length < MIN_TYPED_LENGTH || typed.includes("/")) return undefined;
  if (BUILTIN_COMMANDS.some((command) => command.name === typed)) return undefined;
  return BUILTIN_COMMANDS.find((command) => isOneLetterApart(typed, command.name))?.name;
}

/** One letter missing, added or changed, or two neighbours swapped. The two names are known to differ. */
function isOneLetterApart(a: string, b: string): boolean {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  const restA = a.slice(start);
  const restB = b.slice(start);
  // Past the first difference, what follows the slip must be the same in both.
  if (restA.slice(1) === restB || restA === restB.slice(1) || restA.slice(1) === restB.slice(1)) return true;
  return restA.slice(2) === restB.slice(2) && restA[0] === restB[1] && restA[1] === restB[0];
}
