/**
 * core/sessions/past-picture.ts — what a past tool result says where its picture was (T-1951).
 *
 * A picture goes to the model only in the turn that took it; the record keeps the result's text. Sent again on a later
 * turn, that text promised a picture that did not follow, or, for a screenshot saved as a file, never spoke of one.
 * cc-haiku then told the user that what it had said from the picture was read from text (measured 2026-12-24: 9 of 10
 * conversations with a saved screenshot, none of 20 with the note).
 *
 * - **Only the sent text changes.** The stored line stays as the tool wrote it, and `tool_output` reads it whole.
 * - **A line is recognized by the tool's own sentence**, read from the catalog as a pattern over a whole line, so
 *   rewording the tool's sentence cannot leave this behind, and the same words inside an error do not count.
 * - **The note does not say the model saw the picture.** A model that takes no pictures got text in its place, and the
 *   record does not tell the two apart. That the tool returned a picture is true of both.
 *
 * `picture_view` is left alone: it shows pictures the user sent, which have their own mark in the history.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import type { BrowserToolName } from "../../contracts/tools/browser.js";
import { fillTemplate } from "../text/template.js";

const PICTURE_TOOL: BrowserToolName = "browser_screenshot";
const SAID = MODEL_COPY.results.browser;
const PAST = MODEL_COPY.messages.pastPicture;

/** The sentences that say pictures follow. Each has its past wording under the same key, with the same values. */
const FOLLOWING = (["screenshotShown", "screens", "imageSheets", "imagesPicked"] as const).map((key) => ({
  line: wholeLine(SAID[key]),
  past: PAST[key],
}));

/** The sentence of a screenshot saved as a file, around the path. */
const [SAVED_HEAD = "", SAVED_TAIL = ""] = SAID.screenshot.split("{{path}}");
/** How the text goes on when the file was saved but no picture could be made. */
const [NO_PICTURE_HEAD = ""] = SAID.screenshotNoPicture.split("{{detail}}");

/** A pattern for a line that is exactly this sentence. Its values are counts, pixels and image numbers (`3, 13.2`). */
function wholeLine(template: string): RegExp {
  const source = template
    .split(/\{\{(\w+)\}\}/)
    .map((part, i) => (i % 2 === 1 ? `(?<${part}>[\\d., ]+)` : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`, "m");
}

function savedWithPicture(line: string): boolean {
  return line.startsWith(SAVED_HEAD) && line.endsWith(SAVED_TAIL) && !line.includes(NO_PICTURE_HEAD);
}

/**
 * `shown` as a later turn may read it. `recorded` is the stored result, which decides whether a picture came with it;
 * `shown` is what is sent of it, perhaps cut or replaced by a trace, so the sentence may no longer be there. The note
 * goes last, where neither can drop it.
 */
export function pastPictureText(toolName: string, recorded: string, shown: string): string {
  if (toolName !== PICTURE_TOOL) return shown;
  const following = FOLLOWING.find(({ line }) => line.test(recorded));
  if (following === undefined) {
    return recorded.split("\n").some(savedWithPicture) ? `${shown} ${PAST.note}` : shown;
  }
  const match = following.line.exec(shown);
  if (match === null) return `${shown} ${PAST.note}`;
  const past = fillTemplate(following.past, match.groups ?? {});
  return `${shown.slice(0, match.index)}${past}${shown.slice(match.index + match[0].length)} ${PAST.note}`;
}
