/**
 * core/sessions/turn-picture-mark.ts
 *
 * How the user's line says that pictures or a file came with it. The transcript keeps references only and later turns send the
 * line as text, so this mark is all a later turn, a preview or another window sees of them. Whoever saves the pictures
 * puts it on — Telegram for its messages, the Gateway for `chat.send` — and both through here, so the line reads the
 * same wherever the message came from (T-2394).
 */
import type { Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillPlural } from "../text/plural.js";

/** `message` with the mark for the one file it brought (T-2398). The name is left out on purpose (`contracts/sessions/received-file.ts`). */
export function withFileMark(locale: Locale, message: string): string {
  return marked(CATALOGS[locale].runtime.fileMark, message);
}

/** `message` with the mark for `count` pictures before it; the mark alone when nothing was written. */
export function withPictureMark(locale: Locale, count: number, message: string): string {
  return marked(fillPlural(locale, CATALOGS[locale].runtime.pictureMark, count, { count }), message);
}

function marked(mark: string, message: string): string {
  return message.trim() === "" ? mark : `${mark} ${message}`;
}
