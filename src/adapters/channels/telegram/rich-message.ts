/**
 * adapters/channels/telegram/rich-message.ts
 *
 * Turns a text that holds a Markdown table into a Telegram rich message (Bot API `InputRichMessage`), the only form
 * Telegram draws a table in (T-2013). Pure, no IO. A text without a table is not converted: it keeps going out as
 * HTML (`markdown-html.ts`), so a fault here can only touch replies with a table.
 *
 * The model's Markdown is never handed to Telegram's own Markdown mode: that mode reads pictures, files and buttons,
 * and Telegram would fetch a picture's address before anyone taps it. The blocks are built from the shared reader's
 * result (`core/text/markdown.ts`), which also decides which link targets are allowed, and the types below name
 * every kind this module can produce — there is none for a picture, a file or a button.
 *
 * What each piece becomes: lines that follow each other are one paragraph, a blank line starts the next; a heading is
 * a bold line, as in the HTML form; `-`/`*` and numbered lines are real lists, nested by indentation, and an indented
 * line or code fence below an item belongs to it. Marks that cross (`**a *b** c*`) leave that one line or cell as
 * written, where the HTML form has to drop the formatting of the whole message.
 *
 * The limits are counted here, before sending, so a text past them goes out the old way without a wasted request and
 * the log can tell "too large" from "rejected".
 */
import {
  inlineTree,
  parseInline,
  parseMarkdownBlocks,
  readNumberedLine,
  type InlineNode,
  type InlineText,
  type MarkdownBlock,
} from "../../../core/text/markdown.js";
import { TELEGRAM_RULE } from "./markdown-html.js";
import type { TextSegment } from "../../../contracts/channels/text-format.js";

export type RichText = string | RichSpan | RichText[];
type RichSpan =
  | { type: "bold" | "italic" | "strikethrough" | "code"; text: RichText }
  | { type: "url"; text: RichText; url: string }
  | { type: "email_address"; text: RichText; email_address: string };

type RichParagraph = { type: "paragraph"; text: RichText };
type RichListItem = { blocks: RichBlock[]; value?: number; type?: "1" };
type RichList = { type: "list"; items: RichListItem[] };
type RichCell = { text: RichText; is_header?: true; align: "left"; valign: "top" };
export type RichBlock =
  | RichParagraph
  | { type: "pre"; text: string; language?: string }
  | { type: "blockquote"; blocks: RichBlock[] }
  | RichList
  | { type: "table"; is_bordered: true; cells: RichCell[][] };

export type RichMessage = { blocks: RichBlock[] };

export type RichConversion =
  | { readonly kind: "no_table" }
  | { readonly kind: "over_limit" }
  | { readonly kind: "rich"; readonly message: RichMessage };

/** Telegram's limits for one rich message (Bot API docs, "Rich Message Limits"). */
export const RICH_MESSAGE_LIMITS = { characters: 32_768, blocks: 500, depth: 16, columns: 20 } as const;

/** The rich form of a text, or why there is none. `segments` are one message, as `TelegramSender.sendText` takes it. */
export function toRichMessage(segments: readonly TextSegment[]): RichConversion {
  const builder = new BlockBuilder();
  let hasTable = false;
  let midLine = false;
  for (const { text, format } of segments) {
    if (text === "") continue;
    if (format === "plain") {
      text.split("\n").forEach((line, i) => builder.plainLine(line, midLine && i === 0));
    } else {
      const blocks = parseMarkdownBlocks(text);
      hasTable ||= blocks.some((block) => block.kind === "table");
      blocks.forEach((block, i) => builder.markdown(block, midLine && i === 0));
    }
    builder.endSegment();
    midLine = !text.endsWith("\n");
  }
  if (!hasTable) return { kind: "no_table" };
  return withinLimits(builder.blocks) ? { kind: "rich", message: { blocks: builder.blocks } } : { kind: "over_limit" };
}

/** A list still taking items: how far it is indented, and whether its items are numbered. */
type OpenList = { readonly indent: number; readonly numbered: boolean; readonly list: RichList };

/** An indentation this much past a list item's own puts a line inside the item (the width of `- `). */
const INSIDE_ITEM = 2;

class BlockBuilder {
  readonly blocks: RichBlock[] = [];
  /** The paragraph the next line joins, at the top level or in a list item; none after a blank line or another block. */
  private paragraph: RichParagraph | undefined;
  private lists: OpenList[] = [];

  /** One line shown as written. `joins` continues the line the previous segment stopped in. */
  plainLine(line: string, joins: boolean): void {
    if (line.trim() !== "") this.topLevelLine(line, joins);
    else if (!joins) this.paragraph = undefined;
  }

  /** A list does not run on into the next segment: that one is another text. */
  endSegment(): void {
    if (this.lists.length === 0) return;
    this.lists = [];
    this.paragraph = undefined;
  }

  markdown(block: MarkdownBlock, joins: boolean): void {
    switch (block.kind) {
      case "line":
        return this.line(block.inline, joins);
      case "heading":
        return this.topLevelLine({ type: "bold", text: textOf(block.inline, { dropBold: true }) }, joins);
      case "list":
        return this.item(widthOf(block.indent), undefined, textOf(block.inline));
      case "code":
        return this.code(block);
      case "rule":
        return this.topLevelBlock({ type: "paragraph", text: TELEGRAM_RULE });
      case "quote": {
        const text = concat(block.lines.flatMap((line, i) => (i === 0 ? [textOf(line)] : ["\n", textOf(line)])));
        if (!isBlank(text)) this.topLevelBlock({ type: "blockquote", blocks: [{ type: "paragraph", text }] });
        return;
      }
      case "table": {
        const cell = (text: string): RichText => textOf(inlineOf(text));
        return this.topLevelBlock({
          type: "table",
          is_bordered: true,
          cells: [
            block.header.map((text) => ({ text: cell(text), is_header: true, align: "left", valign: "top" })),
            ...block.rows.map((row) => row.map((text): RichCell => ({ text: cell(text), align: "left", valign: "top" }))),
          ],
        });
      }
    }
  }

  private line(inline: InlineText, joins: boolean): void {
    const { source } = inline;
    if (source.trim() === "") {
      if (!joins) this.paragraph = undefined;
      return;
    }
    const numbered = joins ? undefined : readNumberedLine(source);
    if (numbered) return this.item(widthOf(numbered.indent), numbered.number, textOf(numbered.inline));
    const item = joins ? undefined : this.itemHolding(widthOf(/^\s*/.exec(source)![0]));
    if (!item) return this.topLevelLine(textOf(inline), joins);
    this.append(item.blocks, textOf(inlineOf(source.trimStart())), false);
  }

  private topLevelLine(text: RichText, joins: boolean): void {
    if (this.lists.length > 0) {
      this.lists = [];
      this.paragraph = undefined;
    }
    this.append(this.blocks, text, joins);
  }

  private append(into: RichBlock[], text: RichText, joins: boolean): void {
    if (this.paragraph) {
      this.paragraph.text = join(this.paragraph.text, joins ? "" : "\n", text);
      return;
    }
    this.paragraph = { type: "paragraph", text };
    into.push(this.paragraph);
  }

  private topLevelBlock(block: RichBlock): void {
    this.lists = [];
    this.paragraph = undefined;
    this.blocks.push(block);
  }

  private code(block: Extract<MarkdownBlock, { kind: "code" }>): void {
    if (block.text.trim() === "") return;
    const indent = block.indent ?? "";
    const item = this.itemHolding(widthOf(indent));
    const text = indent === "" ? block.text : block.text.split("\n").map((line) => dropIndent(line, indent.length)).join("\n");
    const pre: RichBlock = { type: "pre", text, ...(block.lang !== "" ? { language: block.lang } : {}) };
    if (!item) return this.topLevelBlock(pre);
    this.paragraph = undefined;
    item.blocks.push(pre);
  }

  private item(indent: number, number: number | undefined, text: RichText): void {
    const numbered = number !== undefined;
    while (this.lists.length > 0 && indent < this.lists.at(-1)!.indent) this.lists.pop();
    let open = this.lists.at(-1);
    if (open && indent < open.indent + INSIDE_ITEM && open.numbered !== numbered) {
      this.lists.pop();
      open = undefined;
    }
    if (!open || indent >= open.indent + INSIDE_ITEM) {
      const holder = this.lists.at(-1)?.list.items.at(-1)?.blocks ?? this.blocks;
      open = { indent, numbered, list: { type: "list", items: [] } };
      holder.push(open.list);
      this.lists.push(open);
    }
    this.paragraph = { type: "paragraph", text };
    open.list.items.push({ blocks: [this.paragraph], ...(numbered ? { value: number, type: "1" as const } : {}) });
  }

  /** The list item that a line indented this far belongs to, closing the lists it is outside of. */
  private itemHolding(indent: number): RichListItem | undefined {
    while (this.lists.length > 0 && indent < this.lists.at(-1)!.indent + INSIDE_ITEM) {
      this.lists.pop();
      this.paragraph = undefined;
    }
    return this.lists.at(-1)?.list.items.at(-1);
  }
}

function widthOf(indent: string): number {
  return indent.replaceAll("\t", "    ").length;
}

function dropIndent(line: string, count: number): string {
  let at = 0;
  while (at < count && (line[at] === " " || line[at] === "\t")) at += 1;
  return line.slice(at);
}

function inlineOf(source: string): InlineText {
  return { source, tokens: parseInline(source) };
}

function textOf(inline: InlineText, options: { dropBold?: boolean } = {}): RichText {
  const tree = inlineTree(inline.tokens);
  return tree === undefined ? inline.source : concat(tree.map((node) => spanOf(node, options.dropBold === true)));
}

function spanOf(node: InlineNode, dropBold: boolean): RichText {
  switch (node.kind) {
    case "text":
      return node.text;
    case "code":
      return { type: "code", text: node.text };
    case "link": {
      const text = concat(node.children.map((child) => spanOf(child, dropBold)));
      const email = /^mailto:([^?]+)$/i.exec(node.url)?.[1];
      return email === undefined ? { type: "url", text, url: node.url } : { type: "email_address", text, email_address: email };
    }
    case "bold":
    case "italic":
    case "strike": {
      const text = concat(node.children.map((child) => spanOf(child, dropBold)));
      if (node.kind === "bold" && dropBold) return text;
      return { type: node.kind === "strike" ? "strikethrough" : node.kind, text };
    }
  }
}

const join = (a: RichText, between: string, b: RichText): RichText => concat([a, between, b]);

/** One text from several, with neighbouring strings merged; a single piece is returned as it is. */
function concat(parts: readonly RichText[]): RichText {
  const out: RichText[] = [];
  for (const part of parts.flatMap((p) => (isTexts(p) ? p : [p]))) {
    if (part === "") continue;
    const last = out.at(-1);
    if (typeof part === "string" && typeof last === "string") out[out.length - 1] = last + part;
    else out.push(part);
  }
  return out.length === 0 ? "" : out.length === 1 ? out[0]! : out;
}

function isTexts(text: RichText): text is RichText[] {
  return Array.isArray(text);
}

const isBlank = (text: RichText): boolean => typeof text === "string" && text.trim() === "";

/**
 * Whether the blocks fit in one rich message. Counted the strict way where the documentation leaves room — a table
 * and a list count beside their rows and items, and an item is a nesting level of its own — because a text wrongly
 * held back only goes out the old way, while one wrongly let through costs a rejected request.
 */
function withinLimits(blocks: readonly RichBlock[]): boolean {
  let characters = 0;
  let count = 0;
  let depth = 0;
  let columns = 0;

  const text = (value: RichText, level: number): void => {
    if (typeof value === "string") {
      characters += value.length;
      depth = Math.max(depth, level);
    } else if (isTexts(value)) {
      for (const part of value) text(part, level);
    } else {
      text(value.text, level + 1);
    }
  };
  const block = (value: RichBlock, level: number): void => {
    count += 1;
    switch (value.type) {
      case "paragraph":
      case "pre":
        return text(value.text, level);
      case "blockquote":
        return value.blocks.forEach((inner) => block(inner, level + 1));
      case "list":
        for (const item of value.items) {
          count += 1;
          item.blocks.forEach((inner) => block(inner, level + 2));
        }
        return;
      case "table":
        for (const row of value.cells) {
          count += 1;
          columns = Math.max(columns, row.length);
          for (const cell of row) text(cell.text, level + 1);
        }
    }
  };
  for (const value of blocks) block(value, 1);

  return (
    characters <= RICH_MESSAGE_LIMITS.characters &&
    count <= RICH_MESSAGE_LIMITS.blocks &&
    depth <= RICH_MESSAGE_LIMITS.depth &&
    columns <= RICH_MESSAGE_LIMITS.columns
  );
}
