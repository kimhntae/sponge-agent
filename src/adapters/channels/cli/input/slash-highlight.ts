/**
 * Highlights `/name` tokens in the input box. A pure function with no Ink dependency.
 *
 * sponge runs only the **leading** `/name` as a slash command (`SlashCommandHandler.handle`), so a
 * built-in command in the middle is plain text and is never colored (that would suggest it will run).
 * A **skill** name in the middle is different: the agent reads it as a request to use that skill, so
 * `findSkillTokens` colors those. The leading token on the first line stays `findSlashToken`'s.
 */

const GRAPHEMES = new Intl.Segmenter();

export type TokenRange = { readonly start: number; readonly end: number };

export type Run = {
  readonly text: string;
  readonly token: boolean;
  readonly cursor: boolean;
};

/**
 * Returns the range of the leading `/token` on the first line when it exactly matches a known
 * command or skill name (case-insensitive).
 */
export function findSlashToken(
  line: string,
  lineIndex: number,
  names: readonly string[],
): TokenRange | null {
  if (lineIndex !== 0 || !line.startsWith("/")) return null;
  const match = /^\/(\S+)/.exec(line);
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  if (!names.some((n) => n.toLowerCase() === name)) return null;
  return { start: 0, end: match[0].length };
}

/**
 * Returns the ranges of `/name` tokens that are not the leading token of the first line, start at a
 * whitespace boundary, and exactly match a skill name (case-insensitive).
 */
export function findSkillTokens(
  line: string,
  lineIndex: number,
  skillNames: readonly string[],
): TokenRange[] {
  const lowered = new Set(skillNames.map((n) => n.toLowerCase()));
  const ranges: TokenRange[] = [];
  for (const match of line.matchAll(/(^|\s)(\/(\S+))/g)) {
    const start = match.index + match[1]!.length;
    if (lineIndex === 0 && start === 0) continue;
    if (lowered.has(match[3]!.toLowerCase())) ranges.push({ start, end: start + match[2]!.length });
  }
  return ranges;
}

/** Every range to color in one line: the leading command/skill token plus skill names in the middle. */
export function findHighlightTokens(
  line: string,
  lineIndex: number,
  names: readonly string[],
  skillNames: readonly string[],
): TokenRange[] {
  const leading = findSlashToken(line, lineIndex, names);
  return [...(leading ? [leading] : []), ...findSkillTokens(line, lineIndex, skillNames)];
}

/**
 * Splits one line into runs by (token × cursor). The cursor run is the whole character under the cursor as the
 * reader sees it (a grapheme cluster, the unit `cursor.ts` moves by), so no emoji or combining mark is cut by
 * the styling; at line end it is one space, the same as the existing render. A character takes the token color
 * when it begins inside a token. `cursorColumn` and the ranges are UTF-16 offsets. Without a cursor
 * (`undefined`), there is no cursor run.
 */
export function toRuns(
  line: string,
  token: TokenRange | readonly TokenRange[] | null,
  cursorColumn?: number,
): Run[] {
  const ranges = token === null ? [] : "start" in token ? [token] : token;
  const runs: Run[] = [];
  const push = (text: string, isToken: boolean, isCursor: boolean) => {
    const last = runs[runs.length - 1];
    if (last && !isCursor && !last.cursor && last.token === isToken) {
      runs[runs.length - 1] = { ...last, text: last.text + text };
    } else {
      runs.push({ text, token: isToken, cursor: isCursor });
    }
  };
  for (const { segment, index } of GRAPHEMES.segment(line)) {
    push(
      segment,
      ranges.some((r) => index >= r.start && index < r.end),
      cursorColumn !== undefined && cursorColumn >= index && cursorColumn < index + segment.length,
    );
  }
  if (cursorColumn !== undefined && cursorColumn >= line.length) push(" ", false, true);
  return runs;
}
