/**
 * core/security/shell-mutation.ts
 *
 * Whether a bash command may **change** files, and which words it names — pure, no IO. The reading shared by
 * the personal-layer write check (`touchesPrivateFileMutation` in `private-file-write.ts`), the protected-set
 * check (`classifyProtectedMutation` in `protected-paths.ts`) and the checks that only look at which guarded
 * path a command names (`project-path-command.ts`, T-778).
 *
 * The words come from the shared shell lexer's argument reading (`readShellArguments`, T-762), so quotes,
 * escapes, substitutions, heredoc bodies and comments are read as the bash gate reads them. Both checks used to
 * run two regular expressions over the whole command string, which missed `'r'm memory.md` and
 * `memory".md"`. The reading was compared with the old one on a table before it replaced it
 * (`test/core/security/private-mutation-readings.test.ts`): no cell is refused less, except the cells where
 * the old reading saw a name the shell never opens (`rm x"…/memory.md"` removes `x…/memory.md`).
 *
 * ## Why it over-matches on purpose
 *
 * It does not work out what the target of an operation is. A mutation sign anywhere and a guarded path
 * anywhere in one command are enough:
 *
 * - A mutating command name counts in **any** word, not only in command position: `git rm memory.md` really
 *   deletes, and telling `git rm` from `grep rm` would need a parser.
 * - A redirect that writes a file anywhere in the command counts, whatever file it writes: `grep x memory.md >
 *   /tmp/out` counts as a change.
 * - An option word the shell may still rewrite counts as the writing option it may become (`find x -[d]elete`,
 *   `sed $FLAG`, `curl -{o,}`), as the read guess counts it (`mayBeWritingOption`, T-1691): `sed -n '$p' f` is a
 *   change too.
 *
 * Redirects are read through the lexer (`writesThroughRedirect`), not by looking for any `>`: `2>&1`, `>&2`,
 * `2>/dev/null`, a `>` inside a quoted pattern and one inside a comment write no file, so `cat memory.md 2>&1`
 * is not a change. `>f`, `>>f`, `&>f`, `>&f`, `<>f`, a target that is not literal, and a redirect written inside
 * quoted shell text or a heredoc body still count. The protected-set check moved to this reading first
 * (T-1234); the personal-layer check followed (T-1262, user decision 2026-11-12) — one reading for both, so
 * "what is a change" cannot drift between them. Refusal stays a refusal: no backend leaves these writes to the
 * kernel's refusal yet.
 */
import { CHANGING_COMMANDS, FLAG_WRITING_COMMANDS, mayBeWritingOption } from "./shell-command-reading.js";
import { readShellArguments, writesThroughRedirect, type ShellArgumentWord } from "./shell-write-targets.js";

/**
 * Commands that change files, matched inside one word (`/bin/rm`, `git rm` and `x-rm` count). The names are the
 * vocabulary's commands that change what they name (`CHANGING_COMMANDS` in `shell-command-reading.ts`, T-1584) —
 * a name added there is a change here too, which is why that list is pinned by a test.
 */
const MUTATING_COMMAND_RE = new RegExp(String.raw`\b(?:${[...CHANGING_COMMANDS].join("|")})\b`);
/**
 * The commands that change files through an option (`sed -i`, `curl -o`, `find -delete`), from the vocabulary, each
 * with a pattern that finds its name inside one word (`/bin/sed`, `bash -c "curl -o f …"`). This used to be three
 * regular expressions written for `sed` alone, beside the vocabulary's list the personal-layer reason read (T-1622):
 * curl was in neither. `find`'s writing options came in the same way (T-1677) — before, only the read guess in
 * `path-escape.ts` read them, so `find sponge.config.json -delete` was no change here.
 */
const FLAG_WRITERS: readonly { readonly name: RegExp; readonly flag: RegExp }[] = [...FLAG_WRITING_COMMANDS].map(
  ([name, flag]) => ({ name: new RegExp(String.raw`\b${name}\b`), flag }),
);

/**
 * The texts one word may stand for: the whole word, and the parts between its substitutions. A substitution's
 * output can split a word (`rm$(echo " ")memory.md` runs `rm memory.md`), so each part is judged on its own as
 * well.
 */
export function commandWordTexts(word: ShellArgumentWord): string[] {
  if (word.substitutions.length === 0) return [word.text];
  const parts: string[] = [word.text];
  let from = 0;
  for (const at of word.substitutions) {
    parts.push(word.text.slice(from, at));
    from = at;
  }
  parts.push(word.text.slice(from));
  return parts.filter((part) => part !== "");
}

/** The pieces of the command as the shared lexer reads them, each word as its candidate texts. */
function readCommandTexts(command: string): string[][][] {
  return readShellArguments(command).map((words) => words.map(commandWordTexts));
}

/**
 * Every candidate text of every word, in the order the words stand in the command.
 *
 * The lexer lists the pieces read inside a substitution before the piece that holds it; a check that returns
 * the first target (`detectSkillFileTarget`, `detectRepoDocTarget`, `detectManagedFileTarget`, whose target
 * names the file in the injection policy's log) must not let a later `$( … )` win over an earlier word, and a
 * check that lists every target keeps the same order, so the walk goes outer piece by outer piece and, inside a
 * word, its own text before the pieces of its substitutions. Pieces the walk does not reach (a subshell no
 * word holds) are read after it, so the set of texts is exactly the lexer's.
 */
function commandTextsInOrder(command: string): string[] {
  const pieces = readShellArguments(command);
  const nested = new Set<readonly ShellArgumentWord[]>();
  for (const piece of pieces) for (const word of piece) for (const inner of word.inner) nested.add(inner);
  const seen = new Set<readonly ShellArgumentWord[]>();
  const texts: string[] = [];
  const visit = (piece: readonly ShellArgumentWord[]): void => {
    if (seen.has(piece)) return;
    seen.add(piece);
    for (const word of piece) {
      // The text before the first substitution, then what the substitutions run, then the rest of the word.
      // The lexer does not say which inner piece came from which of several substitutions, so the rest of
      // the word is read after all of them.
      const [whole, ...parts] = commandWordTexts(word);
      const before = word.substitutions.length > 0 && word.substitutions[0]! > 0 ? parts.shift() : undefined;
      if (before !== undefined) texts.push(before);
      for (const inner of word.inner) visit(inner);
      texts.push(...parts);
      // A word that is only a substitution (`$(…)`) has empty text, which `commandWordTexts` drops: there is no
      // whole text to judge. Pushing it anyway handed `undefined` to every check (T-1277).
      if (whole !== undefined) texts.push(whole);
    }
  };
  for (const piece of pieces) if (!nested.has(piece)) visit(piece);
  for (const piece of pieces) visit(piece);
  return texts;
}

/**
 * Whether a piece names a command that writes through an option with that option after it (`sed -i`, `curl -o
 * f`). The words are cut again on whitespace so a word that holds shell text (`bash -c "sed -i …"`) is read the
 * same way as separate words; the option may stand anywhere after the name (`curl -s -o f`). An option hidden
 * behind globs or a variable (`sed -[i]`, `find x $OPT`) counts as well — `mayBeWritingOption`, the judgement
 * the read guess shares (T-1691).
 */
function writesThroughFlag(piece: readonly (readonly string[])[]): boolean {
  const tokens = piece.flatMap((texts) => texts.flatMap((text) => text.split(/\s+/))).filter((token) => token !== "");
  return tokensWriteThroughFlag(tokens);
}

/** Some writer's name, then a later token that may be its writing option. */
function tokensWriteThroughFlag(tokens: readonly string[]): boolean {
  return FLAG_WRITERS.some(({ name, flag }) => {
    const at = tokens.findIndex((token) => name.test(token));
    return at !== -1 && tokens.slice(at + 1).some((token) => mayBeWritingOption(token, flag));
  });
}

/**
 * The same judgement on the command as written, cut the way the read guess cuts it (`guessBashMode` in
 * `path-escape.ts`): at `;`, `|`, `&` and line breaks, then on whitespace. The argument reading cuts a word at a
 * brace (`find x -{delete,y}` reads as `-` and `delete,y`), so the brace shapes reach the judgement only through
 * this reading (T-1691). Quotes are not read: it can only add changes to the lexer's reading, never remove one.
 *
 * Why the lexer is not changed to keep a brace word whole instead (T-1708, accepted 2026-11-27 by the user): the
 * path checks on the same reading rely on that cut. A whole word `/{,x}` would be read as a path of that name, and
 * the refusals that see `/` would open. The critical-removal guard and the removal list write brace expansions out
 * before reading (`expandShellBraces`, T-1717), the literal path list reads the cut and adds what the expansion gives
 * (T-1724), and a brace the expansion leaves is read only as cut (`/{a..z}` reads `/`). Keeping this second reading costs a duplicate cut; joining the word
 * would weaken a security boundary.
 */
function writesThroughHiddenFlag(command: string): boolean {
  // Quotes and backslashes are dropped as the shell drops them, so `x"sed" -i` stays the command `xsed`.
  return command
    .split(/[;&|\r\n]/)
    .some((piece) =>
      tokensWriteThroughFlag(
        piece
          .split(/\s+/)
          .map((token) => token.replace(/['"\\]/g, ""))
          .filter((token) => token !== ""),
      ),
    );
}

/**
 * Whether the command may change a file: a redirect that writes a file (`writesThroughRedirect`), a word naming
 * a mutating command, or a command that writes through an option (`sed -i`, `curl -o`). Over-matches on purpose
 * (see the file header).
 */
export function commandMutates(command: string): boolean {
  return writesThroughRedirect(command) || namesMutation(command);
}

/** A word naming a mutating command, or a command that writes through an option. */
function namesMutation(command: string): boolean {
  const pieces = readCommandTexts(command);
  return (
    pieces.some(
      (piece) => piece.some((texts) => texts.some((text) => MUTATING_COMMAND_RE.test(text))) || writesThroughFlag(piece),
    ) || writesThroughHiddenFlag(command)
  );
}

/** Whether some word of the command, as the shared lexer reads it, passes `test` (any of its candidate texts). */
export function someCommandWord(command: string, test: (text: string) => boolean): boolean {
  return commandTextsInOrder(command).some(test);
}

/**
 * The first non-null `pick` over the words of the command, as the shared lexer reads them, in the order they
 * stand (see `commandTextsInOrder`). Null when no word gives one.
 */
export function firstCommandWord<T>(command: string, pick: (text: string) => T | null): T | null {
  for (const text of commandTextsInOrder(command)) {
    const found = pick(text);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Every non-null `pick` over the words of the command, in the order `firstCommandWord` walks them — its first
 * element is what `firstCommandWord` returns, and it is empty exactly when `someCommandWord` is false. Repeats
 * are kept; the caller knows what makes two results the same.
 */
export function everyCommandWord<T>(command: string, pick: (text: string) => T | null): T[] {
  const found: T[] = [];
  for (const text of commandTextsInOrder(command)) {
    const value = pick(text);
    if (value !== null) found.push(value);
  }
  return found;
}
