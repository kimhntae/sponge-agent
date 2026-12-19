/**
 * core/cron/probe-shell-position.ts
 *
 * The `cron_create` pre-check's guess of **where the scheduled shell would be** and **which relative paths a
 * bash command writes** — pure, no IO.
 *
 * ## Why it exists
 *
 * The pre-check never runs bash; it only runs the bash path gate. That gate deliberately places only `~`,
 * `$HOME` and absolute tokens (`core/security/path-escape.ts` `resolveLiteralPath`, T-071): a relative path is
 * only meaningful against the shell's current folder, which the gate cannot know. A real run does not need it —
 * the kernel refuses the write. But the check runs no kernel, so `cd <home> && … >> memory.md` and
 * `printf … >> memory.md` (the model's usual shape) passed with no refusal and the check reported nothing
 * blocked and no persistent-layer write. This module gives the check the missing piece: the write
 * targets resolved against a guessed shell folder, which the registry hands to the same gate (`probeWriteTargets`).
 * The real run's gate is unchanged.
 *
 * ## What is followed
 *
 * - The command is cut into pieces at `&&`, `||`, `;`, `|`, `&` and newlines, read in order. A piece whose first
 *   word is `cd <literal absolute path>` moves the position for the pieces after it (and, through the
 *   registry, for later calls of the same check run).
 * - Write targets are the word after a write redirect (`>`, `>>`, `>|`, `&>`, `&>>`, `N>`, `N>>`) and the
 *   operands of `tee` in command position (also behind a wrapper or keyword — `readCommandPosition`), and the
 *   value of an option the vocabulary marks as naming the file written (`curl -o out.txt`, T-1678; `wget -O out.txt`,
 *   T-1697) and the file operands of an in-place edit (`sed -i s/a/b/ out.txt`, T-1698) — the lexer's write targets
 *   carry them since T-1696, so the real run's gate reads the same targets. The `cd`
 *   that moves the position is still only a first word: following a wrapped `cd` could move the guess away
 *   from a folder whose relative targets are refused today. Only relative literals are returned, resolved against the
 *   position — absolute and `~` targets are already judged by the gate itself.
 * - Quotes are honored (`echo "a > b"` has no redirect), and heredoc bodies are skipped.
 * - A `..` entry is kept as written, in the position and in the targets (T-728, user decision 2026-11-05). The
 *   kernel follows a link before it climbs: after `cd /tmp/l` under `/tmp/l -> /a/b`, `../x` is `/a/x`, while
 *   folding the text gives `/tmp/x`. The targets go to the bash gate, whose link walk (`resolveShellPath`) climbs
 *   the way the kernel does — the same walk the gate's own literals get (T-707). Only the shapes that mean the
 *   same to the kernel are tidied, by the gate's own rule (`resolveLiteralPath`).
 *
 * The reading of pieces, words and write targets is the shared shell lexer (`core/security/shell-write-targets.ts`),
 * the same one the bash gate takes its literal write targets from — this file only adds the position.
 *
 * ## What is not followed (the guess stops instead of guessing further)
 *
 * - A `cd` whose operand is not a literal absolute path (`cd "$D"`, `cd sub`, `cd ~`, bare `cd`, flags),
 *   `pushd` and `popd`, and any `cd`/`pushd`/`popd` inside a subshell or command substitution make the position
 *   **unknown**. Moves inside scripts and interpreters are never seen. Once the position is unknown, relative
 *   targets are not resolved — the check does not refuse on a guess. A later literal absolute `cd` makes the
 *   position known again.
 * - Targets built from variables, substitutions or globs are not returned.
 * - Write targets inside a subshell or substitution (`nestedWriteTargets`, T-633) are not resolved: a `cd` inside
 *   may have moved the shell first, and the moves inside are not followed.
 * - The position is a guess: the check never runs the `cd`, so a `cd` that would fail still moves it.
 */
import { resolveLiteralPath } from "../security/literal-path.js";
import { readCommandPosition, writesOperands } from "../security/shell-command-reading.js";
import { readShellPieces, type ShellWord } from "../security/shell-write-targets.js";

export type ProbeShellStep = {
  /** Absolute paths the command writes through a relative literal, resolved against the guessed position. */
  readonly writeTargets: readonly string[];
  /** The guessed position after the command; `undefined` when it can no longer be told. */
  readonly cwd: string | undefined;
};

/** Follows one bash command from `cwd` (unknown = `undefined`). See the file comment for what is followed. */
export function followProbeShell(command: string, cwd: string | undefined): ProbeShellStep {
  const targets = new Set<string>();
  let position = cwd;
  for (const piece of readShellPieces(command)) {
    const pieceStart = position;
    for (const target of piece.writeTargets) addTarget(targets, target, pieceStart);
    const { words } = piece;
    // The lexer reads the operands of a command that writes them (`tee`) only as a first word; behind a wrapper or keyword
    // (`sudo tee out.txt`, `then tee out.txt`) the shared command reading finds it (T-1584).
    const reading = readCommandPosition(words);
    if (writesOperands(reading.name) && reading.index > 0) {
      for (const operand of reading.operands) if (!operand.text.startsWith("-")) addTarget(targets, operand, pieceStart);
    }
    const first = words[0];
    if (piece.hiddenMove) {
      position = undefined;
    } else if (first?.literal && (first.text === "pushd" || first.text === "popd")) {
      position = undefined;
    } else if (first?.literal && first.text === "cd") {
      const operand = words[1];
      position =
        words.length === 2 && operand?.literal && operand.text.startsWith("/") ? tidyAbsolute(operand.text) : undefined;
    }
  }
  return { writeTargets: [...targets], cwd: position };
}

function addTarget(targets: Set<string>, word: ShellWord, position: string | undefined): void {
  if (position === undefined || !word.literal || word.text === "" || word.text === "-") return;
  if (word.text.startsWith("/") || word.text.startsWith("~")) return;
  targets.add(tidyAbsolute(`${position}/${word.text}`));
}

/**
 * An absolute path tidied by the gate's own rule, `..` entries kept (see the file comment). The path always starts
 * with `/`, so the home expansion of `resolveLiteralPath` never applies and its result is always defined.
 */
function tidyAbsolute(absolute: string): string {
  return resolveLiteralPath(absolute, "/") ?? absolute;
}
