/**
 * core/security/private-file-write.ts
 *
 * Whether a bash command **changes** a personal-layer file, and whether one looks like its write target — pure,
 * no IO.
 *
 * It lives in security, not beside the personal-layer regex in `core/projects/write-guard.ts`, because it reads
 * the command with the shell lexer (`shell-write-targets.ts`). The dependency runs one way only:
 * security → projects (the regex), never projects → security.
 */
import { touchesPrivateFilePath } from "../projects/write-guard.js";
import { commandMutates, someCommandWord } from "./shell-mutation.js";
import { touchesPrivateFile } from "./project-path-command.js";
import {
  CHANGING_COMMANDS,
  FLAG_WRITING_COMMANDS,
  mayBeWritingOption,
  OPERAND_WRITING_COMMANDS,
  readCommandPosition,
  readWrittenOperands,
} from "./shell-command-reading.js";
import { readShellPieces, type ShellWord } from "./shell-write-targets.js";

/**
 * Whether this bash command tries to **change** a personal-layer file.
 *
 * Reads and writes of the personal layer are judged on different axes: reads on "who sees the output"
 * (leak), writes on "who puts input in" (contamination). This is the write side.
 *
 * ## Why it need not be exact
 *
 * It does not work out "what the target is". If a personal-layer path is named by some word of the command
 * and the command may change a file (`commandMutates`), it is rejected. So `grep memory.md > /tmp/x` (a
 * command that **reads** the personal layer and writes elsewhere) is rejected too. **Intentional
 * over-blocking:** blocking broadly is safer than opening by choosing the wrong axis. Both halves read the
 * words through the shared shell lexer (T-762), so `'r'm memory.md` and `memory".md"` are caught. A redirect
 * that writes no file (`cat memory.md 2>&1`, `2>/dev/null`) is not a change (T-1262).
 *
 * ## When this is the first line, and when it is not (corrected 2026-09-18)
 *
 * The blocklist is inherently bypassable (variables, encoding, path splitting). Until 2026-09-18 this
 * comment said "the first line is excluding the personal layer from the write allowlist of the
 * kernel-layer `SandboxSpec`," but **that exclusion did not actually exist** — `writePaths = [projectDir]`
 * and the personal layer sits inside it, so the kernel allowed personal-layer writes. A post-hoc audit
 * revealed that fact.
 *
 * Now `SandboxSpec.denyWritePaths` actually carves it out. So the layers split as follows:
 *
 * | Path | First line | Role of this function |
 * |---|---|---|
 * | Path tools (`write_file`) | `PathBoundaryPolicy`, **all platforms** | Defense in depth |
 * | Shell (macOS) | Seatbelt carve-out rule | Defense in depth |
 * | Shell (Linux, bubblewrap available) | bubblewrap carve-out of the same `denyWritePaths` | Defense in depth |
 * | Shell (no kernel backend: Windows, or Linux without bubblewrap) | **this function only** | The only line |
 *
 * The last row is the remaining hole: after `cd`, relative paths slip past this check, and with no kernel
 * backend there is nothing behind it. Whether Linux has one is decided at start
 * (`platform/sandbox/availability.ts`); this table said "no Linux backend" until T-1584, which was no longer true.
 */
export function touchesPrivateFileMutation(command: string): boolean {
  return commandMutates(command) && someCommandWord(command, touchesPrivateFilePath);
}


/**
 * Whether a personal-layer file looks like a **write target** of this command — as opposed to a file the
 * command only reads while a mutation token (a redirect to `/tmp/x`) sits elsewhere in it.
 *
 * Used only to pick the deny reason in `PersonalReadPolicy` for a scheduled run: a command that
 * `touchesPrivateFileMutation` is refused either way, but this decides whether the refusal is told as a
 * personal-layer **read** or **write** (T-199). It never lets anything through on its own — the caller
 * also requires `touchesPrivateFileMutation`, so the set of refused commands cannot shrink.
 *
 * True when:
 * - a redirect or `tee` target names a personal-layer file (`tee` also behind a wrapper), or
 * - a redirect or `tee` target is not literal (variable, substitution) — it cannot be told apart, or
 * - a substitution or a subshell is present — the lexer does not read inside it, or
 * - a command that changes files (the vocabulary's `CHANGING_COMMANDS` but `tee`, and one that writes through an
 *   option, `sed -i…`, `curl -o` or `find -delete` or one hidden as `-[d]elete`·`$OPT`, matched by basename in any word so `/bin/rm` and `xargs rm` count) and a
 *   personal-layer file are in the same pipeline.
 *   Pieces split by `&&`, `;` or a newline are judged apart.
 */
export function privateFileLooksWritten(command: string): boolean {
  if (/\$\(|`|(?:^|[\s;&|])\(/.test(command)) return true;
  const pieces = readShellPieces(command);
  for (const piece of pieces) {
    for (const target of piece.writeTargets) {
      if (!target.literal && !target.homePrefixed) return true;
      if (touchesPrivateFilePath(target.text)) return true;
    }
    if (teeTargetIsPrivate(piece.words)) return true;
  }
  let start = 0;
  while (start < pieces.length) {
    let end = start;
    while (end < pieces.length - 1 && pieces[end]!.piped) end += 1;
    const pipeline = pieces.slice(start, end + 1);
    const mutates = pipeline.some((piece) => pieceMutates(piece.words.map((word) => word.text)));
    // Words, as `touchesPrivateFile` reads them: the caller refused on that reading, so judging the pipeline on
    // the raw text would tell `rm memory".md"` as a read (T-778).
    if (mutates && pipeline.some((piece) => touchesPrivateFile(piece.source))) return true;
    start = end + 1;
  }
  return false;
}

/**
 * Whether `tee` in command position — also behind a wrapper or keyword (`sudo tee memory.md`, which the lexer's
 * write targets miss: it reads `tee` operands only as a first word) — writes a personal-layer file (T-1584).
 * Dash words count too: this only picks the reason of a refusal, so it reads broadly.
 */
function teeTargetIsPrivate(words: readonly ShellWord[]): boolean {
  return readWrittenOperands(readCommandPosition(words)).some(({ word }) => touchesPrivateFilePath(word.text));
}

/**
 * The commands that change files, judged by pipeline: every `CHANGING_COMMANDS` name but those that write their
 * operands (`OPERAND_WRITING_COMMANDS`, `tee`). What `tee` writes is known exactly — its operands — so it is read as a target (`teeTargetIsPrivate`), and `cat memory.md | tee
 * /tmp/x` stays a read of the personal layer.
 */
const PIPELINE_CHANGING_COMMANDS: ReadonlySet<string> = new Set(
  [...CHANGING_COMMANDS].filter((name) => !OPERAND_WRITING_COMMANDS.has(name)),
);

/**
 * A word naming a command that changes files (`PIPELINE_CHANGING_COMMANDS`), or one that writes through an option
 * with that option after it (`sed -i`, `curl -o`, `find -delete`) — also one hidden behind globs, braces or a
 * variable (`find x -[d]elete`, `$OPT`), judged as the file-change sign judges it (`mayBeWritingOption`, T-1691).
 */
function pieceMutates(words: readonly string[]): boolean {
  const names = words.map((word) => word.slice(word.lastIndexOf("/") + 1));
  if (names.some((name) => PIPELINE_CHANGING_COMMANDS.has(name))) return true;
  return names.some((name, at) => {
    const flag = FLAG_WRITING_COMMANDS.get(name);
    return flag !== undefined && words.slice(at + 1).some((word) => mayBeWritingOption(word, flag));
  });
}
