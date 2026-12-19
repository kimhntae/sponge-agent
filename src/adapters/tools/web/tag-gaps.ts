/**
 * How an element stands apart from what is next to it on the screen, and the text of a DOM subtree that keeps it so.
 *
 * Every place that joins pieces of a page's text asks here: the Markdown conversion, code, very deep trees, the `text`
 * mode and the path that only strips tags. Where one of them forgets a tag, two words become one, the model reads a
 * wrong word and the injection scan misses the phrase (T-2068). The other way round matters as much: formatting inside
 * a word (`<b>ig</b>nore`) is no gap, or the same scan is dodged by splitting the word.
 *
 * Known limits: styles are not read, so what a style sheet sets apart or hides counts as if it did not; a `<wbr>`,
 * a `<sub>` and ruby text stay part of the word.
 */

/** The slice of the DOM this folder reads. linkedom's nodes satisfy it. */
export type DomNode = {
  readonly nodeType: number;
  readonly childNodes: ArrayLike<DomNode>;
  readonly textContent: string | null;
  readonly tagName?: string;
  getAttribute?(name: string): string | null;
  getAttributeNames?(): string[];
};

export const ELEMENT_NODE = 1;
export const TEXT_NODE = 3;
const DOCUMENT_NODE = 9;
const FRAGMENT_NODE = 11;

/** `line`: on lines of its own. `space`: in the line, in a box of its own. `none`: part of the text around it. */
export type Gap = "line" | "space" | "none";

const LINE_TAGS: ReadonlySet<string> = new Set([
  "P", "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "ASIDE", "NAV", "FIGURE", "FIGCAPTION",
  "FORM", "FIELDSET", "LEGEND", "ADDRESS", "DETAILS", "SUMMARY", "DL", "DT", "DD", "BODY", "HTML",
  "H1", "H2", "H3", "H4", "H5", "H6", "HGROUP", "SEARCH", "DIALOG", "CENTER", "BLOCKQUOTE", "HR", "BR",
  "UL", "OL", "LI", "MENU", "DIR", "PRE", "LISTING", "XMP", "PLAINTEXT",
  "TABLE", "CAPTION", "THEAD", "TBODY", "TFOOT", "TR",
]);
const SPACE_TAGS: ReadonlySet<string> = new Set([
  "TD", "TH", "IMG", "SVG", "CANVAS", "IFRAME", "VIDEO", "AUDIO", "OBJECT", "EMBED",
  "INPUT", "SELECT", "OPTION", "OPTGROUP", "BUTTON", "TEXTAREA", "METER", "PROGRESS",
]);
/** Formatting a word can carry in its middle. Needed only where an unknown tag is taken for a gap. */
const WORD_TAGS: ReadonlySet<string> = new Set([
  "A", "ABBR", "ACRONYM", "B", "BDI", "BDO", "BIG", "CITE", "CODE", "DATA", "DEL", "DFN", "EM", "FONT", "I", "INS",
  "KBD", "MARK", "NOBR", "Q", "S", "SAMP", "SMALL", "SPAN", "STRIKE", "STRONG", "SUB", "SUP", "TIME", "TT", "U", "VAR", "WBR",
]);

/** Elements whose content is not the page's text. A picture among them still takes its room (`gapOf`). */
const DROPPED_TAGS: ReadonlySet<string> = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "HEAD", "IFRAME", "CANVAS"]);

/** An unknown tag is `none`: a browser shows it inline. */
export function gapOf(tagName: string): Gap {
  const tag = tagName.toUpperCase();
  return LINE_TAGS.has(tag) ? "line" : SPACE_TAGS.has(tag) ? "space" : "none";
}

/** Whether the tag is known to be formatting within a word. */
export function isWordTag(tagName: string): boolean {
  return WORD_TAGS.has(tagName.toUpperCase());
}

export function isDropped(tag: string): boolean {
  return DROPPED_TAGS.has(tag);
}

export function tagOf(node: DomNode): string | undefined {
  return node.nodeType === ELEMENT_NODE && typeof node.tagName === "string" ? node.tagName.toUpperCase() : undefined;
}

/**
 * An attribute by its name in any case. HTML names are not case-sensitive, and linkedom keeps them as written
 * (`<INPUT TYPE=HIDDEN>`).
 */
export function attributeOf(node: DomNode, name: string): string | undefined {
  const written = node.getAttributeNames?.().find((each) => each.toLowerCase() === name) ?? name;
  return node.getAttribute?.(written) ?? undefined;
}

/** `gapOf` for an element at hand: a hidden field is not on the screen. */
export function gapOfElement(node: DomNode, tag: string): Gap {
  return tag === "INPUT" && attributeOf(node, "type")?.trim().toLowerCase() === "hidden" ? "none" : gapOf(tag);
}

/**
 * The text inside an element as the page wrote it, with a line break or a space put in only where an element stands
 * apart and the text does not already; a picture is its `alt`, as in the Markdown. The element's own gap is the
 * caller's: it knows what stands around it. A gap at the very start is kept, since the text may follow a word.
 * `read` turns a text node into what is kept of it. Walked in a loop, so depth costs no stack.
 */
export function textOf(root: DomNode, read: (text: string) => string = (text) => text): string {
  const parts: string[] = [];
  let lineHasText = true;
  let endsInBlank = false;
  const add = (text: string): void => {
    if (text === "") return;
    parts.push(text);
    const lastLine = text.slice(text.lastIndexOf("\n") + 1);
    lineHasText = /\S/.test(lastLine) || (lineHasText && lastLine.length === text.length);
    endsInBlank = /\s$/.test(text);
  };
  const part = (gap: Gap): void => {
    if (gap === "line" && lineHasText) add("\n");
    else if (gap === "space" && !endsInBlank) add(" ");
  };

  const stack: Array<DomNode | Gap> = Array.from(root.childNodes).reverse();
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (typeof next === "string") {
      part(next);
      continue;
    }
    if (next.nodeType === TEXT_NODE) {
      add(read(next.textContent ?? ""));
      continue;
    }
    const tag = tagOf(next);
    if (tag === "BR") {
      add("\n");
      continue;
    }
    // Comments and the rest carry no page text.
    if (tag === undefined && next.nodeType !== DOCUMENT_NODE && next.nodeType !== FRAGMENT_NODE) continue;
    const gap = tag === undefined ? "none" : gapOfElement(next, tag);
    part(gap);
    if (tag !== undefined && isDropped(tag)) continue;
    if (tag === "IMG") add(read(attributeOf(next, "alt") ?? ""));
    stack.push(gap);
    for (const child of Array.from(next.childNodes).reverse()) stack.push(child);
  }
  return parts.join("");
}
