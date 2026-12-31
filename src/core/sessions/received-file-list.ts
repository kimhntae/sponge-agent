/**
 * core/sessions/received-file-list.ts
 *
 * Which received files a conversation holds, read from its record (T-2409). The user lines' `files` are the only
 * evidence, by the rules of the pictures' list (`turn-picture-list.ts`). Pure.
 */
import type { TranscriptEntryShape } from "../../contracts/runtime.js";
import type { ReceivedFileMark } from "../../contracts/sessions/received-file.js";
import { lineTimeMs, userMessagesWith } from "./turn-picture-list.js";

/** One user message that brought files. */
export type FileMessage = {
  readonly files: readonly ReceivedFileMark[];
  readonly atMs: number | undefined;
  /** The start of the user's words; `undefined` when there were none or the run was refused. */
  readonly said: string | undefined;
};

/** The conversation's messages with files, newest first. */
export function fileMessages(entries: readonly TranscriptEntryShape[]): FileMessage[] {
  return userMessagesWith(entries, (entry) => entry.files).map(({ entry, refs, said }) => ({ files: refs, atMs: lineTimeMs(entry.at), said }));
}
