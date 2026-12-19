/**
 * platform/fs/held-file.ts
 *
 * Whether a file kept with a held inbox item may still be sent (T-1914). The inbox keeps only the path a scheduled
 * run's `send_file` chose — no copy — so by the time the item is shown the file may be gone, grown, or the path may
 * lead somewhere else.
 *
 * **Why the real path must be the same one.** `send_file` kept the file's real path (symlinks resolved), checked to
 * be inside the project folder (or the newest picture of the browser step log). If resolving that path again gives
 * the same real path, nothing on the way was swapped, and that check still holds — for both sources, with no second
 * copy of the folder rule. If it gives another one, a folder on the way (or the file itself) was replaced by a link
 * since, and the path may now lead outside the project (`~/.ssh`): the file is not sent (`moved`). Checking only the
 * last name with `lstat` would miss a swapped parent folder.
 *
 * The one place this is decided, so every channel that shows the inbox sends by the same rule. A picture that grew
 * past the picture limit goes as a document, the same choice `send_file` makes.
 */
import fs from "node:fs";
import { MAX_FILE_BYTES, MAX_PICTURE_BYTES } from "../../contracts/channels/file-send.js";
import { errorCode } from "../../contracts/errors.js";
import type { HeldFile } from "../../contracts/projects/missed-inbox-file.js";

/** Why a kept file is not sent: no longer there (or not a regular file), its path now leads elsewhere, or too big. */
export type HeldFileRefusal = "gone" | "moved" | "too-large";

export type HeldFileCheck =
  | { readonly ok: true; readonly file: HeldFile }
  | { readonly ok: false; readonly reason: HeldFileRefusal };

/** Checks a kept file again just before it is sent. Never throws for a file system error: it reads as `gone`. */
export function checkHeldFile(file: HeldFile): HeldFileCheck {
  let real: string;
  let stat: fs.Stats;
  try {
    real = fs.realpathSync.native(file.path);
    stat = fs.statSync(real);
  } catch (error) {
    // Missing, unreadable folder on the way, link loop: whatever the file system said, the file cannot be reached.
    if (errorCode(error) !== undefined) return { ok: false, reason: "gone" };
    throw error;
  }
  if (real !== file.path) return { ok: false, reason: "moved" };
  if (!stat.isFile()) return { ok: false, reason: "gone" };
  if (stat.size > MAX_FILE_BYTES) return { ok: false, reason: "too-large" };
  if (file.kind === "photo" && stat.size > MAX_PICTURE_BYTES) return { ok: true, file: { ...file, kind: "document" } };
  return { ok: true, file };
}
