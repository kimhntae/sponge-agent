/**
 * DOM → Markdown for web_fetch results.
 *
 * Works on a parsed DOM (linkedom) rather than on HTML text, because the structures a model needs
 * to read a page — tables, nested lists, code blocks — can only be told apart from the tree.
 * The reader is a model, not a person round-tripping the document, so the output keeps structure
 * and text and drops styling, scripts and media (an image keeps its alt text).
 *
 * Deep trees: below `MAX_RENDER_DEPTH` levels a subtree is rendered as its plain text. Pages that
 * nest thousands of levels exist (generated markup, attacks on parsers), and rendering them
 * level by level would overflow the call stack.
 */
import { forwardSearch } from "./forward-search.js";
import { TEXT_NODE, attributeOf, gapOfElement, isDropped, tagOf, textOf, type DomNode } from "./tag-gaps.js";

export type { DomNode };

const DOCUMENT_NODE = 9;
const FRAGMENT_NODE = 11;
const MAX_RENDER_DEPTH = 200;
/**
 * Empty cells one page's tables may be filled up with. A row of many cells over many rows of one makes the fill grow
 * with the product of the two: 116,000 characters of HTML became 48 million of text (T-2067).
 */
const MAX_FILL_CELLS = 100_000;

type RenderContext = {
  readonly baseUrl: URL | undefined;
  readonly depth: number;
  /** Nesting level of the enclosing list, -1 outside any list. */
  readonly listLevel: number;
  /** What is left of `MAX_FILL_CELLS`, shared by the whole page. */
  readonly fill: { cellsLeft: number };
};

function attribute(node: DomNode, name: string): string | undefined {
  const value = node.getAttribute?.(name);
  return value === null || value === undefined ? undefined : value;
}

function children(node: DomNode): DomNode[] {
  return Array.from(node.childNodes);
}

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, " ");
}

function resolveHref(href: string, baseUrl: URL | undefined): string {
  const resolved = URL.parse(href, baseUrl?.toString());
  return resolved ? resolved.toString() : href;
}

function renderChildren(node: DomNode, ctx: RenderContext): string {
  const next = { ...ctx, depth: ctx.depth + 1 };
  return joinInline(children(node).map((child) => renderNode(child, next)));
}

/**
 * Joins what neighbouring nodes became. A space on both sides of a seam is one space, as a browser shows it. After a
 * line break a space stays: whether it is an indent is `normalizeMarkdown`'s to say.
 */
function joinInline(parts: readonly string[]): string {
  let joined = "";
  let endsInSpace = false;
  for (const part of parts) {
    const kept: string = endsInSpace && part.startsWith(" ") ? part.slice(1) : part;
    if (kept === "") continue;
    joined += kept;
    endsInSpace = kept.endsWith(" ");
  }
  return joined;
}

/** Text on lines of its own. One without text still ends the line it stands in. */
function block(content: string): string {
  const trimmed = content.trim();
  return trimmed ? `\n\n${trimmed}\n\n` : "\n";
}

/**
 * Puts marks around inline text. Space just inside the element goes outside the marks, not away: in
 * `<b>ignore </b>previous` it is the only space between two words, and without it the model reads one word and the
 * injection scan misses the phrase (T-2062). An element with nothing but space leaves that space.
 */
function wrapInline(content: string, wrap: (inner: string) => string): string {
  const inner = content.trim();
  if (!inner) return content;
  const before = content.slice(0, content.length - content.trimStart().length);
  const after = content.slice(content.trimEnd().length);
  return `${before}${wrap(inner)}${after}`;
}

/** Text without marks: what inline code and a tree too deep to render are shown as. */
function plainText(node: DomNode): string {
  return textOf(node, collapseSpaces).replace(/ {2,}/g, " ");
}

/** Sets an element's text apart from its neighbours the way the page shows it. */
function apart(node: DomNode, tag: string, content: string): string {
  const gap = gapOfElement(node, tag);
  return gap === "line" ? block(content) : gap === "space" ? joinInline([" ", content, " "]) : content;
}

/** A fence longer than any backtick run inside the code, so the code cannot close it early. */
function fenceFor(code: string): string {
  const longestRun = Math.max(0, ...Array.from(code.matchAll(/`+/g), (m) => m[0].length));
  return "`".repeat(Math.max(3, longestRun + 1));
}

function renderPre(node: DomNode): string {
  const code = textOf(node).replace(/^\n/, "").trimEnd();
  const codeChild = children(node).find((child) => tagOf(child) === "CODE");
  const languageClass = codeChild ? attribute(codeChild, "class") : undefined;
  const language = languageClass?.match(/(?:^|\s)(?:language|lang)-([\w+-]+)/)?.[1] ?? "";
  const fence = fenceFor(code);
  return `\n\n${fence}${language}\n${code}\n${fence}\n\n`;
}

function renderList(node: DomNode, ordered: boolean, ctx: RenderContext): string {
  const level = ctx.listLevel + 1;
  const indent = "  ".repeat(level);
  const lines: string[] = [];
  let index = 1;
  for (const item of children(node)) {
    if (tagOf(item) !== "LI") continue;
    const itemCtx: RenderContext = { ...ctx, depth: ctx.depth + 1, listLevel: level };
    const marker = ordered ? `${String(index)}.` : "-";
    let inlineParts: string[] = [];
    let marked = false;
    // What follows a nested list comes after it, as on the page: an item's text is the runs between its nested lists.
    const endRun = (): void => {
      const text = joinInline(inlineParts).replace(/\n{2,}/g, "\n").trim().split("\n").join(`\n${indent}  `);
      inlineParts = [];
      if (!marked) lines.push(`${indent}${marker} ${text}`.trimEnd());
      else if (text !== "") lines.push(`${indent}  ${text}`);
      marked = true;
    };
    for (const child of children(item)) {
      const childTag = tagOf(child);
      if (childTag !== "UL" && childTag !== "OL") {
        inlineParts.push(renderNode(child, itemCtx));
        continue;
      }
      endRun();
      const nested = renderList(child, childTag === "OL", itemCtx).replace(/^\n+|\n+$/g, "");
      if (nested !== "") lines.push(nested);
    }
    endRun();
    index += 1;
  }
  const body = lines.join("\n");
  return level === 0 ? block(body) : `\n${body}\n`;
}

function renderTableCell(cell: DomNode, ctx: RenderContext): string {
  return collapseSpaces(renderChildren(cell, ctx)).trim().replace(/\|/g, "\\|");
}

/** Rows of this table only — rows of a table nested in a cell belong to that inner table. */
function tableRows(table: DomNode): DomNode[] {
  const rows: DomNode[] = [];
  for (const child of children(table)) {
    const tag = tagOf(child);
    if (tag === "TR") rows.push(child);
    else if (tag === "THEAD" || tag === "TBODY" || tag === "TFOOT") rows.push(...children(child).filter((row) => tagOf(row) === "TR"));
  }
  return rows;
}

function renderTable(node: DomNode, ctx: RenderContext): string {
  const rows = tableRows(node).map((row) =>
    children(row)
      .filter((cell) => tagOf(cell) === "TD" || tagOf(cell) === "TH")
      .map((cell) => renderTableCell(cell, { ...ctx, depth: ctx.depth + 1 })),
  );
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (width === 0) return block("");
  // Past the page's limit the short rows stay short: nothing is lost, the missing cells are only not drawn.
  const missing = rows.reduce((sum, row) => sum + width - row.length, 0);
  const filled = missing <= ctx.fill.cellsLeft;
  if (filled) ctx.fill.cellsLeft -= missing;
  const pad = (row: string[]): string[] => (filled ? [...row, ...Array<string>(width - row.length).fill("")] : row);
  const line = (row: string[]): string => `| ${pad(row).join(" | ")} |`;
  const [header, ...body] = rows;
  const separator = `| ${Array<string>(width).fill("---").join(" | ")} |`;
  return block([line(header ?? []), separator, ...body.map(line)].join("\n"));
}

function renderBlockquote(node: DomNode, ctx: RenderContext): string {
  const inner = normalizeMarkdown(renderChildren(node, ctx));
  return inner ? block(inner.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n")) : block("");
}

function renderElement(node: DomNode, tag: string, ctx: RenderContext): string {
  if (isDropped(tag)) return apart(node, tag, "");
  if (ctx.depth > MAX_RENDER_DEPTH && node.childNodes.length > 0) return apart(node, tag, collapseSpaces(plainText(node)));

  const heading = tag.match(/^H([1-6])$/)?.[1];
  if (heading) return block(`${"#".repeat(Number(heading))} ${collapseSpaces(renderChildren(node, ctx)).trim()}`);

  switch (tag) {
    case "BR":
      return "\n";
    case "HR":
      return "\n\n---\n\n";
    case "A": {
      const content = renderChildren(node, ctx);
      const href = attribute(node, "href");
      if (!href || href.startsWith("javascript:")) return wrapInline(content, collapseSpaces);
      const target = resolveHref(href, ctx.baseUrl);
      // A link without text shows its address, kept apart from the words around it by the space it held.
      if (content.trim() === "") return `${content}${target}${content}`;
      return wrapInline(content, (label) => `[${collapseSpaces(label)}](${target})`);
    }
    case "STRONG":
    case "B":
      return wrapInline(renderChildren(node, ctx), (inner) => `**${inner}**`);
    case "EM":
    case "I":
      return wrapInline(renderChildren(node, ctx), (inner) => `*${inner}*`);
    case "CODE":
    case "KBD":
    case "SAMP":
      return wrapInline(plainText(node), (code) => `\`${collapseSpaces(code)}\``);
    case "PRE":
      return renderPre(node);
    case "UL":
      return renderList(node, false, ctx);
    case "OL":
      return renderList(node, true, ctx);
    case "LI":
      return block(`- ${collapseSpaces(renderChildren(node, ctx)).trim()}`);
    case "BLOCKQUOTE":
      return renderBlockquote(node, ctx);
    case "TABLE":
      return renderTable(node, ctx);
    case "IMG":
      return apart(node, tag, collapseSpaces(attributeOf(node, "alt") ?? "").trim());
    default:
      return apart(node, tag, renderChildren(node, ctx));
  }
}

function renderNode(node: DomNode, ctx: RenderContext): string {
  if (node.nodeType === TEXT_NODE) return collapseSpaces(node.textContent ?? "");
  const tag = tagOf(node);
  if (tag !== undefined) return renderElement(node, tag, ctx);
  // Document and fragment nodes are containers; comments and the rest carry no page text.
  return node.nodeType === DOCUMENT_NODE || node.nodeType === FRAGMENT_NODE ? renderChildren(node, ctx) : "";
}

/**
 * Tidies whitespace without touching code blocks: blank-only lines become empty, runs of blank
 * lines collapse to one, trailing spaces go.
 */
function normalizeMarkdown(markdown: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const rawLine of markdown.split("\n")) {
    const fenceMatch = rawLine.match(/^(`{3,})/);
    if (fence !== undefined) {
      out.push(rawLine);
      if (fenceMatch?.[1] && rawLine.trim() === fence) fence = undefined;
      continue;
    }
    if (fenceMatch?.[1]) fence = fenceMatch[1];
    const line = rawLine.trimEnd();
    const isListOrQuote = /^\s*([-*]|\d+\.)\s/.test(line) || line.startsWith(">");
    const tidy = isListOrQuote ? line : line.trimStart();
    if (tidy === "" && (out.length === 0 || out[out.length - 1] === "")) continue;
    out.push(tidy);
  }
  return out.join("\n").trim();
}

/** Renders a DOM subtree (usually `document.body`) as Markdown. `pageUrl` makes relative links absolute. */
export function domToMarkdown(root: DomNode, pageUrl?: string): string {
  const baseUrl = pageUrl === undefined ? undefined : (URL.parse(pageUrl) ?? undefined);
  return normalizeMarkdown(renderNode(root, { baseUrl, depth: 0, listLevel: -1, fill: { cellsLeft: MAX_FILL_CELLS } }));
}

/** The marks this module puts in front of a line: quote, list item, heading — nested ones one after another. */
const LINE_MARKS = /^(?:\s*(?:>|-|\d+\.|#{1,6})(?=\s|$))+\s*/;
/** A line that is nothing but a mark: a horizontal rule, or the row under a table's header. */
const MARK_ONLY_LINE = /^(?:---|(?:\| --- )+\|)$/;
/** A code fence up to the end of its line, with the language it names. */
const CODE_FENCE = /(?<!`)`{3,}[\w+-]*$/gm;
/** A link's `[`: what follows is its label, which may hold a `[1]` of the page's, then the address or the clipped end. */
const LINK_OPEN = /\[(?=[^[\]\n]*(?:\[[^[\]\n]*\][^[\]\n]*)*(?:\]\(|(?![^])))/g;
/** A link's `](address)`: parentheses in pairs, one opened and never closed, or cut by the clipped end. */
const LINK_ADDRESS = /\]\((?:[^()\s]*(?:\([^()\s]*\)[^()\s]*)*\)|[^()\s]*\([^()\s]*\)|[^()\s]*(?:\([^()\s]*\)?[^()\s]*)?(?![^]))/g;
/** The `|` between cells. A table inside a cell has its own escaped and its separator row folded into the line. */
const CELL_MARKS = / \\*\|(?: ---(?= \\*\|))?(?= )/g;
/** The page's own `|` in a cell, escaped once per table around it. */
const ESCAPED_PIPE = /(?<!\\)\\+\|/g;

/**
 * What `domToMarkdown` wrote, without the marks it put there: quote, list, heading, rule, fence, bold, italic, code,
 * link and table. For the injection scan only, never shown: a mark inside a phrase hides it (T-2055, T-2060). It
 * reads the text as shown, after clipping, so nothing the model did not get is scanned; a pair cut in half is why
 * `*` and backticks go one by one. The page's own go too, which costs nothing: the scan also reads the shown text,
 * link addresses included. Other brackets stay, they can be the phrase (`[INST]`).
 *
 * Not `markdownToText`: that one writes text to be read and keeps what it cannot pair.
 * Known limit: an address with a `)` too many, or with a space because it could not be parsed, has no certain end;
 * a part of it stays.
 */
export function withoutMarks(markdown: string): string {
  const inline = markdown.replace(CODE_FENCE, "").replace(LINK_OPEN, "").replace(LINK_ADDRESS, "").replace(/[*`]/g, "");
  const lines: string[] = [];
  for (const marked of inline.split("\n")) {
    const line = marked.replace(LINE_MARKS, "");
    if (MARK_ONLY_LINE.test(line)) continue;
    lines.push(line.startsWith("| ") ? ` ${line} `.replace(CELL_MARKS, "").replace(ESCAPED_PIPE, "|").trim() : line);
  }
  return lines.join("\n");
}

/**
 * `[label](address)` → `label`, and the same for an image's `![`. An image may have no label, a link may not.
 * Every opening before a `]` shares that `]`, so one that fails rules out the rest up to there.
 */
function dropLinks(line: string, open: "![" | "["): string {
  let out = "";
  let written = 0;
  let next = 0;
  for (let at = line.indexOf(open); at !== -1; at = line.indexOf(open, next)) {
    const labelStart = at + open.length;
    const labelEnd = line.indexOf("]", labelStart);
    if (labelEnd === -1) break;
    next = labelEnd + 1;
    if (line[next] !== "(" || (open === "[" && labelEnd === labelStart)) continue;
    const addressEnd = line.indexOf(")", next + 1);
    if (addressEnd === -1) break;
    out += line.slice(written, at) + line.slice(labelStart, labelEnd);
    written = next = addressEnd + 1;
  }
  return out + line.slice(written);
}

/**
 * `**bold**` and `*italic*` → their text, for text without a line break. The text inside neither starts nor ends with
 * a space, and it runs to the nearest closing mark that leaves two characters or more; one character is the last resort.
 */
function dropEmphasis(text: string): string {
  const marks = [
    { mark: "**", closing: forwardSearch(text, /(?<=\S)\*\*/) },
    { mark: "*", closing: forwardSearch(text, /(?<=\S)\*/) },
  ];
  let out = "";
  let written = 0;
  let next = 0;
  for (let at = text.indexOf("*"); at !== -1; at = text.indexOf("*", next)) {
    next = at + 1;
    for (const { mark, closing } of marks) {
      const start = at + mark.length;
      if (!text.startsWith(mark, at) || !/\S/.test(text.charAt(start))) continue;
      const end = closing(start + 2)?.start ?? (text.startsWith(mark, start + 1) ? start + 1 : undefined);
      if (end === undefined) continue;
      out += text.slice(written, at) + text.slice(start, end);
      written = next = end + mark.length;
      break;
    }
  }
  return out + text.slice(written);
}

/** A table row's cells, two spaces apart; a line without a `|` of its own is left as it is. */
function dropCellMarks(line: string): string {
  const row = line.replace(/^\|\s*/, "");
  const cells = (row.endsWith("|") ? row.slice(0, -1).trimEnd() : row).split(/(?<!\\)\|/);
  const last = cells.length - 1;
  const inner = cells.map((cell, i) => {
    const started = i === 0 ? cell : cell.trimStart();
    return i === last ? started : started.trimEnd();
  });
  return inner.join("  ");
}

/** What a line of text may not cross besides `\n`: an emphasis never spans one. */
const UNBROKEN = /[^\r\u2028\u2029]+/g;

/**
 * Plain text of a Markdown string — for `extractMode: "text"`. Keeps code and link labels, drops markup. The text can
 * be a whole response of somebody else's, so every step takes time proportional to its length (T-2063).
 */
export function markdownToText(markdown: string): string {
  const lines: string[] = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^`{3,}/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      lines.push(line);
      continue;
    }
    if (/^\|(\s*-{3,}\s*\|)+$/.test(line)) continue;
    lines.push(
      dropCellMarks(
        dropLinks(dropLinks(line, "!["), "[")
          .replace(/`([^`]+)`/g, "$1")
          .replace(UNBROKEN, dropEmphasis)
          .replace(/^#{1,6}\s+/, "")
          .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
          .replace(/^>\s?/, ""),
      ).replace(/\\\|/g, "|"),
    );
  }
  return lines
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
