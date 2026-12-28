/**
 * core/sessions/turn-input.ts
 *
 * The user content of one attempt's turn: the user's own words followed by the notes the runtime adds for
 * this attempt only (the catch-up note for a seat that cannot redraw other channels' turns, the failover
 * carryover listing tools an earlier attempt already ran, the note that the user's pictures were left out). This is the only place that joins them, so their
 * order and separator live here.
 *
 * The notes never reach the transcript — its user line stays the user's own words — and the history an attempt
 * sends ends before this turn (`app/agent/transcript-history.ts`), so the composed turn is sent exactly once
 * (T-1224). Before, every executor appended the turn unless the history already ended with it, and the user's
 * words went out twice whenever that text comparison missed.
 */

import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";

export type TurnParts = {
  /** What the user said, as the transcript holds it. */
  readonly said: string;
  readonly catchUp?: string;
  readonly carryover?: string;
  /** `unseenPicturesNote`, when the model does not get some of the user's pictures. */
  readonly unseenPictures?: string;
};

const NOTE_SEPARATOR = "\n\n";

/** The turn's content: `said`, then each non-empty note in order, blank-line separated. */
export function composeTurn(parts: TurnParts): string {
  return [parts.said, parts.catchUp, parts.carryover, parts.unseenPictures]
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
