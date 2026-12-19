/**
 * core/security/critical-removal.ts
 *
 * Whether a shell command moves away or deletes a **critical path** (`/`, its direct children, the user
 * home, and the home's direct children) — a pure function. No IO.
 *
 * "A critical path cannot be removed in any mode" was judged only on the delete declaration of the
 * `delete_file` tool, so a shell `mv` or `rm` with the same outcome was outside the rule and only the
 * kernel sandbox stopped it (TC-PM-14-4, 2026-10-13). This verdict puts the shell route under the same
 * rule. What counts as critical is not restated here: `isCriticalPath` in `delete-guard.ts` is the one
 * definition, so a file directly under the home is critical on both routes.
 *
 * **How the command is read**
 *   - The string is split by the shared shell lexer's command reading (`readShellCommands` in
 *     `shell-write-targets.ts`), not on spaces: a quoted destination containing a space must stay one
 *     word, or moving a file *into* a home folder would be rejected, and separators inside quotes must
 *     stay text. That reading also reads inside `$( … )`, backticks, `( … )` and `{ … }`.
 *   - Brace expansions are written out first, as the shell does them (`expandShellBraces`, T-1717):
 *     `rm -rf {/,x}` is read as `rm -rf / x` and refused. The lexer itself still ends a word at a brace (T-1708);
 *     a brace it is left with (a sequence `{a..z}`) keeps that cut, so its text before the brace is a target of its
 *     own (`rm -rf /{a..z}` reads `/`). A command whose expansions pass `MAX_BRACE_EXPANSIONS` cannot be read
 *     that way, so any removal in it is refused — a guard that cannot see every removed path does not let it run.
 *   - A removal command counts only in **command position**, as the shared command reading finds it
 *     (`readCommandPosition` in `shell-command-reading.ts`, T-1584): the first word of a command piece after
 *     variable assignments, reserved words, wrappers (`sudo`, `nice`, `xargs` …) and their options. The removal
 *     commands are the vocabulary's `delete` and `move` commands (`rm`, `rmdir`, `unlink`, `shred`, `trash`,
 *     `mv`), compared without a path prefix (`/bin/mv`).
 *   - Only the **target arguments** are judged. For `mv` the destination is not a target, so moving
 *     something *into* a critical folder passes. The destination is the word the shared reading names
 *     (`readMoveDestination`, T-1605) — the one reading of it, also used by `path-escape.ts`. When that
 *     reading is not sure of a destination (an option that swaps or replaces it such as `-T` or `--exchange`,
 *     an unknown option, a substitution, operands `xargs` may append, a single argument …), every argument
 *     is a target: the shell may move any of them away. For `rm`, `rmdir`, and `unlink` every argument is
 *     a target. Options are not targets; `--` ends the options. Redirects and their operands are not
 *     arguments.
 *   - Each target is resolved to its real path by the caller's resolver before it is compared, the same
 *     way the bash gate resolves literals (see `findCriticalRemoval`).
 *
 * ⚠️ Accepted limits (spec PM-12); the kernel boundary is the first line of defense for these:
 *   - the limits shared by every string check — L1 to L4 of "Accepted limits" in `shell-command-reading.ts`
 *     (programs inside an interpreter, relative paths after `cd`, variables and substitutions, paths `xargs`
 *     reads on standard input). For `env -S`, an unquoted word after `-S` is read as the command (T-1658)
 *   - recursive tools that delete the **contents** (`find … -delete`, `-exec`)
 *   - a command name produced by substitution (`$(which mv) …`) and a command after `coproc`
 *
 * Accepted over-rejection: files directly under the home (same result as `delete_file`), `~` inside
 * quotes (expanded although the shell would not), value options other than `-t` (their value is read as
 * an argument), an `mv` into a critical folder whose destination the shared reading is not sure of (see
 * above — `mv a -f ~/Documents`, `mv $(pwd) ~`), and commands that appear as text in a heredoc body or
 * after a comment's separator.
 */
import { isCriticalPath } from "./delete-guard.js";
import { followsLastLink, resolveLiteralPath } from "./path-escape.js";
import { expandShellBraces } from "./shell-brace-expansion.js";
import { commandsWithEffect, readCommandPosition, readMoveDestination } from "./shell-command-reading.js";
import { readShellCommands, type ShellCommandWord } from "./shell-write-targets.js";

/** Commands that remove their target from where it is — the vocabulary's deletes and moves. */
const REMOVAL_COMMANDS: ReadonlySet<string> = commandsWithEffect(["delete", "move"]);

/**
 * The arguments of a removal command that name what is removed (see the header): the words that are not
 * options — every word after `--`, and before it every word not starting with `-` (or `-` itself) — except
 * `destination`, the `mv` destination word the shared reading is sure of.
 */
function removalTargets(
  words: readonly ShellCommandWord[],
  destination: ShellCommandWord | undefined,
): ShellCommandWord[] {
  const targets: ShellCommandWord[] = [];
  let optionsEnded = false;
  for (const word of words) {
    if (!optionsEnded && word.text === "--") optionsEnded = true;
    else if (word === destination) continue;
    else if (optionsEnded || !word.text.startsWith("-") || word.text === "-") targets.push(word);
  }
  return targets;
}

/**
 * Whether `command` moves away or deletes a critical path.
 *
 * @param homeDir User home directory (realpath) — the same value `decideDeleteTarget` receives.
 * @param resolvePath Turns an expanded absolute literal into the real path it is judged as. `homeDir` is a
 *   realpath, so a literal written through a link (`/home/me` when the home is really `/data/home/me`) must be
 *   resolved the same way, or it never equals the home and the guard is bypassed (T-020). The caller passes the
 *   bash gate's own resolution (`resolveShellPath(p, "parent")`) so both judgments read a path one way; core
 *   cannot do the filesystem lookup itself. Required: an assembly that forgot it would silently reopen the bypass.
 *   The "parent" shape keeps the last entry's name, since `rm`/`mv` act on the entry itself — so when the home
 *   itself is a link, naming that link is not critical (only the link goes), while paths below it are.
 *   A target written with a trailing `/` (`rm -rf <link>/`) makes the kernel follow the link and remove what it
 *   points at (`followsLastLink`, T-697), so it is judged on the "full" shape too — critical if either shape is.
 */
export function findCriticalRemoval(
  command: string,
  homeDir: string,
  resolvePath: (absolute: string, shape: "full" | "parent") => string,
): boolean {
  const expanded = expandShellBraces(command);
  for (const words of readShellCommands(expanded ?? command)) {
    const { name, operands, certain } = readCommandPosition(words);
    if (name === undefined || !REMOVAL_COMMANDS.has(name)) continue;
    // Past the expansion bound the removed paths are not known (see the header).
    if (expanded === undefined) return true;
    // `xargs` appends operands from its input, so the last one written is not sure to be the destination.
    const destination = name === "mv" && certain ? readMoveDestination(operands) : undefined;
    for (const { text: target, substitutions } of removalTargets(operands, destination)) {
      // A word holding a substitution cannot be resolved to a literal path.
      if (substitutions.length > 0) continue;
      const literal = resolveLiteralPath(target, homeDir);
      if (literal === undefined) continue;
      if (isCriticalPath(resolvePath(literal, "parent"), homeDir)) return true;
      if (followsLastLink(target) && isCriticalPath(resolvePath(literal, "full"), homeDir)) return true;
    }
  }
  return false;
}
