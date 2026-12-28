/**
 * core/security/path-escape.ts
 *
 * Pure functions that read **literal paths** out of a shell command string, for the bash permission gate
 * and the write-target and removal checks. No IO.
 *
 * ⚠️ Limitation: **only the command string is checked.** Variable expansion, command substitution,
 * subshells, and interpreter indirection are not caught. Unlike `core/security/path-boundary.ts`,
 * which judges paths declared as arguments, this is a guess and only one layer of defense in depth.
 * The first line of defense is the kernel boundary.
 */
import { followsLastLink, isHarmlessAbsolutePath, resolveLiteralPath } from "./literal-path.js";
import { expandShellBraces } from "./shell-brace-expansion.js";
import {
  commandsWithEffect,
  readCommandPosition,
  readMoveDestination,
  readProgramOperand,
  readWrittenOperands,
  mayBeWritingOption,
  OPERAND_WRITING_COMMANDS,
  SHELL_COMMANDS,
  writingOptionPattern,
} from "./shell-command-reading.js";
import {
  readShellArgumentPieces,
  readShellArgumentReadings,
  readShellArguments,
  type ShellArgumentWord,
} from "./shell-write-targets.js";

// Placing one word lives in `literal-path.ts` so the lexer can use it without importing this file (T-631).
export { followsLastLink, HARMLESS_ABSOLUTE_PATHS, isHarmlessAbsolutePath, resolveLiteralPath } from "./literal-path.js";

/**
 * Resolves **all literal paths** in the command string and returns them (project-fs-boundary Phase B D-B6).
 *
 * To put the outside paths this command touches into the approval window and grant all of them, a list is
 * needed, not just the first one. Approving only the first leaves a second
 * outside path blocked by the kernel, so the approval is meaningless (S3 again). The bash gate also takes
 * its sealed-path verdict from this list (`decidePathTier`), so this is the one place a command's paths
 * are read.
 *
 * The words come from the shared lexer's argument reading (`readShellArgumentPieces`), so quotes are honored
 * (`cat "/a b"` is `/a b`), and the operands of redirects, the insides of substitutions and subshells,
 * heredoc bodies and comments are read too. Each word is resolved by `resolveLiteralPath` (`~`, `$HOME`,
 * and `${HOME}` expansion, and `$TMPDIR` / `${TMPDIR}` when `tmpDir` is given; relative words are not
 * resolved), also the value after `=` in forms such as
 * `FOO=/x` and `--out=/x`. Harmless paths (`/dev/null`, the shell's own streams) are excluded, and the
 * **absolute-path word at the start of the command** (the executable itself, e.g. `/usr/bin/env`) is also
 * excluded, since it is not a path access. Duplicates are included only once.
 *
 * No word is taken from a piece read from text the shell hands to another program — a quoted argument read
 * again or a heredoc body (`programText`). There a word is program text, not a path the shell opens: a lone
 * `/` is Python's operator (T-1108) and `</a>` in a regex gave `/a` an outside-write approval window
 * (T-1109, user decision 2026-11-08). Only the words the shell itself opens are read — command arguments and
 * redirect operands (`ls /`, `cp x /`, `cat < /x`). A plain outside read written inside program text is a
 * path the agent made unidentifiable (spec PM-12); a write there meets the kernel write allowlist, a sealed
 * path the kernel read deny (PM-04, PM-06). Removing the root is refused by `critical-removal.ts`, which keeps
 * its own reading.
 *
 * For the same reason the program operand of a command that takes one is not read (`readProgramOperand`, T-1909):
 * in `awk '/^## a/,/^## b/' f` the shell hands `/^## a/,/^## b/` to awk as its program, and reading it as a path
 * asked for an outside write while a guide was only read. Only that one word is left out; the file operands and
 * redirect operands are read as before, and the write guess and write targets do not change.
 *
 * Brace expansions (T-1724, user decision 2026-11-28): the command as written is read first, then the text
 * `expandShellBraces` writes out is read the same way and only the paths it adds go after (`cat {~/.ssh,x}/id_rsa`
 * adds `~/.ssh/id_rsa`). The written reading stays as it was, so the list only grows — the lexer still cuts a word at
 * a brace (T-1708). One expansion function, so the gate and the removal list cannot read a brace two ways. What it
 * leaves as written (sequence expressions such as `{a..z}`) is not expanded, and a command past its bound is read as
 * written only: the kernel read deny still covers a sealed path (V1 — the cost of a verdict stays bounded).
 *
 * ⚠️ The limitation stands: paths assembled from variables, command substitution, or inside an interpreter
 * are not in the list (spec PM-12).
 * The kernel blocks such writes (the outside-write allowlist).
 */
export function listLiteralPaths(
  command: string,
  params: { readonly homeDir: string; readonly tmpDir?: string },
): string[] {
  const found = new Set<string>();
  readLiteralPaths(command, params, found);
  const expanded = expandShellBraces(command);
  if (expanded !== undefined && expanded !== command) readLiteralPaths(expanded, params, found);
  return [...found];
}

/** Adds to `found` the literal paths of `command` read as written — the reading `listLiteralPaths` describes. */
function readLiteralPaths(
  command: string,
  params: { readonly homeDir: string; readonly tmpDir?: string },
  found: Set<string>,
): void {
  const readings = readShellArgumentReadings(command);
  const executable = leadingWord(command, readings[0]?.words[0]);
  for (const { words, programText } of readings) {
    if (programText) continue;
    const program = readProgramOperand(readCommandPosition(words));
    for (const word of words) {
      if (word === program) continue;
      const token = wordCandidate(word);
      if (!token) continue;
      if (word === executable && !token.assigned && token.candidate.startsWith("/")) continue;
      const resolved = resolveLiteralPath(token.candidate, params.homeDir, params.tmpDir);
      if (!resolved || isHarmlessAbsolutePath(resolved)) continue;
      found.add(resolved);
    }
  }
}

/** `TMPDIR` or `HOME` named without `$`: assigned, exported, read into or unset. */
const MOVES_PREFIX = /(?<![\w$])(?<!\$\{)(?:TMPDIR|HOME)(?!\w)/;

/**
 * The literal paths of `command` that it only **runs**: each stands in the command position of a piece
 * (`readCommandPosition`) and nowhere else in the command (T-2037). Resolved as `listLiteralPaths` resolves them, so
 * the bash gate finds the same string in its path list and can leave out the question about a system program.
 *
 * The list lets something through, so it is read narrowly, and a doubt leaves the path out:
 * - a path that is also an operand, a redirect operand, an assigned value or a word of program text (`x; echo > x`);
 * - an unsure command position (`certain` — an unknown wrapper option, `xargs`);
 * - a command with brace expansions, where the written words are not the words the shell runs;
 * - a command that names `TMPDIR` or `HOME` without `$`: both are placed by their value when the Gateway started, so
 *   after `TMPDIR=/x` the file judged is not the file that runs. Quoted program text counts too, on the asking side.
 */
export function listExecutedPaths(
  command: string,
  params: { readonly homeDir: string; readonly tmpDir?: string },
): string[] {
  if (MOVES_PREFIX.test(command)) return [];
  const expanded = expandShellBraces(command);
  if (expanded !== undefined && expanded !== command) return [];
  const executed = new Set<string>();
  const named = new Set<string>();
  for (const { words, programText } of readShellArgumentReadings(command)) {
    const position = readCommandPosition(words);
    words.forEach((word, index) => {
      const token = wordCandidate(word);
      const resolved = token && resolveLiteralPath(token.candidate, params.homeDir, params.tmpDir);
      if (!token || !resolved) return;
      const runs =
        !programText && index === position.index && position.certain && !token.assigned && word.redirectOperand !== true;
      (runs ? executed : named).add(resolved);
    });
  }
  return [...executed].filter((target) => !named.has(target));
}

/**
 * The word that runs as the command's executable: `first` (the first word read), when nothing but opening
 * parentheses and quotes stands before it in the text (`/usr/bin/env x`, `(/bin/cat x)`, `"/bin/cat" x`).
 * After any other text (`{ /bin/cat x; }`, `FOO=1 /bin/cat x`) nothing is left out, as the whitespace split
 * this replaced left it in.
 */
function leadingWord(command: string, first: ShellArgumentWord | undefined): ShellArgumentWord | undefined {
  if (!first || first.substitutions.length > 0) return undefined;
  return command.trimStart().replace(/^[("']+/, "").startsWith(first.text) ? first : undefined;
}

/**
 * The text of one lexer word that may be a path: leading `=` dropped, and the value after `=` taken in forms
 * such as `FOO=/x` and `--out=/x` (`--out=~/x` is the relative `./~/x`). `assigned` tells whether the `=` form was taken. A word holding a
 * substitution is not literal (`"$(pwd)"/x` keeps only `/x` as text) and gives nothing; the words inside the
 * substitution are read on their own. Shared by `listLiteralPaths` and `listRemovalTargets` so both read a
 * word the same way (a test compares them).
 */
function wordCandidate(word: ShellArgumentWord | undefined): { candidate: string; assigned: boolean } | undefined {
  if (!word || word.substitutions.length > 0) return undefined;
  const cleaned = word.text.replace(/^=+/, "");
  if (!cleaned) return undefined;
  const eq = cleaned.indexOf("=");
  const assigned = eq > 0 && !cleaned.startsWith("/");
  const value = assigned ? cleaned.slice(eq + 1) : cleaned;
  // The shell expands a `~` after `=` only in an assignment (`FOO=~/x`); after an option (`--output=~/f`) it stays
  // text, so the value names the relative `./~/f` (T-1715 — the same reading as the write targets).
  const candidate = assigned && cleaned.startsWith("-") && value.startsWith("~") ? `./${value}` : value;
  return candidate ? { candidate, assigned } : undefined;
}

/** Verbs whose operands are removed or moved away — the vocabulary's deletes and moves (spec PM-23). */
const REMOVAL_VERBS: ReadonlySet<string> = commandsWithEffect(["delete", "move"]);
/**
 * The only words an entry-only operand may stand behind (`sudo rm x`). The entry exemption makes the gate skip
 * judging a link's target, so it lets something through: it stays as narrow as before the shared reading
 * (T-1584, user decision 2026-11-26) — a removal behind any other wrapper or keyword (`nohup rm lnk`,
 * `then rm lnk`) is listed, but its link's target is still judged.
 */
const ENTRY_EXEMPT_PREFIXES: ReadonlySet<string> = new Set(["sudo", "env", "command"]);

/**
 * Resolves the literal paths that are **operands of a removal or move command** (spec PM-23: the
 * temporary zone folder itself may be named by `cd` and `ls` freely, but not deleted or moved).
 *
 * The gate cannot tell `rm` from a write by itself (`guessBashMode`), so this adds the one bit it needs.
 * The pieces are those of `listLiteralPaths` (`readShellArgumentPieces`). In each piece the command word is the
 * one the shared reading finds (`readCommandPosition` — after assignments, reserved words, wrappers such as
 * `sudo`, `nohup`, `xargs` and their options, T-1584), compared by basename with the vocabulary's removal
 * verbs. Its later words, redirect operands included, are read with the same rules and the same resolution as
 * `listLiteralPaths`. Duplicates are included only once.
 *
 * Brace expansions are written out before the command is read (`expandShellBraces`, T-1717), so
 * `rm -rf {/tmp,x}` lists `/tmp` — the lexer alone would have read the text `/tmp,x`. A command whose expansions
 * pass the bound is read as written; the critical-removal guard refuses any removal in it.
 *
 * Flags pick part of the list:
 * - `expandedOnly`: only the paths the expansion adds — those the command as written does not list. The literal
 *   path list adds its own expansions too (T-1724), but reads no quoted program text (`bash -c "rm {a,b}"`), so the
 *   gate still judges these on top of it. Only these: the rest of this list reads that program text again, which the
 *   literal list leaves to the kernel on purpose (T-1109).
 * - `entryOnly`: only operands that act on the entry itself, and only behind `ENTRY_EXEMPT_PREFIXES`. Left out are
 *   the operands that reach through a link: those of a verb that follows links (`shred`, T-631) and any operand
 *   written with a trailing `/` (`rm -r lnk/` deletes the link's target — `followsLastLink`, T-697; both user
 *   decisions 2026-11-05). A path that appears both ways in one command is left out too (`rm l; rm -r l/`): the
 *   operand that follows the link wins, so an entry removal next to it cannot hide the target from the gate.
 * - `followingOnly`: only the operands that reach through a link — the ones whose link target the command
 *   writes. The gate treats a link's target as a clear write only for these (T-1584): `then rm lnk` removes the
 *   link, so its target stays a presumed write and gets no lasting write approval (spec PM-07, PM-08).
 * - `sourcesOnly` / `destinationsOnly` (T-1593): the destination of `mv` is where things go, not something moved
 *   away — moving a file into `/tmp` writes inside the zone, it does not move the zone folder (spec PM-23). The
 *   destination is the word `readMoveDestination` names, resolved alone; its re-read and substituted words stay on
 *   the source side, and an `mv` whose destination is not sure has none, so every operand stays a source as before.
 *   A path that is a source anywhere in the command is in `sourcesOnly`. The default list keeps both: a destination
 *   is still a write the command names.
 *
 * ⚠️ A heuristic, like the rest of this file: paths `xargs` reads from its input and commands that delete
 * contents (`find /tmp -delete`) are not listed. Those still meet the OS (the parent `/` is not writable) and
 * the kernel write allowlist.
 */
export function listRemovalTargets(
  command: string,
  params: {
    readonly homeDir: string;
    readonly tmpDir?: string;
    readonly entryOnly?: boolean;
    readonly followingOnly?: boolean;
    readonly sourcesOnly?: boolean;
    readonly destinationsOnly?: boolean;
    readonly expandedOnly?: boolean;
  },
): string[] {
  const expanded = expandShellBraces(command);
  if (params.expandedOnly === true) {
    if (expanded === undefined || expanded === command) return [];
    const written = new Set(readRemovalTargets(command, params));
    return readRemovalTargets(expanded, params).filter((p) => !written.has(p));
  }
  return readRemovalTargets(expanded ?? command, params);
}

/** `listRemovalTargets` on a command already expanded (or left as written) — the flags as described there. */
function readRemovalTargets(command: string, params: Parameters<typeof listRemovalTargets>[1]): string[] {
  const found = new Set<string>();
  const exempt = new Set<string>();
  const followed = new Set<string>();
  const sources = new Set<string>();
  const destinations = new Set<string>();
  for (const words of readShellArgumentPieces(command)) {
    const reading = readCommandPosition(words);
    if (reading.name === undefined || !REMOVAL_VERBS.has(reading.name)) continue;
    const behindExemptPrefix = words.slice(0, reading.index).every(isSkippedBeforeExemptVerb);
    // `xargs` appends operands from its input after these, so the last one written is not sure to be the destination.
    const destination = reading.name === "mv" && reading.certain ? readMoveDestination(reading.operands) : undefined;
    for (const operand of reading.operands.flatMap(operandWords)) {
      const token = wordCandidate(operand);
      if (!token) continue;
      const resolved = resolveLiteralPath(token.candidate, params.homeDir, params.tmpDir);
      if (!resolved) continue;
      found.add(resolved);
      if (operand === destination) destinations.add(resolved);
      else sources.add(resolved);
      if (behindExemptPrefix) exempt.add(resolved);
      if (reading.followsLink || followsLastLink(token.candidate)) followed.add(resolved);
    }
  }
  if (params.sourcesOnly === true) return [...sources];
  if (params.destinationsOnly === true) return [...destinations];
  if (params.followingOnly === true) return [...followed];
  if (params.entryOnly === true) return [...exempt].filter((p) => !followed.has(p));
  return [...found];
}

/**
 * The words one removal operand may stand for: the word itself, the words its text gives when read again
 * (`rm '/tmp x'` — as `readShellArgumentPieces` reads it), and every word inside its substitutions
 * (`rm $(echo /tmp)` removes what the substitution prints). Over-read on purpose: it keeps each target the
 * whitespace split this replaced found (T-631).
 *
 * A word that reads as itself again is not followed: `${x:-a b}` is one word however often it is read, and following
 * it never ended (T-2303). Reading only drops characters, so every word that is followed is shorter than this one.
 * Such a word names no path here and is passed like `$X` (accepted limit L3 in `shell-command-reading.ts`).
 */
function operandWords(word: ShellArgumentWord): ShellArgumentWord[] {
  const reread = /\s/.test(word.text) ? readShellArgumentPieces(word.text).flat() : [];
  const again = reread.filter((part) => part.text !== word.text);
  return [word, ...[...again, ...word.inner.flat()].flatMap(operandWords)];
}

/**
 * Resolves the operands of a command that writes them (`tee` — `readWrittenOperands`) wherever the command stands in its
 * piece: behind a path (`/usr/bin/tee`), a wrapper (`env tee`, `nice tee`) or an assignment (`A=1 tee`), and in the
 * pieces inside subshells and substitutions (`(env tee x)`), which the argument reading lists on their own (T-1885).
 *
 * The lexer's write targets (`listWriteTargets`) read `tee` operands only when `tee` is the literal first word, and
 * the lexer is left as it is: its other readers judge `tee` in their own way (T-1826 D2). So a check that needs those
 * operands as writes reads the command position itself, as the dangerous-command pre-check does for disk devices
 * (T-1839). The bash gate adds this list to its write targets: on Linux a write to the shell's own `/proc` is refused
 * by that gate alone (`shell-proc-write`), and a `/proc` path that is not a write target is judged a read.
 *
 * Dash words are options and are left out, as the lexer reads `tee` operands; redirect operands are opened by the
 * shell, not by the command (the redirect's own target is in `listWriteTargets`). Each word is resolved exactly as
 * `listLiteralPaths` resolves it (`wordCandidate`, `resolveLiteralPath`), so the gate finds the same string in its
 * path list; harmless paths (`/dev/null`, the shell's streams) and relative words give nothing. Brace expansions and
 * program text handed to an interpreter (`bash -c 'tee x'`) are not read (accepted limits L1, L6).
 */
export function listOperandWriteTargets(
  command: string,
  params: { readonly homeDir: string; readonly tmpDir?: string },
): string[] {
  const found = new Set<string>();
  for (const words of readShellArguments(command)) {
    for (const { word, dashWord, redirectOperand } of readWrittenOperands(readCommandPosition(words))) {
      if (redirectOperand || dashWord) continue;
      const token = wordCandidate(word);
      if (!token) continue;
      const resolved = resolveLiteralPath(token.candidate, params.homeDir, params.tmpDir);
      if (!resolved || isHarmlessAbsolutePath(resolved)) continue;
      found.add(resolved);
    }
  }
  return [...found];
}

/**
 * Whether a word before the verb keeps its operands entry-exempt: a flag, an assignment or one of
 * `ENTRY_EXEMPT_PREFIXES` — the skip rule the removal list had before the shared reading, kept for the exemption.
 */
function isSkippedBeforeExemptVerb(word: ShellArgumentWord): boolean {
  const text = wordCandidate(word)?.candidate ?? "";
  const base = text.split("/").pop() ?? text;
  return text.startsWith("-") || /^[A-Za-z_]\w*=/.test(word.text) || ENTRY_EXEMPT_PREFIXES.has(base);
}

/**
 * Shell syntax that can lead to writes: redirects (excluding fd duplication like `2>&1`) and, as a whole word anywhere,
 * a command that writes its operands (`tee` — `OPERAND_WRITING_COMMANDS`, plain letters).
 */
const WRITE_SYNTAX = new RegExp(String.raw`(?:^|[^0-9&])>{1,2}(?!&)|\b(?:${[...OPERAND_WRITING_COMMANDS].join("|")})\b`);
/**
 * Syntax that hides a command or a second line from the first-word check, in a single or a chained command:
 * line breaks (a second command line), command substitution and process substitution.
 */
const HIDDEN_COMMAND = /[\n\r`]|\$\(|<\(|>\(/;
/** Chaining that marks a command as chained (and so judged piece by piece). */
const CHAINING = /[|;&]/;
/** The only separators a chained read may use (T-293). `||`, `|&` and `;;` leave an empty or `&` piece. */
const READ_SEPARATORS = /&&|[;|]/;

/**
 * Estimates whether a bash command only **reads** paths (Phase B D-B6).
 *
 * A single command is `"read"` only when its first word is in `readonlyCommands` (the gate's list, built from the
 * vocabulary) and there are no redirects, `tee`, line breaks or substitution. A listed command given one of its writing
 * options (`find -delete`, `-exec`, `-fprint` and the like — the vocabulary's writing options, T-299) is not a read.
 *
 * A chained command (T-293, user decision 2026-11-01) is `"read"` only when it is cut by `;`, `|` and `&&`
 * alone and **every** piece is such a read. Anything that makes the cut unsure keeps it a write, as before:
 * any `>` at all (also `2>`, `&>`, `>&`), `tee`, a `&` left after `&&` (background, `|&`), an empty piece
 * (`||`, `;;`, a trailing `;`), line breaks and substitution. Quotes are not parsed: a quoted `;` or `|`
 * cuts a piece whose first word is not on the list (`echo "a; rm b"` → `rm b"`), so it falls to a write.
 * Without this, `tail <guide>/x; wc -l <guide>/x` was judged a write of the guide folder and refused (PM-21).
 *
 * Everything else is `"write"`. A write grant includes reads, so a wrong guess asks too broadly.
 * Write commands that only read an outside path, such as `cp <outside> ./x`, also ask as writes
 * (an accepted over-approval). Paths written by a redirect or `tee` are judged as writes by the gate
 * whatever this guess is (`listWriteTargets`).
 */
export function guessBashMode(
  command: string,
  readonlyCommands: ReadonlySet<string>,
): "read" | "write" {
  if (HIDDEN_COMMAND.test(command)) return "write";
  const trimmed = command.trim();
  if (WRITE_SYNTAX.test(trimmed)) return "write";
  if (!CHAINING.test(trimmed)) return isReadOnlyPiece(trimmed, readonlyCommands) ? "read" : "write";
  if (trimmed.includes(">")) return "write";
  const pieces = trimmed.split(READ_SEPARATORS);
  return pieces.every((piece) => !piece.includes("&") && isReadOnlyPiece(piece.trim(), readonlyCommands))
    ? "read"
    : "write";
}

/**
 * One command whose first word (by basename) is on the read-only list **and** reads in the shared vocabulary
 * (`SHELL_COMMANDS`, T-1584), none of whose arguments is a writing option for that command. Both conditions only
 * narrow a read: a name the vocabulary does not call a read stays a write whatever the caller's list says. The
 * writing options (T-299, user decision 2026-11-01 — `find -delete`, `-exec` …) come from the vocabulary rather
 * than from the gate's list, so a caller that forgets them cannot open a write. Whether an argument may be one —
 * hidden behind globs, braces or a variable as well — is `mayBeWritingOption`, the judgement the file-change sign
 * shares (T-1691). The piece is still cut on
 * whitespace, not by the lexer: reading quotes would turn `echo "a; rm b"` into a read.
 */
function isReadOnlyPiece(piece: string, readonlyCommands: ReadonlySet<string>): boolean {
  const [first = "", ...rest] = piece.split(/\s+/);
  const base = first.split("/").pop() ?? first;
  if (base.length === 0 || !readonlyCommands.has(base)) return false;
  if (SHELL_COMMANDS.get(base)?.effect !== "read") return false;
  const writing = writingOptionPattern(base);
  return writing === undefined || !rest.some((token) => mayBeWritingOption(token, writing));
}
