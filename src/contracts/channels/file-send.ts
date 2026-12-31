/**
 * contracts/channels/file-send.ts
 *
 * Sending a file into a conversation (T-1863): the shape of an outgoing file, the size limits every sending channel
 * honours, and the three ports the `send_file` tool and the scheduled-result delivery reach channels through.
 *
 * Why the tool decides the shape and the limits, not the channel: a scheduled run's files leave only after its
 * result is delivered, when the model can no longer react — a file over the limit must be refused at the call. The
 * limits are Telegram's Bot API upload limits (pictures 10 MB, anything else 50 MB), the one channel that sends files.
 *
 * Why this is not part of `ChannelMessageOps`: those act on messages the run already sent, named by its run id. A
 * file is a new message, and a scheduled run's file goes to whichever conversation its result landed in, named by a
 * session key — a second way of naming the target the message ops do not have.
 *
 * Every send settles as a `MessageOpResult` value and never rejects: a failed send is something the model or the
 * delivery reads, not something that may break a run.
 */
import type { MessageOpResult } from "./message-ops.js";

/** Pictures up to this size go as a picture (Telegram `sendPhoto`); a larger picture goes as a document. */
export const MAX_PICTURE_BYTES = 10 * 1024 * 1024;

/** Nothing larger is sent (Telegram Bot API upload limit for `sendDocument`). */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** File name endings sent as a picture when small enough. Anything else (GIF and SVG included) goes as a document. */
export const PICTURE_EXTENSIONS: readonly string[] = [".jpg", ".jpeg", ".png", ".webp"];

export type OutgoingFileKind = "photo" | "document";

/** A file checked by the tool, ready to send: an absolute path the channel reads, and how it is shown. */
export type OutgoingFile = {
  /**
   * Real path (symlinks resolved) of a regular file the tool already checked. Real so that a held result's file can
   * be checked again later by comparing real paths (`platform/fs/held-file.ts`, T-1914), and so that a channel can read
   * it without passing a link. A channel reads it only through `platform/fs/outgoing-file.ts`, never by name (T-2437).
   */
  readonly path: string;
  /** The name the receiver sees. */
  readonly name: string;
  readonly kind: OutgoingFileKind;
  /** Text shown with the file; absent: none. */
  readonly caption?: string;
};

/** Sends a file into the conversation a live run answers in (its chat and topic), named by the run id. */
export interface RunFileSender {
  sendFileForRun(runId: string, file: OutgoingFile): Promise<MessageOpResult>;
}

/** Sends a file into the conversation a session key names — where a scheduled result landed. */
export interface ConversationFileSender {
  sendFileTo(sessionKey: string, file: OutgoingFile): Promise<MessageOpResult>;
}

/** Keeps a scheduled run's files until its result is delivered; they go to the conversation the result landed in. */
export interface ScheduledResultFiles {
  attach(runId: string, file: OutgoingFile): void;
}
