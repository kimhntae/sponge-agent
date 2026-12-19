/**
 * adapters/channels/telegram/markdown-html.ts
 *
 * Converts standard LLM Markdown to Telegram HTML (`parse_mode: "HTML"`). A pure function with no IO.
 * The Markdown is read by the shared reader (`core/text/markdown.ts`, T-1963) — the CLI draws the same reading;
 * this module only writes HTML from it and keeps the safety net below.
 *
 * Why HTML: we used to send the legacy Markdown parse mode. That syntax has no `**`, `#`, quotes,
 * or strikethrough, and it cannot nest. Many LLM answers got a 400 `can't parse entities` and fell back
 * to plain text, which dropped all formatting (2026-09-29). HTML has only three characters to escape
 * (`<`, `>`, `&`) and a small set of allowed tags, so it is easy to guarantee output Telegram accepts.
 * MarkdownV2 requires escaping 18 special characters depending on context, so the same 400 recurs.
 *
 * What is read is listed in `core/text/markdown.ts`. Here: headings become one bold line, lists use `•`, quotes
 * become `<blockquote>`, and GFM tables become one `•` line per body row with header names before the values
 * (`renderTableRows`, applied as a Markdown pre-pass by `flattenMarkdownTables`). Everything else is only escaped.
 *
 * **Safety net**: the tags in the result are checked for pairing. If they do not match (a rare input
 * where formatting marks cross), the original text is returned with only escaping and no formatting.
 * The output of this function is therefore always HTML that Telegram accepts. That fallback is reported
 * back (`formatting: "dropped"` from `convertMarkdownToTelegramHtml`) rather than logged here: this module
 * has no IO, and only the caller knows the chat and run, so the caller logs it (T-1398 — a reply whose bold
 * showed as raw asterisks left no trace of where the formatting went).
 */

import {
  flattenMarkdownTables,
  parseMarkdownBlocks,
  readNumberedLine,
  renderTableRows,
  type InlineMark,
  type InlineToken,
  type MarkdownBlock,
} from "../../../core/text/markdown.js";

// Re-exported for the sender, which flattens tables before its 4096-character split.
export { flattenMarkdownTables };

/** Telegram HTML has no horizontal rule tag, so a rule is a fixed-width line of box-drawing characters. */
export const TELEGRAM_RULE = "──────────";

const ALLOWED_TAGS = new Set(["b", "i", "s", "code", "pre", "a", "blockquote"]);

export function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
  return escapeTelegramHtml(text).replace(/"/g, "&quot;");
}

/**
 * Converts standard Markdown to Telegram HTML. An empty string returns an empty string.
 * Tables are first rewritten as Markdown list lines (`flattenMarkdownTables`), so a caller that already
 * flattened the text gets the same result.
 */
export function markdownToTelegramHtml(markdown: string): string {
  return convertMarkdownToTelegramHtml(markdown).html;
}

/**
 * The converted HTML, plus whether the safety net threw the formatting away. `"dropped"` means the
 * result is the escaped source with no tags; a plain input with nothing to format is still `"kept"`.
 */
export type TelegramHtmlConversion = { html: string; formatting: "kept" | "dropped" };

/** Same conversion as `markdownToTelegramHtml`, for a sender that must log when formatting is lost. */
export function convertMarkdownToTelegramHtml(markdown: string): TelegramHtmlConversion {
  const source = flattenMarkdownTables(markdown.split("\u0000").join(""));
  // Tables were flattened above; reading them again would take a flattened row for a table.
  const html = parseMarkdownBlocks(source, { tables: false }).map(blockHtml).join("\n");
  return isBalancedTelegramHtml(html)
    ? { html, formatting: "kept" }
    : { html: escapeTelegramHtml(source), formatting: "dropped" };
}

function blockHtml(block: MarkdownBlock): string {
  switch (block.kind) {
    case "code": {
      const lang = block.lang ? ` class="language-${escapeAttr(block.lang)}"` : "";
      return `<pre><code${lang}>${escapeTelegramHtml(block.text)}</code></pre>`;
    }
    case "quote":
      return `<blockquote>${block.lines.map((line) => inlineHtml(line.tokens)).join("\n")}</blockquote>`;
    case "heading":
      // The heading is already bold, so inner bold is stripped; Telegram does not guarantee nested `<b><b>`.
      return `<b>${inlineHtml(block.inline.tokens).replace(/<\/?b>/g, "")}</b>`;
    case "list":
      return `${block.indent}• ${inlineHtml(block.inline.tokens)}`;
    case "line": {
      const numbered = readNumberedLine(block.inline.source);
      return numbered ? `${numbered.indent}${numbered.number}. ${inlineHtml(numbered.inline.tokens)}` : inlineHtml(block.inline.tokens);
    }
    case "rule":
      return TELEGRAM_RULE;
    case "table":
      // Not produced with `tables: false`; written as its list lines if a reader ever passes one.
      return parseMarkdownBlocks(renderTableRows(block.header, block.rows).join("\n"), { tables: false })
        .map(blockHtml)
        .join("\n");
  }
}

const TAG: Record<InlineMark, string> = { bold: "b", italic: "i", strike: "s" };

/** Writes tokens in reading order. Crossing marks give unpaired tags, which the safety net catches. */
function inlineHtml(tokens: readonly InlineToken[]): string {
  return tokens
    .map((token) => {
      switch (token.kind) {
        case "text":
          return escapeTelegramHtml(token.text);
        case "code":
          return `<code>${escapeTelegramHtml(token.text)}</code>`;
        case "link":
          return `<a href="${escapeAttr(token.url)}">${inlineHtml(token.label)}</a>`;
        case "open":
          return `<${TAG[token.mark]}>`;
        case "close":
          return `</${TAG[token.mark]}>`;
      }
    })
    .join("");
}

/** Whether only allowed tags are used and they pair up in stack order. */
export function isBalancedTelegramHtml(html: string): boolean {
  const stack: string[] = [];
  for (const m of html.matchAll(/<(\/?)([a-z]+)(?:\s[^>]*)?>/g)) {
    const [, close, name] = m;
    if (!ALLOWED_TAGS.has(name!)) return false;
    if (close) {
      if (stack.pop() !== name) return false;
    } else {
      stack.push(name!);
    }
  }
  return stack.length === 0;
}
