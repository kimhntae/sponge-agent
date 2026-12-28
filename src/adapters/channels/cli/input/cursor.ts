/**
 * Immutable text cursor model for CLI input editing.
 *
 * Holds the full input `text` plus a cursor position `pos` (a UTF-16 code-unit
 * index, clamped to `0..text.length`). Every edit/move returns a new `Cursor`
 * instance — the receiver is never mutated. Pure logic only (no IO, no console),
 * so it lives inside the cli channel and is unit-testable in isolation.
 *
 * `pos` is always between two characters as the reader sees them (grapheme clusters), never inside one: an
 * emoji, a letter with its combining marks, a flag or a joined family is moved over and deleted as a whole
 * (T-2380). Half a surrogate pair left in the text garbles the live area. The constructor holds this, because
 * moving is not the only way to a position: inserted text can join what follows it, and a deletion can join
 * its two sides.
 *
 * Word boundaries use whitespace (`\s`) as the delimiter, matching readline
 * semantics for Ctrl+W / word-wise motion.
 *
 * A line ends with `\n` and nothing else, here and in `draft-rows.ts`. Terminals send the line breaks of a
 * paste as `\r` (some as `\r\n`), so `insert`, the way outside text gets in, turns them into `\n` (T-2185).
 * Otherwise a multi-line paste shows as one line and is sent with `\r` in it.
 */

const WHITESPACE = /\s/;
const TERMINAL_LINE_BREAK = /\r\n?/g;
const GRAPHEMES = new Intl.Segmenter();

/** Where the character holding code unit `index` begins; an index at or past the end of `text` is kept. */
function graphemeStart(text: string, index: number): number {
  return GRAPHEMES.segment(text).containing(index)?.index ?? index;
}

/** `index` itself when it is between two characters, otherwise where the character it falls in ends. */
function graphemeBoundary(text: string, index: number): number {
  const found = GRAPHEMES.segment(text).containing(index);
  return found === undefined || found.index === index ? index : found.index + found.segment.length;
}

export class Cursor {
  readonly text: string;
  readonly pos: number;

  constructor(text: string, pos: number) {
    this.text = text;
    this.pos = graphemeBoundary(text, Math.max(0, Math.min(pos, text.length)));
  }

  /** Empty buffer with the cursor at the start. */
  static empty(): Cursor {
    return new Cursor("", 0);
  }

  /** Build from text; cursor defaults to the end (e.g. restoring history). */
  static from(text: string, pos?: number): Cursor {
    return new Cursor(text, pos ?? text.length);
  }

  /** Text to the left of the cursor (for rendering). */
  get before(): string {
    return this.text.slice(0, this.pos);
  }

  /** Text from the cursor onward (for rendering). */
  get after(): string {
    return this.text.slice(this.pos);
  }

  /**
   * Split into display lines plus the cursor's row/column within them.
   *
   * Rendering must place the cursor by row/column instead of slicing the
   * flat `text` around `pos` and letting a single multi-line `<Text>` node
   * carry an embedded `\n` — Ink does not track row position across sibling
   * `<Text>` nodes when an earlier sibling contains a newline, so a cursor
   * marker rendered after such a sibling sticks to the wrong row.
   */
  get lines(): { lines: string[]; lineIndex: number; column: number } {
    const lines = this.text.split("\n");
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
      const lineLength = (lines[i] ?? "").length;
      if (this.pos <= offset + lineLength) {
        return { lines, lineIndex: i, column: this.pos - offset };
      }
      offset += lineLength + 1;
    }
    const lastIndex = lines.length - 1;
    return { lines, lineIndex: lastIndex, column: (lines[lastIndex] ?? "").length };
  }

  // --- movement ---

  left(): Cursor {
    if (this.pos === 0) return this;
    return new Cursor(this.text, graphemeStart(this.text, this.pos - 1));
  }

  right(): Cursor {
    // One code unit on, which the constructor carries to the end of that character.
    return new Cursor(this.text, this.pos + 1);
  }

  home(): Cursor {
    return new Cursor(this.text, 0);
  }

  end(): Cursor {
    return new Cursor(this.text, this.text.length);
  }

  /** Move to the start of the previous word (skip whitespace, then word). */
  wordLeft(): Cursor {
    let i = this.pos;
    while (i > 0 && WHITESPACE.test(this.text.charAt(i - 1))) i--;
    while (i > 0 && !WHITESPACE.test(this.text.charAt(i - 1))) i--;
    // A space with a combining mark is one character. Back to its start: the constructor would carry the
    // position forward again, and the key would do nothing.
    return new Cursor(this.text, graphemeStart(this.text, i));
  }

  /** Move to the end of the next word (skip whitespace, then word). */
  wordRight(): Cursor {
    let i = this.pos;
    const n = this.text.length;
    while (i < n && WHITESPACE.test(this.text.charAt(i))) i++;
    while (i < n && !WHITESPACE.test(this.text.charAt(i))) i++;
    return new Cursor(this.text, i);
  }

  // --- editing ---

  /** Insert a string at the cursor, its line breaks as `\n`; cursor advances past it. */
  insert(s: string): Cursor {
    const text = s.replace(TERMINAL_LINE_BREAK, "\n");
    return new Cursor(this.before + text + this.after, this.pos + text.length);
  }

  /** Backspace: delete the character before the cursor. */
  deleteLeft(): Cursor {
    if (this.pos === 0) return this;
    const start = graphemeStart(this.text, this.pos - 1);
    return new Cursor(this.text.slice(0, start) + this.after, start);
  }

  /** Ctrl+K: delete from the cursor to the end of the line. */
  killToEnd(): Cursor {
    return new Cursor(this.before, this.pos);
  }

  /** Ctrl+U: delete from the start of the line to the cursor. */
  killToStart(): Cursor {
    return new Cursor(this.after, 0);
  }

  /** Ctrl+W: delete the word to the left of the cursor. */
  killWord(): Cursor {
    const target = this.wordLeft().pos;
    return new Cursor(this.text.slice(0, target) + this.after, target);
  }
}
