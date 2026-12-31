/**
 * adapters/providers/_common/turn-pdf.ts
 *
 * What a turn looks like when its model does not get the user's PDF (T-2410): the PDF is gone and the turn ends with a
 * note that says so and why. Three places decide that and all take the shape from here: the router (the provider is sent
 * none, or the file is over its limit), the tool loop (the API refused it, `run-loop.ts`), and the claudecode executor
 * (the CLI did). Where the provider is sent none but the attempt has the tool that opens a received file, the note says how
 * to open it instead (T-2415): what is in the file then comes as a tool result, checked and paged like any other. Unlike
 * pictures (`turn-pictures.ts`) no refusal is remembered: it is about the one file.
 */
import { isContextOverflowError } from "../../../core/compaction/overflow.js";
import type { AttemptInput, PdfUnseenReason, PdfUnsentReason } from "../../../contracts/execution.js";
import { composeTurn, pdfLeftToToolNote, unseenPdfNote } from "../../../core/sessions/turn-input.js";
import type { ToolNaming } from "../../../core/tools/tool-name-placeholder.js";
import { hasStatus } from "./picture-refusal.js";

/** The turn's text for a model that does not get its PDF. The text itself when there is none. */
export function turnWithoutPdf(input: Pick<AttemptInput, "turn" | "pdf">, reason: PdfUnseenReason): string {
  return input.pdf === undefined ? input.turn : composeTurn({ said: input.turn, unseenPdf: unseenPdfNote(reason) });
}

/**
 * The attempt without the user's PDF: the model is told in the turn, the runtime through `onPdfUnseen`. An attempt that
 * carries none passes unchanged.
 */
export function withoutTurnPdf(input: AttemptInput, reason: PdfUnseenReason): AttemptInput {
  return input.pdf === undefined ? input : leftOut(input, reason, unseenPdfNote(reason));
}

/** The same, for a model that can open the kept file under `fileId` with `received_file`. */
export function withPdfLeftToTool(input: AttemptInput, fileId: string, naming: ToolNaming): AttemptInput {
  return input.pdf === undefined ? input : leftOut(input, "left-to-tool", pdfLeftToToolNote(fileId, naming));
}

function leftOut(input: AttemptInput, reason: PdfUnsentReason, unseenPdf: string): AttemptInput {
  const { pdf: _pdf, pdfFileId: _id, ...rest } = input;
  input.onPdfUnseen?.(reason);
  return { ...rest, turn: composeTurn({ said: input.turn, unseenPdf }) };
}

/** Whether a thrown error may be a refusal of the request for the PDF in it: a bad request, or a body that is too large. */
export function isPdfRefusal(error: unknown): boolean {
  return hasStatus(error, 400) || hasStatus(error, 413);
}

/**
 * The same, or a context overflow. The PDF is taken out for that one too: compaction shortens the earlier conversation
 * only, so a PDF that alone is longer than the context would fail the run after it as well.
 */
export function mayBePdfRefusal(error: unknown): boolean {
  return isPdfRefusal(error) || isContextOverflowError(error);
}

/** What a debug record says in place of the PDF. The content is the user's and must not be written there. */
export function pdfStandIn(base64: string): string {
  return `[application/pdf file, ${String(Buffer.byteLength(base64, "base64"))} bytes]`;
}
