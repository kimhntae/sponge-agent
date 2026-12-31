/**
 * contracts/tools/pdf.ts
 *
 * What reading a PDF gives (T-2397): each page's text together with a picture of the page. The two always travel
 * together, because each misses something the other has — text alone loses charts, stamps and scans, and a picture alone
 * silently loses the letters of a font that is not embedded in the file (common in Korean PDFs).
 *
 * Whoever needs a PDF read takes a `PdfReader` and turns the result into words with `core/tools/pdf-pages.ts`.
 */
import type { ToolPicture } from "./tool-picture.js";

/** The picture of a page with its size in pixels, which decides how many pages one read returns. */
export type PdfPicture = ToolPicture & { readonly width: number; readonly height: number };

/**
 * One page. `trouble` says what is missing from it: `damaged` — it could not be read, or only not drawn
 * when it has text; `too-slow` — the reader gave up
 * on the page, keeping its text when that had already come; `picture-too-large` — only the picture was left out.
 */
export type PdfPage = {
  readonly number: number;
  /** Empty when the page has no text, such as a scan. */
  readonly text: string;
  readonly picture?: PdfPicture;
  readonly trouble?: "damaged" | "too-slow" | "picture-too-large";
};

/** Pages in order, starting at the asked page. They may stop before the asked end; the next read goes on from there. */
export type PdfPages = { readonly ok: true; readonly pageCount: number; readonly pages: readonly PdfPage[] };

/** Why the file gave no page. `locked`: it needs a password, or its encryption is not supported. */
export type PdfRefusal =
  | { readonly ok: false; readonly reason: "locked" | "damaged" | "too-slow" | "too-large" }
  | { readonly ok: false; readonly reason: "outside"; readonly pageCount: number };

export type PdfReading = PdfPages | PdfRefusal;

export type PdfRequest = {
  readonly bytes: Uint8Array;
  /** 1-based. */
  readonly from: number;
  /** The last page wanted; one read returns no more than its own limit. */
  readonly to?: number | undefined;
  readonly textOnly: boolean;
  readonly signal: AbortSignal;
};

/** Rejects when `signal` aborts, with its reason, and when the reader itself fails — never because of the file. */
export type PdfReader = (request: PdfRequest) => Promise<PdfReading>;
