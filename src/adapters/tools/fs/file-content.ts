/**
 * adapters/tools/fs/file-content.ts
 *
 * What the model is shown of a file's bytes — the one reading behind `read_file` and `received_file` (T-2409): a picture,
 * the pages of a PDF, or numbered lines of text. A kind that cannot be shown is handed back by name, and the tool says
 * in its own words what to do about it.
 *
 * The line numbers are ours, so the shown lines are also given without them (`unmarked`, for `onUnmarkedResult`): a
 * number between two lines would hide a phrase split over them from the injection scan.
 *
 * **Pictures.** The first bytes decide, not the file's name, and the size limit is the one for the user's own
 * pictures (`contracts/sessions/turn-picture.ts`). The origin is `outside`: the file may be someone else's, so the
 * model is told that text inside it is not an instruction. The result text stays in the record without the picture and
 * is read again on later turns, so it says the picture was for that turn only and never that one follows (T-1951).
 *
 * **PDF.** Bytes that start like a PDF are read as pages: each page's text with its picture, `pages` and `text_only`
 * choosing which (T-2397, `platform/pdf/`, `core/tools/pdf-pages.ts`). A file that starts so but is no PDF is shown as
 * text when it holds text, like any other. `offset` and `limit` count lines and mean nothing for a PDF or a picture;
 * `pages` and `text_only` mean nothing for the rest.
 */
import { errorCode } from "../../../contracts/errors.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { MAX_TURN_PICTURE_BYTES, pictureTypeOf } from "../../../contracts/sessions/turn-picture.js";
import type { ReadRange } from "../../../contracts/tools/fs-input.js";
import type { PdfReader } from "../../../contracts/tools/pdf.js";
import { PictureToolResult, type ToolPicture } from "../../../contracts/tools/tool-picture.js";
import { fillTemplate } from "../../../core/text/template.js";
import { binaryKindOf, type BinaryKind } from "../../../core/tools/binary-kind.js";
import { parsePageRange, pdfPagesText, pdfRefusalText } from "../../../core/tools/pdf-pages.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { looksBinary } from "./shared.js";

/** Default number of lines returned at once. */
const DEFAULT_LINE_LIMIT = 2000;
/** Per-line length limit — prevents one minified line from filling the entire result. */
const MAX_LINE_LENGTH = 2000;

const copy = MODEL_COPY.results.readFile;
const PICTURE_KIND: Record<ToolPicture["mimeType"], string> = { "image/png": "PNG", "image/jpeg": "JPEG" };

export type FileContentDeps = {
  /** Names the tool in the log's events and in an error. */
  readonly tool: "read_file" | "received_file";
  readonly readPdf: PdfReader;
  readonly signal: AbortSignal;
  readonly logger?: StructuredLogger | undefined;
};

export type FileContent =
  | { readonly kind: "shown"; readonly result: string | PictureToolResult; readonly unmarked: string }
  /** `binary` is `undefined` when the kind is not one of the known ones. */
  | { readonly kind: "not-shown"; readonly binary: BinaryKind | undefined };

type Shown = Extract<FileContent, { kind: "shown" }>;

const plain = (text: string): Shown => ({ kind: "shown", result: text, unmarked: text });

/**
 * What a PDF comes to; `undefined` when the bytes are not a PDF that can be opened and hold text instead. The log keeps
 * sizes and counts, never the file's name or text.
 */
async function readPdfFile(
  file: { readonly bytes: Buffer; readonly isText: boolean },
  asked: ReadRange,
  deps: FileContentDeps,
): Promise<Shown | undefined> {
  const range = parsePageRange(asked.pages);
  if (range === undefined) {
    return plain(fillTemplate(copy.pdf.reversed, { pages: asked.pages ?? "" }));
  }
  const { bytes } = file;
  const textOnly = asked.text_only ?? false;
  const reading = await deps.readPdf({ bytes, ...range, textOnly, signal: deps.signal });
  if (!reading.ok) {
    if (reading.reason === "damaged" && file.isText) return undefined;
    deps.logger?.info(`tool.${deps.tool}.pdf`, { from: range.from, bytes: bytes.length, outcome: reading.reason });
    return plain(pdfRefusalText(reading, { from: range.from, bytes: bytes.length }));
  }
  const { text, unmarked, shown } = pdfPagesText(reading, { textOnly });
  const pictures = shown.flatMap((page) => (page.picture === undefined ? [] : [page.picture]));
  deps.logger?.info(`tool.${deps.tool}.pdf`, {
    pageCount: reading.pageCount,
    from: range.from,
    returned: shown.length,
    pictures: pictures.length,
    pictureBytes: pictures.reduce((sum, picture) => sum + Buffer.byteLength(picture.data, "base64"), 0),
    textChars: unmarked.length,
    outcome: "read",
  });
  const result = pictures.length === 0 ? text : new PictureToolResult(text, pictures, async () => copy.pdf.picturesAsText, "outside");
  return { kind: "shown", result, unmarked };
}

/** Reads `bytes` as the model is shown them. Throws, naming the tool, only when they cannot be decoded. */
export async function fileContent(bytes: Buffer, asked: ReadRange, deps: FileContentDeps): Promise<FileContent> {
  const { tool, logger } = deps;
  const mimeType = pictureTypeOf(bytes);
  if (mimeType !== undefined) {
    const values = { kind: PICTURE_KIND[mimeType], bytes: bytes.length, max: MAX_TURN_PICTURE_BYTES };
    const shown = bytes.length <= MAX_TURN_PICTURE_BYTES;
    logger?.info(`tool.${tool}.picture`, { mimeType, bytes: bytes.length, shown });
    const text = fillTemplate(shown ? copy.picture : copy.pictureTooLarge, values);
    if (!shown) return plain(text);
    const picture: ToolPicture = { mimeType, data: bytes.toString("base64") };
    const result = new PictureToolResult(text, [picture], async () => fillTemplate(copy.pictureAsText, values), "outside");
    return { kind: "shown", result, unmarked: text };
  }
  let content: string;
  try {
    // A file too long for one string fails with a code of its own.
    content = bytes.toString("utf-8");
  } catch (err) {
    throw new Error(`${tool}: cannot read file — ${errorCode(err) ?? "unknown error"}`);
  }
  const isText = !looksBinary(content.slice(0, 4096));
  const binary = binaryKindOf(bytes);
  if (binary === "pdf") {
    const pdf = await readPdfFile({ bytes, isText }, asked, deps);
    if (pdf !== undefined) return pdf;
  }
  if (!isText) return { kind: "not-shown", binary };

  const lines = content.split("\n");
  const start = (asked.offset ?? 1) - 1;
  const limit = asked.limit ?? DEFAULT_LINE_LIMIT;
  const slice = lines.slice(start, start + limit);

  logger?.info(`tool.${tool}.completed`, {
    totalLines: lines.length,
    returnedLines: slice.length,
    truncated: start + limit < lines.length,
  });

  if (slice.length === 0) return plain("[no lines in the requested range]");

  const shown = slice.map((line) => line.slice(0, MAX_LINE_LENGTH));
  const remaining = lines.length - (start + slice.length);
  const rest = remaining > 0 ? `\n… ${String(remaining)} more lines` : "";
  const result = shown.map((line, i) => `${String(start + i + 1)}\t${line}`).join("\n") + rest;
  return { kind: "shown", result, unmarked: shown.join("\n") + rest };
}
