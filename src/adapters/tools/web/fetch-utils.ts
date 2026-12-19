/**
 * Readable content from an HTML page, for web_fetch.
 *
 * Order of preference: Readability (the article without navigation and ads) → the whole page
 * converted from the DOM → tag-stripped plain text. Each step down is reported in the result
 * (`extractor`, `skipped`) so the caller can log why, instead of the fallback happening silently.
 *
 * Two limits here keep the usual page quick: very large HTML never becomes a DOM, and very deep DOMs skip Readability.
 * They do not bound the time — 2,400 characters of nested `<div>` can hold Readability for seconds (T-2067). That is
 * `page-extractor.ts`, which runs `extractHtml` in a child process it can stop and falls back to `htmlToPlainText`.
 */
import { forwardSearch } from "./forward-search.js";
import { domToMarkdown, markdownToText } from "./html-markdown.js";
import { isWordTag, textOf, type DomNode } from "./tag-gaps.js";
import { errorMessage } from "../../../contracts/errors.js";

export type ExtractMode = "markdown" | "text";

/** Above this many characters the page is not parsed into a DOM at all. */
const MAX_DOM_HTML_CHARS = 1_000_000;
/** Above this DOM depth Readability is skipped and the page is converted as a whole. */
const MAX_READABILITY_DEPTH = 3_000;

export type HtmlSkipReason =
  | "too-large"
  | "too-deep"
  | "readability-empty"
  | "readability-error"
  | "readability-disabled"
  // Set by `page-extractor.ts`, which runs this module in a process of its own:
  | "too-slow"
  | "out-of-memory"
  | "worker-failed";

export type HtmlExtraction = {
  text: string;
  title?: string;
  extractor: "readability" | "dom" | "plain";
  /** Why Readability's output is not the result. Absent when Readability produced it. */
  skipped?: HtmlSkipReason;
  /** Readability's error message when `skipped` is "readability-error". */
  readabilityError?: string;
  /** How the child process ended when `skipped` is "out-of-memory" or "worker-failed". */
  workerError?: string;
};

/**
 * The two DOM libraries, imported on first use: most sessions never fetch HTML, and both are large.
 * No module-level copy is kept — the ESM loader already keeps a loaded module, and does not keep a
 * failed resolution, so a call after a failed import simply tries again.
 */
export async function domLibraries() {
  const { parseHTML } = await import("linkedom");
  const { Readability } = await import("@mozilla/readability");
  return { Readability, parseHTML };
}

const ENTITIES: Readonly<Record<string, string>> = { nbsp: " ", amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

/** The character a number refers to; a number that names none is U+FFFD, as in a browser and in the DOM path. */
function characterAt(codePoint: number): string {
  const names = codePoint > 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff);
  return names ? String.fromCodePoint(codePoint) : "\uFFFD";
}

/** Decodes the character references that matter for reading text (named basics and numeric forms). */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) return characterAt(parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return characterAt(parseInt(name.slice(1), 10));
    return ENTITIES[name.toLowerCase()] ?? match;
  });
}

/** Closing tags after which text starts on a new line (`</br>` browsers treat as `<br>`, so it counts too). */
const LINE_BREAK_TAGS = ["p", "div", "li", "tr", "h[1-6]", "section", "article", "br"];
const LINE_BREAK = new RegExp(`</(?:${LINE_BREAK_TAGS.join("|")})\\s*>|<br\\s*/?>`, "gi");

/** Elements whose content is not the page's text. */
const UNREAD_TAGS = ["script", "style", "noscript", "template"];
const UNREAD_TAG_OPEN = new RegExp(`<(${UNREAD_TAGS.join("|")})\\b`, "gi");

/** Each script, style, noscript and template element becomes a space; one that is never closed keeps its text. */
function dropUnreadElements(html: string): string {
  const closing = new Map(UNREAD_TAGS.map((tag) => [tag, forwardSearch(html, new RegExp(`</${tag}\\s*>`, "i"))]));
  let out = "";
  let written = 0;
  for (const open of html.matchAll(UNREAD_TAG_OPEN)) {
    if (open.index < written) continue;
    const close = closing.get((open[1] ?? "").toLowerCase())?.(open.index + open[0].length);
    if (close === undefined) continue;
    out += `${html.slice(written, open.index)} `;
    written = close.end;
  }
  return out + html.slice(written);
}

/** The text up to its last `>`. Past it no tag can end, and looking for one from every `<` there takes the square of the length. */
export function upToLastTagEnd(html: string): string {
  return html.slice(0, html.lastIndexOf(">") + 1);
}

/** Comments leave nothing, so one inside a word does not split it; one that is never closed stays for `dropTags`. */
function dropComments(html: string): string {
  const closing = forwardSearch(html, /-->/);
  let out = "";
  let written = 0;
  for (let at = html.indexOf("<!--"); at !== -1; at = html.indexOf("<!--", written)) {
    // `<!-->` is a whole comment, so the closing may share its dashes with the opening.
    const close = closing(at + 2);
    if (close === undefined) break;
    out += html.slice(written, at);
    written = close.end;
  }
  return out + html.slice(written);
}

/** Each tag becomes a space, except formatting a word can carry in its middle (`tag-gaps.ts`). */
function dropTags(html: string): string {
  const tagged = upToLastTagEnd(html);
  const text = tagged.replace(/<[^>]*>/g, (tag) => (isWordTag(/^<\/?([a-z0-9]+)(?=[\s/>])/i.exec(tag)?.[1] ?? "") ? "" : " "));
  return text + html.slice(tagged.length);
}

/** Text of an HTML string without building a DOM — the path for pages too large to parse. */
export function htmlToPlainText(html: string): string {
  return decodeEntities(dropTags(dropComments(dropUnreadElements(html)).replace(LINE_BREAK, "\n")))
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v\r]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Deepest element nesting, counted without recursion so a deep page cannot overflow the stack. */
function maxDepth(root: DomNode): number {
  let deepest = 0;
  const stack: Array<{ node: DomNode; depth: number }> = [{ node: root, depth: 0 }];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    if (entry.depth > deepest) deepest = entry.depth;
    for (const child of Array.from(entry.node.childNodes)) {
      if (child.nodeType === 1) stack.push({ node: child, depth: entry.depth + 1 });
    }
  }
  return deepest;
}

type DomLibraries = Awaited<ReturnType<typeof domLibraries>>;
type ParsedDocument = ReturnType<DomLibraries["parseHTML"]>["document"];

/**
 * Readability resolves relative links against the document's base URL. linkedom documents have no
 * URL, and assigning `baseURI` throws in implementations where it is read-only, so the page URL is
 * given the way HTML gives it: a `<base>` element. A page that already has one keeps its own.
 */
function addBaseElement(document: ParsedDocument, url: string): void {
  if (document.querySelector("base[href]") || !document.head) return;
  const base = document.createElement("base");
  base.setAttribute("href", url);
  document.head.prepend(base);
}

/** The URL relative links resolve against: the page's own `<base>` when it has a valid one, else the page URL. */
function baseUrlOf(document: ParsedDocument, url: string): string {
  const href = document.querySelector("base[href]")?.getAttribute("href");
  return (href ? URL.parse(href, url)?.toString() : undefined) ?? url;
}

/**
 * linkedom puts a fragment without `<html>`/`<body>` at the document element and leaves `body`
 * empty, so the body is used only when it holds the page.
 */
function contentRoot(document: ParsedDocument): DomNode {
  const body = document.body;
  return body && body.childNodes.length > 0 ? body : document;
}

function finish(markdown: string, mode: ExtractMode): string {
  return mode === "text" ? markdownToText(markdown) : markdown;
}

function titleOf(document: { title?: string }): string | undefined {
  const title = document.title?.replace(/\s+/g, " ").trim();
  return title ? title : undefined;
}

export type ExtractHtmlParams = {
  html: string;
  url: string;
  extractMode: ExtractMode;
  readability: boolean;
};

export async function extractHtml(params: ExtractHtmlParams): Promise<HtmlExtraction> {
  if (params.html.length > MAX_DOM_HTML_CHARS) {
    return { text: htmlToPlainText(params.html), extractor: "plain", skipped: "too-large" };
  }

  const { Readability, parseHTML } = await domLibraries();
  const parse = (): ParsedDocument => {
    const parsed = parseHTML(params.html).document;
    addBaseElement(parsed, params.url);
    return parsed;
  };
  // Readability rewrites the document it reads, so a fallback after it needs a fresh parse.
  const convertWholePage = (skipped: HtmlSkipReason, from: ParsedDocument = parse(), readabilityError?: string): HtmlExtraction => {
    const title = titleOf(from);
    return {
      text: finish(domToMarkdown(contentRoot(from), baseUrlOf(from, params.url)), params.extractMode),
      ...(title ? { title } : {}),
      extractor: "dom",
      skipped,
      ...(readabilityError !== undefined ? { readabilityError } : {}),
    };
  };

  const document = parse();
  if (!params.readability) return convertWholePage("readability-disabled", document);
  if (maxDepth(document) > MAX_READABILITY_DEPTH) return convertWholePage("too-deep", document);

  let article: ReturnType<InstanceType<typeof Readability>["parse"]>;
  try {
    // Library boundary: Readability is typed against the DOM lib, linkedom implements the same API.
    article = new Readability(document as unknown as ConstructorParameters<typeof Readability>[0], { charThreshold: 0 }).parse();
  } catch (error) {
    return convertWholePage("readability-error", parse(), errorMessage(error));
  }
  if (!article?.content) return convertWholePage("readability-empty");

  const title = article.title?.trim() || titleOf(document);
  if (params.extractMode === "text") {
    const text = textOf(parseHTML(article.content).document).replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*/g, "\n\n").trim();
    if (!text) return convertWholePage("readability-empty");
    return { text, extractor: "readability", ...(title ? { title } : {}) };
  }
  const markdown = domToMarkdown(parseHTML(article.content).document, baseUrlOf(document, params.url));
  if (!markdown) return convertWholePage("readability-empty");
  return { text: markdown, extractor: "readability", ...(title ? { title } : {}) };
}

export type ClippedText = { text: string; truncated: boolean };

export function clipToMaxChars(source: string, limit: number): ClippedText {
  const truncated = source.length > limit;
  return { text: truncated ? source.slice(0, limit) : source, truncated };
}

export { markdownToText };
