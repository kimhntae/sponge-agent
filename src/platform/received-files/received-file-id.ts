/**
 * platform/received-files/received-file-id.ts
 *
 * The id a conversation's record keeps for a received file (T-2409): its day and a hash of its name. The record must not
 * hold the name itself (`contracts/sessions/received-file.ts`), and a name is unique in its day folder, so the id finds
 * the file with no index that could fall out of step with the folder.
 */
import { createHash } from "node:crypto";
import type { ReceivedFileRef } from "../../contracts/sessions/received-file.js";

const ID = /^(\d{4}-\d{2}-\d{2})-[0-9a-f]{16}$/;

export function receivedFileId({ day, name }: ReceivedFileRef): string {
  return `${day}-${createHash("sha256").update(name, "utf8").digest("hex").slice(0, 16)}`;
}

/** The day folder an id points into; `undefined` for anything `receivedFileId` could not have made. */
export function dayOfReceivedFileId(id: string): string | undefined {
  return ID.exec(id)?.[1];
}
