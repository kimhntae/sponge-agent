/**
 * core/sessions/turn-picture-id.ts
 *
 * The id of a picture the user attached to a turn (T-2229): `<YYYY-MM-DD>/<HH-MM-SS-mmm>-<8 hex>.<jpg|png>`, UTC. It is
 * also the file's path below the project's `turnPicturesDir`. One folder per UTC day, the shape of the browser's step
 * log, so `planDateFolderRemovals` (`core/system-jobs/retention.ts`) can age the days out.
 *
 * Pure. An id comes back from the transcript, and later from the model, so it is outside input: `parseTurnPictureId`
 * takes only this exact shape, which leaves no way to name a path outside the folder.
 */
import type { ToolPicture } from "../../contracts/tools/tool-picture.js";

const EXTENSION = { "image/jpeg": "jpg", "image/png": "png" } as const satisfies Record<ToolPicture["mimeType"], string>;

const ID = /^(\d{4}-\d{2}-\d{2})\/(\d{2}-\d{2}-\d{2}-\d{3}-[0-9a-f]{8}\.(jpg|png))$/;

export type TurnPictureId = { readonly day: string; readonly file: string; readonly mimeType: ToolPicture["mimeType"] };

/** The id of a picture saved at `at`; `random` is eight hex digits that tell apart pictures of the same millisecond. */
export function turnPictureId(at: Date, random: string, mimeType: ToolPicture["mimeType"]): string {
  const iso = at.toISOString();
  return `${iso.slice(0, 10)}/${iso.slice(11, 23).replace(/[:.]/g, "-")}-${random}.${EXTENSION[mimeType]}`;
}

/** The parts of a well-formed id, or `undefined` for anything else. */
export function parseTurnPictureId(id: string): TurnPictureId | undefined {
  const match = ID.exec(id);
  const [, day, file, extension] = match ?? [];
  if (day === undefined || file === undefined) return undefined;
  return { day, file, mimeType: extension === "png" ? "image/png" : "image/jpeg" };
}

/** When the picture was saved, as the id gives it, or `undefined` when the id is malformed or names no real time. */
export function turnPictureSavedAtMs(id: string): number | undefined {
  const parsed = parseTurnPictureId(id);
  if (parsed === undefined) return undefined;
  const [hour, minute, second, ms] = parsed.file.split("-");
  const at = Date.parse(`${parsed.day}T${hour}:${minute}:${second}.${ms}Z`);
  return Number.isNaN(at) ? undefined : at;
}
