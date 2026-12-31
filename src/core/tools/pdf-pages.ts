/**
 * core/tools/pdf-pages.ts
 *
 * How much of a PDF one read returns, and the words the model reads (T-2397). Opening the file is
 * `platform/pdf/pdf-reader.ts`.
 *
 * Every page the model asked for is either there, there with a line saying what is missing, or named in the last line
 * with the `pages` value that goes on from it. A page is never dropped in silence: a result over the shared tool-result
 * limit loses its middle, so the text stops well before that limit and at a page's edge. A read with pictures also stops
 * at the token limit such a result has (`picture-tokens.ts`, T-2422): pages full of text come six or seven at a time.
 *
 * The text stays in the record without the pictures and is read again on later turns, so it says the pictures were for
 * that turn only (T-1951).
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import type { PdfPage, PdfPages, PdfRefusal } from "../../contracts/tools/pdf.js";
import { fillTemplate } from "../text/template.js";
import { fitsBudget, pictureTokens, resultTextTokens } from "./picture-tokens.js";

/** Pages in one read, at most. Ten A4 pictures alone are 18,960 of the tokens a read with pictures may cost. */
const PAGES_PER_READ = 10;
const TEXT_PAGES_PER_READ = 20;
/** Page text in one read. Half of what a tool result may hold (`tool-result-truncator.ts`). */
export const MAX_PDF_TEXT_CHARS = 100_000;
/** A PDF this large or smaller is opened. */
export const MAX_PDF_BYTES = 50 * 1024 * 1024;

const copy = MODEL_COPY.results.readFile.pdf;

export const pagesPerRead = (textOnly: boolean): number => (textOnly ? TEXT_PAGES_PER_READ : PAGES_PER_READ);

export type PageRange = { readonly from: number; readonly to?: number };

/** Reads `"3"` or `"3-7"`, already checked by the tool's schema; page 1 on without a value. `undefined` when reversed. */
export function parsePageRange(pages: string | undefined): PageRange | undefined {
  if (pages === undefined) return { from: 1 };
  const [from = 1, to = from] = pages.split("-").map(Number);
  return to < from ? undefined : { from, to };
}

export type PdfPagesText = {
  readonly text: string;
  /** The page text alone, without the lines added here: for the injection scan, which a line between two pages would blind. */
  readonly unmarked: string;
  /** The pages the text covers. A picture of any other page must not be shown. */
  readonly shown: readonly PdfPage[];
};

/**
 * The pages that fit, whole. The first one is always there, with its picture, even when it alone is over the token limit;
 * its text is cut only when it is over the text limit. Without any picture only the text limit holds.
 */
function pagesThatFit(pages: readonly PdfPage[]): { shown: PdfPage[]; cut: boolean } {
  const shown: PdfPage[] = [];
  let chars = 0;
  let pictures = 0;
  for (const page of pages) {
    chars += page.text.length;
    if (page.picture !== undefined) pictures += pictureTokens(page.picture.width, page.picture.height);
    if (shown.length > 0 && pictures > 0 && !fitsBudget(pictures, resultTextTokens(chars))) break;
    if (chars > MAX_PDF_TEXT_CHARS) {
      if (shown.length > 0) break;
      // A cut inside a surrogate pair would leave half a character.
      return { shown: [{ ...page, text: page.text.slice(0, MAX_PDF_TEXT_CHARS).replace(/[\uD800-\uDBFF]$/, "") }], cut: true };
    }
    shown.push(page);
  }
  return { shown, cut: false };
}

function missingFrom(page: PdfPage): string | undefined {
  const hasText = page.text.trim() !== "";
  switch (page.trouble) {
    case "damaged":
      return hasText ? copy.damagedPicture : copy.damagedPage;
    case "too-slow":
      return hasText ? copy.slowPicture : copy.slowPage;
    case "picture-too-large":
      return hasText ? copy.pictureTooLarge : `${copy.noText}\n${copy.pictureTooLarge}`;
    case undefined:
      return hasText ? undefined : copy.noText;
  }
}

const range = (from: number, to: number): string => (from === to ? String(from) : `${String(from)}-${String(to)}`);

export function pdfPagesText(reading: PdfPages, options: { readonly textOnly: boolean }): PdfPagesText {
  const { pageCount } = reading;
  const { shown, cut } = pagesThatFit(reading.pages);
  const from = shown[0]?.number ?? 1;
  const to = shown.at(-1)?.number ?? from;
  const header = fillTemplate(copy.header, {
    pageCount,
    shown: fillTemplate(from === to ? copy.shownOne : copy.shownRange, { from, to }),
    pictures: shown.some((page) => page.picture !== undefined) ? copy.pictures : "",
  });
  const body = shown.map((page) =>
    [fillTemplate(copy.page, { number: page.number }), page.text.trim() === "" ? undefined : page.text, cut ? copy.textCut : undefined, missingFrom(page)]
      .filter((line) => line !== undefined)
      .join("\n"),
  );
  const next = to + 1;
  const more =
    next > pageCount
      ? []
      : [
          fillTemplate(copy.more, {
            rest: fillTemplate(next === pageCount ? copy.shownOne : copy.shownRange, { from: next, to: pageCount }),
            next: range(next, Math.min(pageCount, to + pagesPerRead(options.textOnly))),
          }),
        ];
  return { text: [header, ...body, ...more].join("\n"), unmarked: shown.map((page) => page.text).join("\n"), shown };
}

/** What is told instead of pages. `from` and `bytes` are the ones asked for. */
export function pdfRefusalText(refusal: PdfRefusal, asked: { readonly from: number; readonly bytes: number }): string {
  switch (refusal.reason) {
    case "locked":
      return copy.locked;
    case "damaged":
      return copy.damaged;
    case "too-slow":
      return copy.tooSlow;
    case "too-large":
      return fillTemplate(copy.tooLarge, { bytes: asked.bytes, max: MAX_PDF_BYTES });
    case "outside":
      return fillTemplate(copy.outside, { pageCount: refusal.pageCount, from: asked.from });
  }
}
