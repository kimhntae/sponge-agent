/**
 * adapters/channels/cli/outgoing.ts
 *
 * A message on its way from the input box to `chat.send` (T-2395). Words alone stay a plain string; a message that
 * brings pictures is one value, so that no road it takes — the queue while a run is going, the hold during compaction,
 * the re-send after a model mismatch — can part the pictures from their words.
 */
import type { ToolPicture } from "../../../contracts/tools/tool-picture.js";

export type PictureMessage = {
  /** The words as typed, without the picture mark: the Gateway puts its own on. May be empty. */
  readonly text: string;
  /** At least one. */
  readonly pictures: readonly ToolPicture[];
  /** The line the screen shows for it, mark included. Made once, when the message is composed. */
  readonly shown: string;
};

export type Outgoing = string | PictureMessage;

/** The line the screen shows for a message. */
export function shownLine(message: Outgoing): string {
  return typeof message === "string" ? message : message.shown;
}
