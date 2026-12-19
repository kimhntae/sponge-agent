/**
 * core/security/approval-display.ts
 *
 * How text that came from a web page or from the model is written into an approval window (spec PM-29, T-2036). The
 * window's own lines are sponge's: such text must not be able to add one, reorder what is read, hide in it, or be cut
 * without the window saying so. Applied where the request is built, so every window that draws it gets the same text.
 *
 * Only the copy that is shown changes. The press is judged, and compared after the approval, on the page's own text.
 *
 * | Text | Line breaks, controls | Invisible and direction characters | Too long |
 * |---|---|---|---|
 * | a **name** (site, kind, element label) | a space | dropped | cut, with `…⟨+N⟩` for what is left out |
 * | a **value** the user has to check (text to type, a line written to a file) | each line marked with `│` | shown as `⟨U+202E⟩` | never cut here |
 * | a **document** (a skill's whole file) | every line marked with `│`, even a single one | shown as `⟨U+202E⟩` | never cut; a line past 1000 characters goes on in rows marked `┆` |
 * | a **command** | `\n` starts a line marked with `│`; any other is written out | shown as `⟨U+202E⟩` | never cut here |
 *
 * Joiners and selectors that are part of an ordinary emoji or of a script that needs them stay as they are.
 *
 * Limit: a window wraps a long line to its width, and the rows after the first carry no mark.
 */

import { LINE_BREAKING, reveal } from "./hidden-characters.js";

const LINE_BREAKS = /\r\n|[\n\r\u000b\u000c\u0085\u2028\u2029]/;
/** A run of blanks this long pushes what follows onto rows of its own. */
const BLANK_RUN = /\p{Zs}{12,}/gu;

/** A name on one line, at most `max` characters of it. */
export function approvalName(name: string, max: number): string {
  const flat = reveal(name, (character) => (LINE_BREAKING.test(character) ? " " : ""))
    .replace(/\s+/g, " ")
    .trim();
  const characters = Array.from(flat);
  return characters.length <= max ? flat : `${characters.slice(0, max).join("")}…⟨+${characters.length - max}⟩`;
}

/** The longest host name DNS allows. */
const SITE_MAX = 253;
const SITE_HEAD = 40;

/** A site as a window names it. A long one keeps its end: that is where the registrable domain is. */
export function approvalSite(site: string): string {
  const characters = Array.from(approvalName(site, Number.MAX_SAFE_INTEGER));
  if (characters.length === 0) return "?";
  if (characters.length <= SITE_MAX) return characters.join("");
  const left = characters.length - SITE_MAX;
  return `${characters.slice(0, SITE_HEAD).join("")}…⟨+${left}⟩…${characters.slice(SITE_HEAD - SITE_MAX).join("")}`;
}

/** One line of a value: everything stays, and what cannot be seen is written out. */
export function approvalLine(line: string): string {
  const seen = reveal(line.replaceAll("\t", "⇥"), (character, count) => {
    const code = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return `⟨U+${code}${count > 1 ? `×${count}` : ""}⟩`;
  });
  return seen.replace(BLANK_RUN, (run) => `⟨␠×${Array.from(run).length}⟩`);
}

/**
 * A web address the user has to check (spec PM-33). Percent-encoded text is written as the text it stands for, so a
 * name or a note carried in the address can be read; a code that separates parts (`%2F`, `%26`) stays a code, and a
 * run that is not text stays as it is.
 */
export function approvalAddress(address: string): string {
  return approvalLine(
    address.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURI(run);
      } catch (error) {
        if (error instanceof URIError) return run;
        throw error;
      }
    }),
  );
}

/**
 * A value the user has to check. One line stays as it is; several start on the row below their label, each marked, so
 * none of them reads as a line of the window.
 */
export function approvalValue(value: string): string {
  const lines = value.split(LINE_BREAKS).map(approvalLine);
  return lines.length === 1 ? lines[0]! : lines.map((line) => `\n│ ${line}`).join("");
}

/** The longest row of a document, its mark left out. Telegram cuts a longer line into messages of its own (4096). */
const DOCUMENT_ROW_MAX = 1000;
/** What a row is filled with: a written-out character stays in one piece, and so does a surrogate pair. */
const ROW_PIECE = /⟨(?:U\+[0-9A-F]+(?:×\d+)?|␠×\d+)⟩|./gsu;

/** `line` in pieces of at most `DOCUMENT_ROW_MAX`; an empty line is one empty piece. */
function rowsOf(line: string): string[] {
  const rows: string[] = [];
  let row = "";
  for (const piece of line.match(ROW_PIECE) ?? []) {
    if (row.length + piece.length > DOCUMENT_ROW_MAX) {
      rows.push(row);
      row = "";
    }
    row += piece;
  }
  return [...rows, row];
}

/**
 * A whole text the user has to check, such as a skill's file, as the rows to show (T-2043). It stands between lines of
 * sponge's with no label of its own, so every row is marked, a single one too. A very long line is folded here: left
 * to the channel, its rest would open a new message with no mark. An empty text is one empty, unmarked row.
 */
export function approvalDocument(text: string): string[] {
  if (text === "") return [""];
  return text
    .split(LINE_BREAKS)
    .flatMap((line) => rowsOf(approvalLine(line)).map((row, i) => `${i === 0 ? "│" : "┆"} ${row}`));
}

/**
 * A shell command the user has to check: nothing is left out. Only `\n` is a line of its own — to a shell the other
 * breaks are ordinary characters — and several lines are marked like a value's, on rows of their own.
 */
export function approvalCommand(command: string): string {
  const lines = command.split("\n").map(approvalLine);
  return lines.length === 1 ? lines[0]! : lines.map((line) => `│ ${line}`).join("\n");
}
