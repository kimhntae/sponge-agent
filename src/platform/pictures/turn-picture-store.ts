/**
 * platform/pictures/turn-picture-store.ts
 *
 * Files of the pictures the user attached to a turn (T-2229), below each project's `turnPicturesDir`. The folder and
 * file names are the id (`core/sessions/turn-picture-id.ts`). Folders are 0700 and files 0600: a user's photo is
 * private, and the state folder's own mode is not relied on.
 *
 * Written straight to the final name, not through a temporary file: nobody knows the id before `save` returns, so a
 * half-written file is never read.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { TurnPictureStore } from "../../contracts/sessions/turn-picture.js";
import type { DataLayout } from "../../core/config/data-layout.js";
import { projectIdOfSessionKey } from "../../core/routing/session-key.js";
import { parseTurnPictureId, turnPictureId } from "../../core/sessions/turn-picture-id.js";
import { isNotFound } from "../fs/errors.js";

export class FileTurnPictureStore implements TurnPictureStore {
  private readonly now: () => Date;

  constructor(private readonly options: { readonly layout: Pick<DataLayout, "projectState">; readonly now?: () => Date }) {
    this.now = options.now ?? (() => new Date());
  }

  readonly save: TurnPictureStore["save"] = async (sessionKey, picture) => {
    const id = turnPictureId(this.now(), randomBytes(4).toString("hex"), picture.mimeType);
    const file = path.join(this.dirOf(sessionKey), id);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, Buffer.from(picture.data, "base64"), { flag: "wx", mode: 0o600 });
    return { id };
  };

  readonly read: TurnPictureStore["read"] = async (sessionKey, ref) => {
    const parsed = parseTurnPictureId(ref.id);
    if (parsed === undefined) return undefined;
    try {
      const bytes = await fs.readFile(path.join(this.dirOf(sessionKey), parsed.day, parsed.file));
      return { mimeType: parsed.mimeType, data: bytes.toString("base64") };
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  };

  private dirOf(sessionKey: string): string {
    return this.options.layout.projectState(projectIdOfSessionKey(sessionKey)).turnPicturesDir;
  }
}
