/**
 * core/security/shell-brace-expansion.ts
 *
 * The command text with its brace expansions written out, word by word, as bash does them before anything
 * else (`rm -rf {/,x}` → `rm -rf / x`, `a{b,c}d` → `abd acd`) — a pure function. No IO.
 *
 * **Why it exists** (T-1717, user decision 2026-11-27): the shared shell lexer ends a word at a brace
 * (`shell-write-targets.ts` — kept that way by T-1708), so a word that starts with a brace lost the path the
 * shell really removes: `rm -rf {/,x}` was read as the text `/,x`. The lexer stays as it is; the two removal
 * judgements that must see every removed path — the critical-removal guard (`critical-removal.ts`) and the
 * removal list (`listRemovalTargets` in `path-escape.ts`) — hand it this text instead of the command as written.
 * One function, so the gate and the guard cannot read a brace two ways.
 *
 * **What is expanded**: a `{ … }` outside quotes with at least one comma at its own level, inside one word,
 * leftmost first, nested and repeated ones too. The text before and after it is kept on every alternative, and
 * the quotes inside an alternative are kept as written — they are removed later by the lexer, as by the shell.
 *
 * **What is left as written**: braces inside single or double quotes or after a backslash, parameter expansion
 * (`${HOME}`, `${x:-{a,b}}`), braces without a comma (`{}`, `{a}`, a group `{ rm x; }`), and sequence
 * expressions (`{a..z}`, `{1..3}`) — their text before the brace is still a target of its own through the lexer's
 * cut, which only refuses more. Words end where the lexer's command reading ends them (whitespace, `;`, `&`, `|`,
 * `<`, `>`, `(`, `)`, backtick), so the inside of `$( … )` is expanded too.
 *
 * **Bound** (V1 — the cost of a verdict must not grow with its input): the expanded words of the whole command
 * add up to at most `MAX_BRACE_EXPANSIONS`; past it the result is `undefined`, and each caller decides what
 * that means (the critical-removal guard refuses a removal command it cannot expand).
 */

/** The most words the brace expansions of one command may give, added up over the command. */
export const MAX_BRACE_EXPANSIONS = 256;

/** Characters that end a word, as in the lexer's command reading. */
const WORD_BREAKS: ReadonlySet<string> = new Set([" ", "\t", "\n", "\r", ";", "&", "|", "<", ">", "(", ")", "`"]);

/**
 * `command` with every brace expansion written out (see the header). `undefined` when the expansions would give
 * more than `MAX_BRACE_EXPANSIONS` words. A command without one is returned unchanged.
 */
export function expandShellBraces(command: string): string | undefined {
  let out = "";
  let budget = MAX_BRACE_EXPANSIONS;
  let i = 0;
  while (i < command.length) {
    const c = command[i]!;
    if (WORD_BREAKS.has(c)) {
      out += c;
      i += 1;
      continue;
    }
    const end = wordEnd(command, i);
    const word = command.slice(i, end);
    if (findBrace(word) === undefined) {
      out += word;
    } else {
      const words = expandWord(word, budget);
      if (words === undefined) return undefined;
      budget -= words.length;
      out += words.join(" ");
    }
    i = end;
  }
  return out;
}

/** The index just past the word that starts at `start`: quotes, backslashes and `${ … }` stay inside it. */
function wordEnd(text: string, start: number): number {
  let i = start;
  while (i < text.length && !WORD_BREAKS.has(text[i]!)) i = skipQuoted(text, i) ?? i + 1;
  return i;
}

/**
 * When a quoted part, an escaped character or a parameter expansion starts at `i`, the index just past it;
 * otherwise `undefined`. An unclosed one runs to the end of the text, as the lexer reads it.
 */
function skipQuoted(text: string, i: number): number | undefined {
  const c = text[i];
  if (c === "\\") return Math.min(i + 2, text.length);
  if (c === "'") {
    const close = text.indexOf("'", i + 1);
    return close === -1 ? text.length : close + 1;
  }
  if (c === '"') {
    let j = i + 1;
    while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
    return Math.min(j + 1, text.length);
  }
  if (c === "$" && text[i + 1] === "{") {
    let depth = 0;
    for (let j = i + 1; j < text.length; j += 1) {
      if (text[j] === "{") depth += 1;
      else if (text[j] === "}" && --depth === 0) return j + 1;
    }
    return text.length;
  }
  return undefined;
}

type Brace = { readonly open: number; readonly close: number; readonly commas: readonly number[] };

/** The leftmost brace in `word` that expands: closed, outside quotes, with a comma at its own level. */
function findBrace(word: string): Brace | undefined {
  let i = 0;
  while (i < word.length) {
    const skipped = skipQuoted(word, i);
    if (skipped !== undefined) {
      i = skipped;
      continue;
    }
    if (word[i] === "{") {
      const brace = braceFrom(word, i);
      if (brace !== undefined) return brace;
    }
    i += 1;
  }
  return undefined;
}

/** The brace that opens at `open` when it closes in `word` and has a comma at its own level. */
function braceFrom(word: string, open: number): Brace | undefined {
  const commas: number[] = [];
  let depth = 0;
  let j = open + 1;
  while (j < word.length) {
    const skipped = skipQuoted(word, j);
    if (skipped !== undefined) {
      j = skipped;
      continue;
    }
    const c = word[j];
    if (c === "{") depth += 1;
    else if (c === "}") {
      if (depth === 0) return commas.length > 0 ? { open, close: j, commas } : undefined;
      depth -= 1;
    } else if (c === "," && depth === 0) commas.push(j);
    j += 1;
  }
  return undefined;
}

/** The words `word` expands to, or `undefined` when they would be more than `limit`. */
function expandWord(word: string, limit: number): string[] | undefined {
  const brace = findBrace(word);
  if (brace === undefined) return limit >= 1 ? [word] : undefined;
  const prefix = word.slice(0, brace.open);
  const suffix = word.slice(brace.close + 1);
  const bounds = [brace.open, ...brace.commas, brace.close];
  const words: string[] = [];
  for (let k = 0; k + 1 < bounds.length; k += 1) {
    const alternative = word.slice(bounds[k]! + 1, bounds[k + 1]);
    const expanded = expandWord(prefix + alternative + suffix, limit - words.length);
    if (expanded === undefined) return undefined;
    words.push(...expanded);
  }
  return words;
}
