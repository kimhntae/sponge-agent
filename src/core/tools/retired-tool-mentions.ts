/**
 * core/tools/retired-tool-mentions.ts — Where a text names a removed tool, by line.
 *
 * A name counts only as a whole word: the character before it must not be a letter or digit, and the
 * character after it must not be a letter, digit or underscore. So `mcp__sponge__skill_run` (the MCP bridge
 * name) and `` `skill_run` `` match, while `skill_runner` and `xskill_run` do not. Names in this list are
 * plain identifiers, so they need no regex escaping beyond the guard below.
 */

export interface RetiredToolMention<Name extends string = string> {
  /** 1-based line number. */
  readonly line: number;
  readonly name: Name;
}

const IDENTIFIER = /^[A-Za-z0-9_]+$/;

function mentionPattern(name: string): RegExp {
  if (!IDENTIFIER.test(name)) throw new Error(`retired tool name is not an identifier: ${name}`);
  return new RegExp(`(?<![A-Za-z0-9])${name}(?![A-Za-z0-9_])`);
}

/** One entry per (line, name) pair — a line naming the same tool twice is reported once. */
export function findRetiredToolMentions<Name extends string>(
  text: string,
  names: readonly Name[],
): RetiredToolMention<Name>[] {
  const patterns = names.map((name) => ({ name, pattern: mentionPattern(name) }));
  const mentions: RetiredToolMention<Name>[] = [];
  text.split(/\r?\n/).forEach((lineText, index) => {
    for (const { name, pattern } of patterns) {
      if (pattern.test(lineText)) mentions.push({ line: index + 1, name });
    }
  });
  return mentions;
}
