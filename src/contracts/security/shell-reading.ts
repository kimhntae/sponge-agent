/**
 * contracts/security/shell-reading.ts
 *
 * The shapes of a shell command **as the security checks read it** — pure types, no implementation.
 *
 * The one lexer (`core/security/shell-write-targets.ts`) cuts a command into pieces and words, and the one
 * reading of command position (`core/security/shell-command-reading.ts`) says which word runs and what it does.
 * Their result shapes live here, below both, so the policy context can carry a reading (`PolicyContext.shell`,
 * `contracts/security/tool-policy.ts`) without the contracts layer reaching up into core (T-1585).
 *
 * `ShellCommandReadings` is that carried value: the tool-call funnel reads a bash command once
 * (`readShellCommandReadings`, `core/security/shell-command-readings.ts`) and hands the result to every policy,
 * the way it declares a call's paths once. A policy reads its facts from it instead of calling the lexer itself;
 * `test/tooling/shell-lexer-imports.test.ts` fails when code above core imports a lexer reading directly.
 */

/** A word of the write reading (`readShellPieces`). */
export type ShellWord = {
  readonly text: string;
  /** No expansion, substitution or glob — the text is exactly what the shell would see. */
  readonly literal: boolean;
  /** Literal except for a leading `$HOME` / `${HOME}` (kept as written in `text`). */
  readonly homePrefixed: boolean;
  /** Literal except for a leading `$TMPDIR` / `${TMPDIR}` (kept as written in `text`). */
  readonly tmpPrefixed: boolean;
  /** A subshell or substitution in this word moves the shell (`cd`, `pushd`, `popd` inside). */
  readonly hiddenMove: boolean;
};

/** A piece of the write reading (`readShellPieces`). */
export type ShellPiece = {
  /** The command words, redirect operands left out. */
  readonly words: readonly ShellWord[];
  /** Redirect targets in order, then `tee` operands, then the values of writing options (`curl -o f`, T-1696). */
  readonly writeTargets: readonly ShellWord[];
  /** Write targets read inside the piece's subshells and substitutions, in order (nested ones included). */
  readonly nestedWriteTargets: readonly ShellWord[];
  /** Some word of the piece moves the shell inside a subshell or substitution. */
  readonly hiddenMove: boolean;
  /** The piece as written, plus the bodies of the heredocs it opens. Quotes, redirects and substitutions stay. */
  readonly source: string;
  /** The separator that ends the piece is a pipe (`|`, `|&`): its output feeds the next piece. */
  readonly piped: boolean;
};

/**
 * A word of the command reading. A command substitution leaves no text in the word; `substitutions` lists
 * the indexes in `text` where they stood, in order (empty when there is none).
 */
export type ShellCommandWord = { readonly text: string; readonly substitutions: readonly number[] };

/**
 * A word of the argument reading. `inner` holds the pieces read inside the substitutions of this word, in
 * order — the same pieces are also listed on their own, before the piece that holds the word.
 */
export type ShellArgumentWord = ShellCommandWord & {
  readonly inner: readonly ShellArgumentWord[][];
  /**
   * Set on a word that stands right after a redirect operator (`log` in `mv a b > log`, `1` in `2>&1`): the shell
   * opens it, so it is kept, but it is not an argument of the command. Readers that need argument positions — the
   * destination of `mv` is its last argument (T-1593) — skip it.
   */
  readonly redirectOperand?: true;
};

/** What a command does to the files it names. `unknown`: not in the vocabulary, or its name is not literal. */
export type ShellEffect = "delete" | "move" | "overwrite" | "write" | "read" | "unknown";

/**
 * A word as any lexer reading gives it; `substitutions` marks where a command substitution stood, `redirectOperand`
 * a word the shell opens (`ShellArgumentWord`). A reading that never gives such a word has no mark.
 */
export type ShellReadWord = {
  readonly text: string;
  readonly substitutions?: readonly number[];
  readonly redirectOperand?: true;
};

/** What one piece runs, read from its words. */
export type ShellCommandReading<W extends ShellReadWord> = {
  /** Basename of the command word; undefined when there is none or it holds a substitution. */
  readonly name: string | undefined;
  /** What the command does, from its name and options. */
  readonly effect: ShellEffect;
  /** The wrappers and reserved words stripped to reach the command word (basenames, in order). */
  readonly stripped: readonly string[];
  /** Index of the command word in the piece (`words.length` when there is none). */
  readonly index: number;
  /** The words after the command word, as the lexer gave them (a word with a substitution is not literal). */
  readonly operands: readonly W[];
  /** The command writes through a link to its target. */
  readonly followsLink: boolean;
  /**
   * False when the reading may be wrong: the name is not literal or missing, a wrapper option of unknown arity was
   * skipped (its value may be the real command), or `xargs` was stripped (more operands come from its input).
   */
  readonly certain: boolean;
};

/** A piece of the write reading with the reading of its command position. */
export type ShellPieceReading = ShellPiece & { readonly position: ShellCommandReading<ShellWord> };

/** A piece of the argument reading with the reading of its command position. */
export type ShellArgumentPieceReading = {
  readonly words: readonly ShellArgumentWord[];
  readonly position: ShellCommandReading<ShellArgumentWord>;
};

/**
 * One bash command, read once. Each list is the lexer reading of the same name, in its order, with the command
 * position of every piece. Only the readings a policy reads are carried; another one is added as a field when a
 * policy needs it (T-1585 D1). A plain value: everything is computed when it is made.
 */
export type ShellCommandReadings = {
  /** The command as the call gave it. */
  readonly command: string;
  /** The write reading (`readShellPieces`). */
  readonly pieces: readonly ShellPieceReading[];
  /** The argument reading (`readShellArguments`). */
  readonly arguments: readonly ShellArgumentPieceReading[];
};
