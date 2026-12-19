/**
 * Finding the next match of a pattern from a position that only moves forward, in time proportional to the text.
 *
 * A page is written by anybody. An expression like `<script>[\s\S]*?</script>` reads to the end of the text for every
 * opening that is never closed, so a page of openings alone takes the square of its length and the gateway does
 * nothing else meanwhile (T-2063). Remembering the last answer is enough: it stays the answer until the position
 * passes it, and "none left" stays true for good.
 */

export type Span = { readonly start: number; readonly end: number };

/**
 * Returns a search for the first match that starts at `from` or later. `from` must not go down between calls: an
 * earlier match would be missed.
 */
export function forwardSearch(text: string, pattern: RegExp): (from: number) => Span | undefined {
  const search = new RegExp(pattern.source, `${pattern.flags.replace(/[gy]/g, "")}g`);
  let found: Span | undefined;
  let exhausted = false;
  return (from) => {
    if (exhausted || (found !== undefined && found.start >= from)) return found;
    search.lastIndex = from;
    const match = search.exec(text);
    exhausted = match === null;
    found = match === null ? undefined : { start: match.index, end: match.index + match[0].length };
    return found;
  };
}
