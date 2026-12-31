/**
 * platform/received-files/received-file-store.ts
 *
 * The files the user sent, below each project's `receivedFilesDir` (T-2398), under the name they came with. Folders are
 * 0700 and files 0600, as for the user's pictures (`platform/pictures/turn-picture-store.ts`).
 *
 * A name that is taken is never written over: the file is created only if nothing is there (`wx`, which does not follow a
 * link either, `platform/fs/write-new-file.ts`), and the next number is tried. Checking first and writing after would
 * lose one of two files that come together.
 *
 * Reading takes a reference that may have come from anywhere, so it opens only what `save` could have made: a day folder
 * and a name that cleaning leaves unchanged, neither of them a link. An id (`received-file-id.ts`) is looked up among
 * the names of its day folder, so it can only ever find such a file.
 */
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { hasErrorCode } from "../../contracts/errors.js";
import type { ReceivedFileStore } from "../../contracts/sessions/received-file.js";
import type { StoreSessionKey } from "../../contracts/routing/store-session-key.js";
import type { DataLayout } from "../../core/config/data-layout.js";
import { projectIdOfSessionKey } from "../../core/routing/session-key.js";
import { numberedFileName, receivedFileName } from "../../core/sessions/received-file-name.js";
import { isNotFound } from "../fs/errors.js";
import { writeNewFile } from "../fs/write-new-file.js";
import { dayOfReceivedFileId, receivedFileId } from "./received-file-id.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class FileReceivedFileStore implements ReceivedFileStore {
  private readonly now: () => Date;

  constructor(private readonly options: { readonly layout: Pick<DataLayout, "projectState">; readonly now?: () => Date }) {
    this.now = options.now ?? (() => new Date());
  }

  readonly save: ReceivedFileStore["save"] = async (sessionKey, file) => {
    const day = this.now().toISOString().slice(0, 10);
    const dir = path.join(this.dirOf(sessionKey), day);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    // Cleaned again: this is what keeps the file inside `dir`, whoever calls.
    const wanted = receivedFileName(file.name, "");
    for (let n = 1; ; n += 1) {
      const name = n === 1 ? wanted : numberedFileName(wanted, n);
      if (await writeNewFile(path.join(dir, name), file.bytes)) return { day, name };
    }
  };

  readonly read: ReceivedFileStore["read"] = async (sessionKey, { day, name }) => {
    if (!DAY.test(day) || name === "" || receivedFileName(name, "") !== name) return undefined;
    const dir = path.join(this.dirOf(sessionKey), day);
    try {
      if (!(await fs.lstat(dir)).isDirectory()) return undefined;
      const handle = await fs.open(path.join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        return (await handle.stat()).isFile() ? await handle.readFile() : undefined;
      } finally {
        await handle.close();
      }
    } catch (error) {
      // ELOOP: the name is a link.
      if (isNotFound(error) || hasErrorCode(error, "ELOOP")) return undefined;
      throw error;
    }
  };

  readonly find: ReceivedFileStore["find"] = async (sessionKey, id) => {
    const day = dayOfReceivedFileId(id);
    if (day === undefined) return undefined;
    const dir = path.join(this.dirOf(sessionKey), day);
    try {
      if (!(await fs.lstat(dir)).isDirectory()) return undefined;
      const name = (await fs.readdir(dir)).find((one) => receivedFileId({ day, name: one }) === id);
      if (name === undefined || receivedFileName(name, "") !== name) return undefined;
      const stat = await fs.lstat(path.join(dir, name));
      return stat.isFile() ? { day, name, size: stat.size } : undefined;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  };

  private dirOf(sessionKey: StoreSessionKey): string {
    return this.options.layout.projectState(projectIdOfSessionKey(sessionKey)).receivedFilesDir;
  }
}
