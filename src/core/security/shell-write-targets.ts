/**
 * core/security/shell-write-targets.ts
 *
 * Reads **which words a bash command writes to** — pure, no IO. The one shell lexer of the security checks:
 * the bash gate takes its write targets from here (`listWriteTargets`), and the cron pre-check's guess of
 * the shell folder walks the same pieces (`core/cron/probe-shell-position.ts`). Keeping one reading means
 * quotes, heredocs and descriptor duplication are handled the same way for both (T-197).
 *
 * The same lexer gives a second reading, `readShellCommands`, for the guard against deleting critical
 * paths (`core/security/critical-removal.ts`). That guard over-rejects on purpose, so its reading treats
 * more text as commands; the rules for quotes, escapes, redirects and separators are shared. The two
 * readings were compared on one table before they were merged (T-584,
 * `test/core/security/shell-lexer-readings.test.ts`).
 *
 * A third reading, `readShellArguments`, is the command reading with redirect operands kept; the literal path
 * list and the removal targets of `path-escape.ts` read words through it instead of splitting on spaces
 * (T-631, compared with the old split on `test/core/security/path-escape-readings.test.ts`).
 *
 * `readShellArgumentPieces` is that reading with every word that has whitespace in it read again, for the
 * two checks that read arguments: `path-escape.ts` and the skeleton guard of `core/projects/workspace-rules.ts`.
 * One function so both read a quoted command the same way (T-763). `readShellArgumentReadings` gives the same
 * pieces, each marked when it was read from a quoted argument read again or a heredoc body (T-1108).
 *
 * `writesThroughRedirect` asks whether a command writes a file through a redirect at all, for the protected-set
 * check (`core/security/protected-paths.ts`, T-1234): the write targets of this reading, plus the quoted words
 * and heredoc bodies it skips read again.
 *
 * ## What counts as a write target
 *
 * - The word after a write redirect: `>`, `>>`, `>|`, `&>`, `&>>`, `N>`, `N>>`.
 * - The word after `>&` (also `N>&`) unless it is a literal descriptor: digits, digits then `-`, or `-`
 *   (`>&2`, `2>&1`, `>&2-`, `>&-`). bash opens any other word as a file, like `&>` (T-777) — `echo x >&f`
 *   writes `f`. A word that is not literal (`>&$fd`) may name a file, so it counts. `N>&file` and `>>&` are
 *   errors in bash and never run; they count too, which can only refuse more.
 * - The word after `<>` (also `N<>`): bash opens it for reading and writing and creates it (T-797) —
 *   `echo x <>f` makes `f`. Unlike `>&` there is no descriptor form, so `<>2` names the file `2`.
 * - The operands of a piece whose first word writes its operands (`tee` — `readWrittenOperands`), flags excluded.
 * - The value of a writing option the vocabulary marks as naming the file written (`curl -o f`, `--output=f`,
 *   `wget -O f` — `readFlagWrittenFiles`, T-1696, T-1697), and the file operands a writing flag edits in place
 *   (`sed -i s/a/b/ f`, the script told apart — `readOperandWrittenFiles`, T-1698), with the command read behind
 *   wrappers and keywords. The cron pre-check used to
 *   add these on its own, so the real run's gate judged `curl -o <path>` by its guess of the command's mode while
 *   the pre-check called it a clear write; now every reader of the targets gets them from here.
 *
 * The command is cut into pieces at `&&`, `||`, `;`, `|`, `&` and newlines. Quotes are honored
 * (`echo "a > b"` has no redirect) and heredoc bodies are skipped.
 *
 * Each piece also keeps its `source` (the text as written plus the bodies of the heredocs it opens) and
 * whether a pipe ends it (`piped`), for the readers that look past write targets (`private-file-write.ts`, the
 * elevated-exec policy).
 * These two fields never change which words are targets.
 *
 * ## What is not read
 *
 * - Targets built from variables, substitutions or globs are not literal. The exceptions are a leading
 *   `$HOME` / `${HOME}` with nothing else expanded, marked `homePrefixed`, and a leading `$TMPDIR` / `${TMPDIR}`
 *   the same way, marked `tmpPrefixed` (T-077), so `listWriteTargets` can place them the way
 *   `resolveLiteralPath` places them elsewhere. The two marks are kept apart: other readers of `homePrefixed`
 *   (`private-file-write.ts`) keep reading a `$TMPDIR` target as not literal.
 * - Inside a subshell or substitution (`( … )`, `$( … )`, backticks, also inside double quotes) the text is
 *   read again with this same reading, and the write targets found there go to `nestedWriteTargets` of the
 *   piece that holds it (T-633). They are kept apart from `writeTargets` because a `cd` inside may have moved
 *   the shell first: only readers that do not place relative targets (`listWriteTargets`) use them. A piece
 *   made only of a subshell always exists, with no words and its text as written in `source`, so that a reader
 *   of `source` sees the inside like the command reading does (T-682). The inner text of `$( … )` and `( … )`
 *   ends where the command reading ends it — a quoted `)` does not close it (T-683, compared on
 *   `test/core/security/shell-lexer-readings.test.ts`); only when that reading never closes is the plain count
 *   of parentheses used. A backtick ends at the next backtick, as in the shell. The piece records whether such
 *   a part moves the shell (`hiddenMove`).
 * - This is a small lexer, not a shell parser: anything it does not understand ends up as an ordinary word.
 *   `mayMisreadShellText` tells whether a command holds one of the places where that can hide what runs (T-2284).
 */
import type {
  ShellArgumentWord,
  ShellCommandReading,
  ShellCommandWord,
  ShellPiece,
  ShellWord,
} from "../../contracts/security/shell-reading.js";
import { isHarmlessAbsolutePath, resolveLiteralPath } from "./literal-path.js";
import {
  readCommandPosition,
  readFlagWrittenFiles,
  readOperandWrittenFiles,
  readWrittenOperands,
} from "./shell-command-reading.js";

// The result shapes live in contracts so the policy context can carry a reading (T-1585).
export type { ShellArgumentWord, ShellCommandWord, ShellWord };


type Token =
  | ({
      readonly kind: "word";
      readonly substitutions: readonly number[];
      /** Command and argument readings: the pieces read inside this word's substitutions. */
      readonly inner: readonly ShellArgumentWord[][];
      /** Command and argument readings: the word ends inside a heredoc body (set only when true). */
      readonly heredocBody?: true;
    } & ShellWord)
  | { kind: "separator"; readonly at: number; end: number; readonly pipe: boolean }
  | { readonly kind: "write-redirect" }
  /** `>&`: the next word is a descriptor or a file — `readShellPieces` decides once the word is read. */
  | { readonly kind: "dup-redirect" }
  | { readonly kind: "other-redirect" };

const MOVE_WORD = /(?:^|[^\w-])(?:cd|pushd|popd)(?:$|[^\w-])/;
const GLOB_CHARS = new Set(["*", "?", "["]);
/** The operand of `>&` that bash reads as a descriptor rather than a file. */
const DESCRIPTOR_OPERAND = /^(?:\d+-?|-)$/;
const HOME_PREFIX = /^(?:\$HOME|\$\{HOME\})(?=[/\s;&|<>()"'`]|$)/;
const TMPDIR_PREFIX = /^(?:\$TMPDIR|\$\{TMPDIR\})(?=[/\s;&|<>()"'`]|$)/;
/** A heredoc delimiter word, optionally quoted. */
const HEREDOC_DELIMITER = /^(['"]?)([^\s'"<>;&|()]+)\1/;

/**
 * The absolute paths a command clearly writes: write targets (also those inside subshells and substitutions) that are literal (`~`, `$HOME`, `${HOME}`
 * or absolute), resolved by `resolveLiteralPath`. Relative targets are left out — only the shell's
 * folder gives them meaning (T-071). Harmless paths (`/dev/null`, the shell's own streams — `isHarmlessAbsolutePath`) are left out like everywhere else. Without a `homeDir`,
 * home-prefixed targets are not placed; without a `tmpDir` (the `$TMPDIR` zone root), `$TMPDIR`-prefixed ones
 * are not. Duplicates appear once, in reading order.
 */
export function listWriteTargets(
  command: string,
  params: { readonly homeDir: string; readonly tmpDir?: string },
): string[] {
  const found = new Set<string>();
  for (const piece of readShellPieces(command)) {
    for (const word of [...piece.writeTargets, ...piece.nestedWriteTargets]) {
      if (!word.literal && !word.homePrefixed && !word.tmpPrefixed) continue;
      const homeShaped = word.homePrefixed || word.text.startsWith("~");
      if (homeShaped && !params.homeDir) continue;
      const resolved = resolveLiteralPath(word.text, params.homeDir, params.tmpDir);
      if (resolved === undefined || isHarmlessAbsolutePath(resolved)) continue;
      found.add(resolved);
    }
  }
  return [...found];
}

/** Cuts a command into pieces and sorts each piece's words into command words and write targets. */
export function readShellPieces(command: string): ShellPiece[] {
  return readWritePieces(command).map(({ unread: _unread, ...piece }) => piece);
}

/** Deepest re-read `writesThroughRedirect` follows before it calls the command a write. */
const MAX_REDIRECT_REREAD_DEPTH = 8;

/**
 * Whether the command writes a file through a redirect, as far as this lexer can tell (T-1234). True when a
 * piece, or a subshell or substitution in it, has a write target that is not a harmless path: `>f`, `>>f`,
 * `&>f`, `>&f`, `<>f`, and a target that is not literal (`>$f`), which may name any file. `2>&1`, `>&2` and
 * `2>/dev/null` write no file, so they are not writes.
 *
 * The write reading skips text a shell may still run: a quoted argument (`bash -c "echo x > f"`,
 * `awk '{print > "f"}'`) and a heredoc body (`bash <<EOF`). Such text that holds `>` is read again the same
 * way, so a redirect written there counts too — the guard that used `>` anywhere as its sign caught those, and
 * this reading must not refuse less of them. Past `MAX_REDIRECT_REREAD_DEPTH` re-reads the command counts as a
 * write: an unread rest is closed, never opened.
 *
 * `tee` operands are write targets of the pieces as well; they count here like any other target.
 */
export function writesThroughRedirect(command: string, depth = 0): boolean {
  if (depth > MAX_REDIRECT_REREAD_DEPTH) return true;
  for (const piece of readWritePieces(command)) {
    if ([...piece.writeTargets, ...piece.nestedWriteTargets].some((word) => !isHarmlessTarget(word))) return true;
    for (const text of piece.unread) {
      if (text !== command && writesThroughRedirect(text, depth + 1)) return true;
    }
  }
  return false;
}

/** A literal absolute target the shell writes no file through (`/dev/null`, its own streams). */
function isHarmlessTarget(word: ShellWord): boolean {
  return word.literal && word.text.startsWith("/") && isHarmlessAbsolutePath(word.text);
}

/**
 * A piece of the write reading plus `unread`: text in it that holds `>` but was not read as redirects — the
 * words (quotes removed), the bodies of the heredocs the piece opens, and the same texts of its subshells and
 * substitutions. Only `writesThroughRedirect` reads it; `readShellPieces` drops it.
 */
type WritePiece = ShellPiece & { readonly unread: readonly string[] };

function readWritePieces(command: string): WritePiece[] {
  const pieces: WritePiece[] = [];
  const { tokens: allTokens, heredocBodies, nestedWrites, nestedUnread, subshells } = tokenize(command);
  for (const { tokens, source, piped, nestedWriteTargets, heredocBody, nestedUnreadTexts } of splitPieces(
    allTokens,
    command,
    heredocBodies,
    nestedWrites,
    nestedUnread,
    subshells,
  )) {
    const unread: string[] = [...nestedUnreadTexts];
    if (heredocBody !== undefined && heredocBody.includes(">")) unread.push(heredocBody);
    const words: ShellWord[] = [];
    const writeTargets: ShellWord[] = [];
    let expectWriteTarget = false;
    let expectDupOperand = false;
    let expectOtherOperand = false;
    let hiddenMove = false;
    for (const token of tokens) {
      if (token.kind === "write-redirect") {
        expectWriteTarget = true;
        continue;
      }
      if (token.kind === "dup-redirect") {
        expectDupOperand = true;
        continue;
      }
      if (token.kind === "other-redirect") {
        expectOtherOperand = true;
        continue;
      }
      if (token.kind !== "word") continue;
      if (token.text.includes(">")) unread.push(token.text);
      const word: ShellWord = {
        text: token.text,
        literal: token.literal,
        homePrefixed: token.homePrefixed,
        tmpPrefixed: token.tmpPrefixed,
        hiddenMove: token.hiddenMove,
      };
      if (word.hiddenMove) hiddenMove = true;
      if (expectWriteTarget) {
        writeTargets.push(word);
        expectWriteTarget = false;
      } else if (expectDupOperand) {
        if (!(word.literal && DESCRIPTOR_OPERAND.test(word.text))) writeTargets.push(word);
        expectDupOperand = false;
      } else if (expectOtherOperand) {
        expectOtherOperand = false;
      } else {
        words.push(word);
      }
    }
    const reading = readCommandPosition(words);
    const first = words[0];
    // Only a first word that is the bare name: `/usr/bin/tee` and `env tee` are left to the checks that read the
    // command position themselves, since every reader of these targets would change with them (T-1826 D2).
    if (first?.literal && first.text === reading.name) {
      for (const { word, dashWord } of readWrittenOperands(reading)) if (!dashWord) writeTargets.push(word);
    }
    writeTargets.push(...optionValueTargets(reading));
    pieces.push({ words, writeTargets, nestedWriteTargets, hiddenMove, source, piped, unread });
  }
  return pieces;
}

/**
 * The files a piece writes through the value of a writing option the vocabulary names (`curl -o f`, `wget -O f`,
 * `readFlagWrittenFiles` — T-1696), in command position behind wrappers and keywords as well. A value standing as
 * its own word is that word. A value attached to its option (`-o/a/f`, `--output=/a/f`) keeps the word's `literal`
 * and `hiddenMove` but is never home- or `$TMPDIR`-prefixed: the word's marks describe its start, which is the
 * option, so such a value is placed only when literal — narrower than a redirect, never wider than no target.
 * An attached value that starts with `~` is not the home either: the shell expands `~` only at the start of a word
 * (and after `=` in an assignment), so `--output=~/f` writes `./~/f` and is named that way — a relative target.
 * `-` (standard output) names no file. The file operands a writing flag edits in place (`sed -i s/a/b/ f` —
 * `readOperandWrittenFiles`, T-1698) follow the values; each is its own word.
 */
function optionValueTargets(reading: ShellCommandReading<ShellWord>): ShellWord[] {
  return [...readFlagWrittenFiles(reading), ...readOperandWrittenFiles(reading)].flatMap((file): ShellWord[] => {
    if (file.text === "-" || file.text === "") return [];
    if (file.text === file.word.text) return [file.word];
    // bash expands no `~` after the option in the same word, so the file is the relative `./~/…` (T-1715).
    const text = file.text.startsWith("~") ? `./${file.text}` : file.text;
    return [{ ...file.word, text, homePrefixed: false, tmpPrefixed: false }];
  });
}

type RawPiece = {
  readonly tokens: Token[];
  readonly source: string;
  readonly piped: boolean;
  readonly nestedWriteTargets: readonly ShellWord[];
  /** The bodies of the heredocs the piece opens, joined (undefined when it opens none). */
  readonly heredocBody: string | undefined;
  /** `WritePiece.unread` of the piece's subshells and substitutions. */
  readonly nestedUnreadTexts: readonly string[];
};

/**
 * `heredocBodies` and `nestedWrites` are keyed by the ordinal of the piece (separators counted from 0) that
 * opens the heredoc or holds the subshell or substitution; `subshells` holds the ordinals of pieces with a
 * subshell. A piece with no tokens is kept when it holds a subshell.
 */
function splitPieces(
  tokens: readonly Token[],
  command: string,
  heredocBodies: ReadonlyMap<number, string>,
  nestedWrites: ReadonlyMap<number, ShellWord[]>,
  nestedUnread: ReadonlyMap<number, string[]>,
  subshells: ReadonlySet<number>,
): RawPiece[] {
  const pieces: RawPiece[] = [];
  let current: Token[] = [];
  let ordinal = 0;
  let start = 0;
  const close = (end: number, piped: boolean): void => {
    const nestedWriteTargets = nestedWrites.get(ordinal) ?? [];
    if (current.length > 0 || nestedWriteTargets.length > 0 || subshells.has(ordinal)) {
      const body = heredocBodies.get(ordinal);
      pieces.push({
        tokens: current,
        source: command.slice(start, end) + (body === undefined ? "" : `\n${body}`),
        piped,
        nestedWriteTargets,
        heredocBody: body,
        nestedUnreadTexts: nestedUnread.get(ordinal) ?? [],
      });
    }
    current = [];
    ordinal += 1;
  };
  for (const token of tokens) {
    if (token.kind === "separator") {
      close(token.at, token.pipe);
      start = token.end;
    } else {
      current.push(token);
    }
  }
  close(command.length, false);
  return pieces;
}

/**
 * The **command reading** of the same lexer: every piece of text that could run as a command, as a list of
 * words (redirect operands left out). It reads more than `readShellPieces`, on purpose — it is for a guard
 * that would rather over-reject (`critical-removal.ts`):
 *
 * - the inside of `$( … )`, backticks and `( … )` is read as its own pieces, listed before the piece that
 *   holds it; the word that held one records where (`substitutions`)
 * - `(`, `)`, `{`, `}` end a piece wherever they stand (`${…}` stays one word)
 * - heredoc bodies and the text after `#` are read as commands
 * - a backslash-newline inside double quotes is removed, as the shell does (the write reading keeps the
 *   newline — merging that one rule would make one of the two guards miss a case it catches today, T-584)
 */
export function readShellCommands(command: string): ShellCommandWord[][] {
  return commandPieces(tokenize(command, "commands"), "commands");
}

/**
 * The **argument reading**: the command reading with redirect operands kept as ordinary words, in place
 * (`cat < /x` is `cat`, `/x`), and each word knowing the pieces of its own substitutions (`inner`). It is
 * for the literal path list and the removal targets (`path-escape.ts`), which judge every word the shell
 * may open, the operand of `<`, `>` or `<<<` included, and the output of `rm $(echo /x)` (T-631).
 */
export function readShellArguments(command: string): ShellArgumentWord[][] {
  return commandPieces(tokenize(command, "arguments"), "arguments");
}

/**
 * The pieces of the argument reading (`readShellArguments`), and, for every word that has whitespace in it,
 * the pieces of that word's text read again the same way (recursively), right after the piece that holds it.
 *
 * A quoted argument with spaces may be shell text another program runs (`bash -c "cd x; rm -rf /tmp"`,
 * `ssh host "cat /etc/x"`), and the whitespace split and regular expressions this replaced read its inside as
 * words. Reading it again keeps every path, removal and skeleton move they found (T-631, T-698) — an
 * over-read on purpose, the side the guards lean to. A word is a part of the text it came from (quotes and
 * escapes are dropped, never added), and a word equal to its whole text is not read again, so the recursion
 * ends.
 */
export function readShellArgumentPieces(command: string): ShellArgumentWord[][] {
  return readShellArgumentReadings(command).map((reading) => reading.words);
}

/**
 * One piece of `readShellArgumentReadings`. `programText` tells that the piece was read from text the shell
 * hands to another program instead of running it as words of this command: a quoted argument read again, or
 * a line of a heredoc body. Such text is usually Python or sed, where a lone `/` is an operator, so the literal
 * path list does not take a word made only of slashes from it (T-1108, user decision 2026-11-08). Every piece
 * read inside such text is marked too. The pieces of a substitution inside a heredoc body are not: the shell
 * runs those.
 */
export type ShellArgumentReading = { readonly words: ShellArgumentWord[]; readonly programText: boolean };

/** `readShellArgumentPieces` with each piece marked by where it was read (`ShellArgumentReading`). */
export function readShellArgumentReadings(command: string): ShellArgumentReading[] {
  return readArgumentsAgain(command, false);
}

function readArgumentsAgain(command: string, programText: boolean): ShellArgumentReading[] {
  const readings: ShellArgumentReading[] = [];
  for (const { words, heredocBody } of commandReadings(tokenize(command, "arguments"), "arguments")) {
    readings.push({ words, programText: programText || heredocBody });
    for (const word of words) {
      if (/\s/.test(word.text) && word.text !== command) readings.push(...readArgumentsAgain(word.text, true));
    }
  }
  return readings;
}

/** Inside a `${` read up to the first `}`: what the shell may end elsewhere, or runs. */
const EXPANSION_READ_SHORT = /['"`]|\\$|\$[({]|[<>]\(/;
/** What runs in a heredoc body whose delimiter is not quoted, `${…}` included. */
const RUNS_IN_BODY = /\$\(|`/;

/**
 * Whether the argument reading may have taken text the shell runs for a part of a word or a heredoc body (T-2284).
 * The words stay as they are; a reader that lets something pass because of what a command is asks this first.
 * True for:
 * - a `#` that starts a word: the shell stops there, this reading goes on, so `# it's` opens a quote and `# <<X` a
 *   heredoc that are not there;
 * - a quote that never closes, and `$'…'` closed right after a backslash (`$'a\'b'` goes on in the shell);
 * - `$[` outside quotes: `$[1<<2]` is old arithmetic, not a heredoc. `((a<<2))` too;
 * - a `${…}` that this reading ends at the first `}` though the shell may go on, or whose inside runs something (T-2286):
 *   one with a quote, a substitution, another `${` or `\}` in it (`EXPANSION_READ_SHORT`). Inside double quotes, where
 *   substitutions are read, only one with a quote in it;
 * - a backtick substitution with a backslash the shell drops before it reads the inside (`` `echo \\'` `` runs `echo \'`),
 *   or with a quote that takes in the closing backtick;
 * - a `$(…)` that holds a `case` (its `)` is taken for the end) or a parenthesis in a heredoc body;
 * - a heredoc delimiter that is not one plain or wholly quoted word (`<<\EOF`, `<<E"OF"`): the end of the body is not
 *   found, so the commands after it look like the body.
 *
 * A heredoc body is text, so there these count only when what was read takes in something that runs: the text after the
 * body, or a substitution in it. Too often true is fine (`$'a\\'` is read correctly).
 */
export function mayMisreadShellText(command: string): boolean {
  return tokenize(command, "arguments").misread;
}

function commandPieces(lexed: Lexed, reading: "commands" | "arguments"): ShellArgumentWord[][] {
  return commandReadings(lexed, reading).map((piece) => piece.words);
}

/**
 * The pieces of a command or argument reading, each marked by whether its words stand in a heredoc body
 * (a body line is always its own piece). Pieces read inside substitutions are never marked.
 */
function commandReadings(
  lexed: Lexed,
  reading: "commands" | "arguments",
): { words: ShellArgumentWord[]; heredocBody: boolean }[] {
  const pieces: { words: ShellArgumentWord[]; heredocBody: boolean }[] = [];
  let words: ShellArgumentWord[] = [];
  let heredocBody = false;
  let ordinal = 0;
  let skipNext = false;
  let afterRedirect = false;
  const close = (): void => {
    pieces.push(...(lexed.nested.get(ordinal) ?? []).map((nested) => ({ words: nested, heredocBody: false })));
    if (words.length > 0) pieces.push({ words, heredocBody });
    words = [];
    heredocBody = false;
    skipNext = false;
    afterRedirect = false;
    ordinal += 1;
  };
  for (const token of lexed.tokens) {
    if (token.kind === "separator") close();
    else if (token.kind !== "word") {
      skipNext = reading === "commands";
      afterRedirect = true;
    } else if (skipNext) {
      skipNext = false;
      afterRedirect = false;
    } else {
      if (words.length === 0) heredocBody = token.heredocBody === true;
      const word = { text: token.text, substitutions: token.substitutions, inner: token.inner };
      words.push(afterRedirect ? { ...word, redirectOperand: true } : word);
      afterRedirect = false;
    }
  }
  close();
  return pieces;
}

/**
 * Which reading the lexer produces. All share the rules for quotes, escapes, redirect operators, file
 * descriptors and separators; they differ only in what counts as command text (see `readShellCommands`).
 * `arguments` lexes exactly like `commands`; only `commandPieces` keeps the redirect operands.
 */
type Reading = "writes" | "commands" | "arguments";

type Lexed = {
  readonly tokens: Token[];
  readonly heredocBodies: Map<number, string>;
  /** Command reading only: pieces read inside substitutions, keyed by the ordinal of the piece holding them. */
  readonly nested: Map<number, ShellArgumentWord[][]>;
  /** Write reading only: write targets read inside subshells and substitutions, keyed the same way. */
  readonly nestedWrites: Map<number, ShellWord[]>;
  /** Write reading only: `WritePiece.unread` of subshells and substitutions, keyed the same way. */
  readonly nestedUnread: Map<number, string[]>;
  /** Write reading only: ordinals of the pieces that hold a subshell. */
  readonly subshells: Set<number>;
  /** Index just past the character that closed this nested read (or the end of the command). */
  readonly end: number;
  /** A nested read met its closing character before the end of the command. */
  readonly closed: boolean;
  /** Command and argument readings: see `mayMisreadShellText`. Substitutions read inside count. */
  readonly misread: boolean;
};

/**
 * The one shell lexer: words (with quotes removed), separators and redirects. Only what the readers above
 * need — it is not a shell parser, and anything it does not understand ends up as an ordinary word.
 *
 * In the command reading a substitution is read by calling this again from just inside it, with `stop`
 * set to the character that closes it.
 */
function tokenize(command: string, reading: Reading = "writes", start = 0, stop?: ")" | "`"): Lexed {
  const commands = reading !== "writes";
  const tokens: Token[] = [];
  const pendingHeredocs: { delimiter: string; stripTabs: boolean; quoted: boolean; owner: number }[] = [];
  const heredocBodies = new Map<number, string>();
  const nested = new Map<number, ShellArgumentWord[][]>();
  const nestedWrites = new Map<number, ShellWord[]>();
  const nestedUnread = new Map<number, string[]>();
  const subshells = new Set<number>();
  let separators = 0;
  let text = "";
  let started = false;
  let literal = true;
  let homeLead = false;
  let tmpLead = false;
  let hiddenMove = false;
  let substitutions: number[] = [];
  let inner: ShellArgumentWord[][] = [];
  let groupDepth = 0;
  let closed = false;
  let i = start;
  /** Command and argument readings: index just past the last heredoc body seen so far (-1 when none). */
  let bodyEnd = -1;
  /** Whether the shell runs the substitutions in that body: its delimiter is not quoted. */
  let bodyRuns = false;
  let misread = false;

  /** Notes a quote that opens at `open` and was read up to `end` (`mayMisreadShellText`). */
  const noteQuote = (open: number, end: number, complete: boolean): void => {
    if (open >= bodyEnd) misread ||= !complete;
    else misread ||= end > bodyEnd || RUNS_IN_BODY.test(command.slice(open, end));
  };
  /** Notes an expansion or a substitution read from `open` up to `end`; `unsure` when the shell may read it otherwise. */
  const noteExpansion = (open: number, end: number, unsure: boolean): void => {
    if (open >= bodyEnd) misread ||= unsure;
    else misread ||= end > bodyEnd || (bodyRuns && unsure);
  };
  const endWord = (): void => {
    if (started) {
      tokens.push({
        kind: "word",
        text,
        literal: literal && !homeLead && !tmpLead,
        homePrefixed: literal && homeLead,
        tmpPrefixed: literal && tmpLead,
        hiddenMove,
        substitutions,
        inner,
        ...(commands && i <= bodyEnd ? { heredocBody: true as const } : {}),
      });
    }
    text = "";
    started = false;
    literal = true;
    homeLead = false;
    tmpLead = false;
    hiddenMove = false;
    substitutions = [];
    inner = [];
  };
  const separate = (length: number, pipe: boolean): void => {
    endWord();
    tokens.push({ kind: "separator", at: i, end: i + length, pipe });
    separators += 1;
    i += length;
  };
  /** Command reading: reads the substitution that starts at `from` (just inside it) as its own pieces. */
  const readSubstitution = (from: number, closer: ")" | "`"): void => {
    const innerReading = reading === "writes" ? "commands" : reading;
    const lexed = tokenize(command, innerReading, from, closer);
    const pieces = commandPieces(lexed, innerReading);
    misread ||= lexed.misread;
    const holdsCase = lexed.tokens.some((token) => token.kind === "word" && token.text === "case");
    const unsure = closer === "`" ? backtickReadsOtherwise(command, from, lexed.end) : !lexed.closed || holdsCase;
    noteExpansion(from, lexed.end, unsure);
    nested.set(separators, [...(nested.get(separators) ?? []), ...pieces]);
    inner = [...inner, ...pieces];
    i = lexed.end;
    literal = false;
    started = true;
    substitutions.push(text.length);
  };
  /**
   * A leading `$HOME` / `${HOME}` or `$TMPDIR` / `${TMPDIR}` at `i`: consumed as text without marking the word
   * non-literal, and marked by which of the two it is.
   */
  const takeHomePrefix = (): boolean => {
    if (text !== "" || !literal) return false;
    const rest = command.slice(i);
    const home = HOME_PREFIX.exec(rest);
    const temp = home ? null : TMPDIR_PREFIX.exec(rest);
    const match = home ?? temp;
    if (!match) return false;
    text += match[0];
    if (home) homeLead = true;
    else tmpLead = true;
    started = true;
    i += match[0].length;
    return true;
  };
  /**
   * Write reading: notes what the inner text of a subshell or substitution moves and writes. Its write
   * targets (and theirs, nested) belong to the piece being read now.
   */
  const readInner = (inner: string): void => {
    if (MOVE_WORD.test(inner)) hiddenMove = true;
    const innerPieces = readWritePieces(inner);
    const found = innerPieces.flatMap((piece) => [...piece.writeTargets, ...piece.nestedWriteTargets]);
    if (found.length > 0) nestedWrites.set(separators, [...(nestedWrites.get(separators) ?? []), ...found]);
    const unread = innerPieces.flatMap((piece) => piece.unread);
    if (unread.length > 0) nestedUnread.set(separators, [...(nestedUnread.get(separators) ?? []), ...unread]);
  };
  /**
   * Write reading: the inner text of the substitution or subshell whose body starts at `from`, moving `i`
   * past it. The end is where the command reading closes it, so a quoted `)` or one inside `${…}` or a
   * backtick does not end it (T-683). When that reading does not close (an unclosed quote or parenthesis),
   * the plain parenthesis count below is kept: it can only read more of the text as outside commands, so
   * the guard never reads fewer write targets than before.
   */
  const readInnerText = (from: number): string => {
    const lexed = tokenize(command, "commands", from, ")");
    if (!lexed.closed) return readBalanced(from);
    i = lexed.end;
    return command.slice(from, lexed.end - 1);
  };
  /** Reads up to the parenthesis that closes the one before `start`, quotes not read; returns the inner text. */
  const readBalanced = (from: number): string => {
    let depth = 1;
    let j = from;
    while (j < command.length && depth > 0) {
      const c = command[j];
      if (c === "\\") j += 1;
      else if (c === "(") depth += 1;
      else if (c === ")") depth -= 1;
      j += 1;
    }
    const inner = command.slice(from, depth === 0 ? j - 1 : j);
    i = j;
    return inner;
  };
  /** Skips heredoc bodies that start after the newline at `i - 1`. */
  const skipHeredocBodies = (): void => {
    while (pendingHeredocs.length > 0) {
      const { delimiter, stripTabs, owner } = pendingHeredocs.shift()!;
      const bodyStart = i;
      i = heredocBodyEnd(command, i, delimiter, stripTabs);
      heredocBodies.set(owner, (heredocBodies.get(owner) ?? "") + command.slice(bodyStart, i));
    }
  };
  /**
   * Command and argument readings: notes where the heredoc bodies that start after the newline at `i - 1` end,
   * without skipping them — their lines are still read as commands, and the words there are marked.
   */
  const markHeredocBodies = (): void => {
    let end = i;
    const outerEnd = bodyEnd;
    if (pendingHeredocs.length > 0) bodyRuns = pendingHeredocs.some(({ quoted }) => !quoted);
    while (pendingHeredocs.length > 0) {
      const { delimiter, stripTabs } = pendingHeredocs.shift()!;
      end = heredocBodyEnd(command, end, delimiter, stripTabs);
      bodyEnd = end;
    }
    // A `<<` in a body opens nothing: what it took past the end of that body are commands.
    if (i <= outerEnd && end > outerEnd) misread = true;
  };

  while (i < command.length && !closed) {
    const c = command[i]!;
    const next = command[i + 1];
    if (c === "#" && !started && i >= bodyEnd) misread = true;
    if (commands && c === stop && (stop === "`" || groupDepth === 0)) {
      if (i < bodyEnd) misread = true;
      closed = true;
      i += 1;
    } else if (c === " " || c === "\t") {
      endWord();
      i += 1;
    } else if (c === "\n") {
      endWord();
      const separator: Token = { kind: "separator", at: i, end: i + 1, pipe: false };
      tokens.push(separator);
      separators += 1;
      i += 1;
      // The command reading reads heredoc bodies as commands, like any other line.
      if (commands) markHeredocBodies();
      else skipHeredocBodies();
      separator.end = i;
    } else if (c === "#" && !started && !commands) {
      while (i < command.length && command[i] !== "\n") i += 1;
    } else if (c === "\\") {
      if (next === "\n") {
        i += 2;
      } else {
        if (next !== undefined) text += next;
        started = true;
        i += 2;
      }
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1);
      const escapedEnd = command[i - 1] === "$" && command[end - 1] === "\\";
      noteQuote(i, end === -1 ? command.length : end + 1, end !== -1 && !escapedEnd);
      text += command.slice(i + 1, end === -1 ? command.length : end);
      started = true;
      i = end === -1 ? command.length : end + 1;
    } else if (c === '"') {
      const open = i;
      /** `${` open at this place, and whether a quote stood in one: there it quotes, or ends nothing. */
      let expansions = 0;
      let quoteInside = false;
      started = true;
      i += 1;
      while (i < command.length && command[i] !== '"') {
        const d = command[i]!;
        if (d === "\\" && i + 1 < command.length) {
          if (!(commands && command[i + 1] === "\n")) text += command[i + 1];
          i += 2;
          continue;
        }
        if (commands && d === "`") {
          // A backtick closes the backtick substitution being read, even inside double quotes.
          if (stop === "`") {
            closed = true;
            i += 1;
            break;
          }
          readSubstitution(i + 1, "`");
          continue;
        }
        if (commands && d === "$" && command[i + 1] === "(") {
          readSubstitution(i + 2, ")");
          continue;
        }
        if (d === "$" && takeHomePrefix()) continue;
        if (d === "$" && command[i + 1] === "{") expansions += 1;
        else if (d === "}" && expansions > 0) expansions -= 1;
        else if (d === "'" && expansions > 0) quoteInside = true;
        if (d === "$" || d === "`") {
          literal = false;
          if (d === "$" && command[i + 1] === "(") {
            readInner(readInnerText(i + 2));
            continue;
          }
          if (d === "`") {
            const end = command.indexOf("`", i + 1);
            readInner(command.slice(i + 1, end === -1 ? command.length : end));
            i = end === -1 ? command.length : end + 1;
            continue;
          }
        }
        text += d;
        i += 1;
      }
      const complete = !closed && i < command.length && expansions === 0 && !quoteInside;
      if (!closed) i += 1;
      noteQuote(open, Math.min(i, command.length), complete);
    } else if (c === "`" && commands) {
      readSubstitution(i + 1, "`");
    } else if (c === "`") {
      const end = command.indexOf("`", i + 1);
      readInner(command.slice(i + 1, end === -1 ? command.length : end));
      literal = false;
      started = true;
      i = end === -1 ? command.length : end + 1;
    } else if (c === "$" && next === "(" && commands) {
      readSubstitution(i + 2, ")");
    } else if (c === "$" && next === "(") {
      readInner(readInnerText(i + 2));
      literal = false;
      started = true;
    } else if (c === "$" && next === "{" && commands) {
      // Parameter expansion is one word — its braces do not end the piece.
      const close = command.indexOf("}", i + 2);
      const end = close === -1 ? command.length : close + 1;
      const inside = command.slice(i + 2, close === -1 ? command.length : close);
      noteExpansion(i, end, i < bodyEnd ? RUNS_IN_BODY.test(inside) : close === -1 || EXPANSION_READ_SHORT.test(inside));
      text += command.slice(i, end);
      literal = false;
      started = true;
      i = end;
    } else if (c === "$") {
      if (takeHomePrefix()) continue;
      if (next === "[") misread = true;
      literal = false;
      started = true;
      text += c;
      i += 1;
    } else if (commands && (c === "(" || c === "{" || c === "}")) {
      if (c === "(") groupDepth += 1;
      if (c === "(" && stop === ")" && i < bodyEnd) misread = true;
      separate(1, false);
    } else if (commands && c === ")") {
      if (groupDepth > 0) groupDepth -= 1;
      separate(1, false);
    } else if (c === "(" && !started) {
      // A subshell: its moves stay inside it, but they are not followed — the position becomes unknown.
      // Its write targets are read like those of a substitution.
      subshells.add(separators);
      const inner = readInnerText(i + 1);
      const moved: boolean = hiddenMove;
      hiddenMove = false;
      readInner(inner);
      const innerMoves: boolean = hiddenMove;
      hiddenMove = moved;
      if (innerMoves) {
        tokens.push({
          kind: "word",
          text: "",
          literal: false,
          homePrefixed: false,
          tmpPrefixed: false,
          hiddenMove: true,
          substitutions: [],
          inner: [],
        });
      }
    } else if (c === ")") {
      endWord();
      i += 1;
    } else if (c === ";" || c === "|" || (c === "&" && next !== ">")) {
      separate(next === c || (c === "|" && next === "&") ? 2 : 1, c === "|" && next !== "|");
    } else if (c === "&" && next === ">") {
      endWord();
      tokens.push({ kind: "write-redirect" });
      i += command[i + 2] === ">" ? 3 : 2;
    } else if (c === ">") {
      // A word made only of digits right before `>` is a file descriptor, not an operand.
      if (started && literal && !homeLead && !tmpLead && /^\d+$/.test(text)) {
        text = "";
        started = false;
      } else {
        endWord();
      }
      let j = i + 1;
      if (command[j] === ">" || command[j] === "|") j += 1;
      if (command[j] === "&") {
        // `>&`: a descriptor (`>&2`, `2>&1`) or a file (`>&f`), told apart by the operand word.
        tokens.push({ kind: "dup-redirect" });
        j += 1;
      } else {
        tokens.push({ kind: "write-redirect" });
      }
      i = j;
    } else if (c === "<") {
      if (started && literal && !homeLead && !tmpLead && /^\d+$/.test(text)) {
        text = "";
        started = false;
      } else {
        endWord();
      }
      if (next === "<" && command[i + 2] === "<") {
        tokens.push({ kind: "other-redirect" });
        i += 3;
      } else if (next === "<" && commands) {
        // The delimiter is dropped as the operand; the body lines are read as commands. The delimiter is
        // noted (without moving past it) so the body lines can be marked.
        tokens.push({ kind: "other-redirect" });
        i += 2;
        const { delimiter, stripTabs, quoted, whole } = readHeredocDelimiter(command, i);
        // Two parentheses deep it is a shift: `((a<<2))`.
        if (i >= bodyEnd && (!whole || groupDepth >= 2)) misread = true;
        if (delimiter !== undefined) pendingHeredocs.push({ delimiter, stripTabs, quoted, owner: separators });
      } else if (next === "<") {
        const { delimiter, stripTabs, quoted, next: after } = readHeredocDelimiter(command, i + 2);
        if (delimiter !== undefined) pendingHeredocs.push({ delimiter, stripTabs, quoted, owner: separators });
        i = after;
      } else if (next === ">") {
        // `<>` opens its operand for reading and writing, creating it (T-797).
        tokens.push({ kind: "write-redirect" });
        i += 2;
      } else {
        tokens.push({ kind: "other-redirect" });
        i += next === "&" ? 2 : 1;
      }
    } else {
      if (GLOB_CHARS.has(c)) literal = false;
      text += c;
      started = true;
      i += 1;
    }
  }
  endWord();
  return { tokens, heredocBodies, nested, nestedWrites, nestedUnread, subshells, end: i, closed, misread };
}

/**
 * The heredoc delimiter after `<<` (`from` is just past it): `-` for tab stripping, blanks, then the word,
 * optionally quoted. `next` is the index past what was read (past the `-` and blanks when no word follows). `whole`
 * tells that the delimiter the shell takes is the one read: no quote or backslash inside the word, nothing after it.
 */
function readHeredocDelimiter(
  command: string,
  from: number,
): { readonly delimiter?: string; readonly stripTabs: boolean; readonly quoted: boolean; readonly whole: boolean; readonly next: number } {
  let i = from;
  const stripTabs = command[i] === "-";
  if (stripTabs) i += 1;
  while (command[i] === " " || command[i] === "\t") i += 1;
  const match = HEREDOC_DELIMITER.exec(command.slice(i));
  if (!match) return { stripTabs, quoted: false, whole: false, next: i };
  const next = i + match[0].length;
  const whole = !/[\\`]/.test(match[2]!) && !/[^\s;&|<>)]/.test(command[next] ?? "");
  return { delimiter: match[2]!, stripTabs, quoted: match[1] !== "", whole, next };
}

/**
 * Whether the shell reads the backtick substitution whose inside starts at `from` otherwise than up to `end`: it ends at
 * the first backtick without a backslash, quotes or not, and drops one layer of backslashes before it reads the inside.
 */
function backtickReadsOtherwise(command: string, from: number, end: number): boolean {
  let i = from;
  while (i < command.length && command[i] !== "`") i += command[i] === "\\" ? 2 : 1;
  return i + 1 !== end || /\\[\\`$"]/.test(command.slice(from, i));
}

/** Index just past the heredoc body that starts at `from`: past its delimiter line, or the end of the command. */
function heredocBodyEnd(command: string, from: number, delimiter: string, stripTabs: boolean): number {
  let i = from;
  while (i < command.length) {
    const end = command.indexOf("\n", i);
    const line = command.slice(i, end === -1 ? command.length : end);
    i = end === -1 ? command.length : end + 1;
    if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
  }
  return i;
}
