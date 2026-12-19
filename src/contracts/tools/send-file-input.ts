/**
 * contracts/tools/send-file-input.ts
 *
 * Input contract of `send_file` (T-1863): a file of the project folder (`path`) or the latest picture of the project
 * browser (`last_screenshot`), exactly one of them, with an optional caption.
 *
 * Why two optional fields and not a top-level union of two shapes: a provider's tool schema must be an object at the
 * top, and the repository has no top-level union. The rule across the two fields is the parser's, so the execution
 * funnel refuses a call with both or neither before the body runs.
 *
 * Why the screenshot is named without a path: the browser step log lives in the sealed state folder and its paths are
 * never shown to the model (T-1868), so the model cannot name one.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor, type Parser } from "../parse.js";
import { MODEL_COPY } from "../model-copy/catalog.js";

const F = MODEL_COPY.fields.send_file;

/** Telegram's caption limit; the only channel that shows a caption. */
export const SEND_FILE_CAPTION_MAX = 1024;

export const SendFileInputSchema = Type.Object(
  {
    path: Type.Optional(Type.String({ minLength: 1, description: F.path })),
    last_screenshot: Type.Optional(Type.Boolean({ description: F.last_screenshot })),
    caption: Type.Optional(Type.String({ minLength: 1, maxLength: SEND_FILE_CAPTION_MAX, description: F.caption })),
  },
  { additionalProperties: false },
);

export type SendFileRawInput = Static<typeof SendFileInputSchema>;

/** What the file comes from, once the one-of rule holds. */
export type SendFileSource = { readonly kind: "path"; readonly path: string } | { readonly kind: "last-screenshot" };

export type SendFileInput = { readonly source: SendFileSource; readonly caption?: string };

const checkShape = parserFor(SendFileInputSchema);

/** The schema check, then exactly one of `path` and `last_screenshot: true`. */
export const parseSendFileInput: Parser<SendFileInput> = (input) => {
  const shaped = checkShape(input);
  if (!shaped.ok) return shaped;
  const { path, last_screenshot: lastScreenshot, caption } = shaped.value;
  const wantsScreenshot = lastScreenshot === true;
  if ((path !== undefined) === wantsScreenshot) {
    return { ok: false, issues: [{ path: "", message: MODEL_COPY.results.sendFile.exactlyOne }] };
  }
  const source: SendFileSource = path !== undefined ? { kind: "path", path } : { kind: "last-screenshot" };
  return { ok: true, value: caption !== undefined ? { source, caption } : { source } };
};
