/**
 * core/sessions/turn-input.ts
 *
 * The user content of one attempt's turn: the user's own words followed by the notes the runtime adds for
 * this attempt only (the file that came with the message, the catch-up note for a seat that cannot redraw other channels' turns, the failover
 * carryover listing tools an earlier attempt already ran, the note that the user's pictures or PDF were left out). This is the only place that joins them, so their
 * order and separator live here.
 *
 * The notes never reach the transcript — its user line stays the user's own words — and the history an attempt
 * sends ends before this turn (`app/agent/transcript-history.ts`), so the composed turn is sent exactly once
 * (T-1224). Before, every executor appended the turn unless the history already ended with it, and the user's
 * words went out twice whenever that text comparison missed.
 */

import type { PdfUnseenReason } from "../../contracts/execution.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";
import { bareToolName, renderToolNames, type ToolNaming } from "../tools/tool-name-placeholder.js";

export type TurnParts = {
  /** What the user said, as the transcript holds it. */
  readonly said: string;
  /** `receivedFileNote`, when a file came with the message. */
  readonly receivedFile?: string;
  readonly catchUp?: string;
  readonly carryover?: string;
  /** `unseenPicturesNote`, when the model does not get some of the user's pictures. */
  readonly unseenPictures?: string;
  /** `unseenPdfNote` or `pdfLeftToToolNote`, when the model does not get the user's PDF. */
  readonly unseenPdf?: string;
};

const NOTE_SEPARATOR = "\n\n";

/** The turn's content: `said`, then each non-empty note in order, blank-line separated. */
export function composeTurn(parts: TurnParts): string {
  return [parts.said, parts.receivedFile, parts.catchUp, parts.carryover, parts.unseenPictures, parts.unseenPdf]
    .filter((part): part is string => part !== undefined && part !== "")
    .join(NOTE_SEPARATOR);
}

/**
 * Tells the model that `count` pictures the user attached did not reach it (T-2229). Without it the model sees only the
 * mark in the user's words and makes up what the pictures show.
 */
export function unseenPicturesNote(count: number): string {
  return fillTemplate(MODEL_COPY.results.turnPictures.unseen, { count });
}

/**
 * Tells the model that the PDF the user sent did not reach it and why (T-2410). It has to follow every turn that loses its
 * PDF: the note about the file (`receivedFileNote`) says the pages are there unless a later note takes that back.
 */
export function unseenPdfNote(why: PdfUnseenReason | "unreadable"): string {
  const copy = MODEL_COPY.results.turnPdf;
  if (why === "unreadable") return copy.unreadable;
  return why === "model-takes-none" ? copy.modelTakesNone : copy.refused;
}

/**
 * The same for a model that is sent no PDF but has the tool that opens the kept file (T-2415): how to open it. The tool is
 * named the way the attempt's model calls it.
 */
export function pdfLeftToToolNote(fileId: string, naming: ToolNaming = bareToolName): string {
  return fillTemplate(renderToolNames(MODEL_COPY.results.turnPdf.leftToTool, naming), { id: fileId });
}
