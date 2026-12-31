/**
 * contracts/sessions/received-file.ts
 *
 * A file the user sent with a message (T-2398), whatever channel it came in on. The channel saves the bytes in a
 * `ReceivedFileStore` and tells the run what came. Of the content only a PDF reaches the model, in that turn and where the
 * provider reads one (T-2410, `turn-pdf.ts`). Only that turn is told: the
 * transcript's user line keeps a mark and an id without the name, because the name is someone else's words as often as not and an
 * address in a user line counts as one the user gave (`core/security/web-address-origins.ts`).
 * The id is how a later turn opens the file again (`received_file`, T-2409): the ids in a conversation's user lines are the
 * only evidence of which files are its own.
 */
import { Type, type Static } from "@sinclair/typebox";
import type { StoreSessionKey } from "../routing/store-session-key.js";

/**
 * Where a received file is kept: its UTC day folder and the name in it. The store checks the shape before it touches a
 * file, so a reference from anywhere opens nothing outside the received files.
 */
export type ReceivedFileRef = { readonly day: string; readonly name: string };

/** A received file as the transcript keeps it. An object, so a later build can add optional fields. */
export const ReceivedFileMarkSchema = Type.Object({ id: Type.String() });
export type ReceivedFileMark = Static<typeof ReceivedFileMarkSchema>;

/** What the model is told about a file that came with this turn. */
export type ReceivedFile = {
  /** What the conversation's record keeps of it (`platform/received-files/received-file-id.ts`). */
  readonly id: string;
  /** The name it was saved under. */
  readonly name: string;
  /** A MIME type; the sender's word for it unless the bytes were recognized. */
  readonly type: string;
  readonly size: number;
  /** The file is a picture that also goes to the model as one of the turn's pictures. */
  readonly shownAsPicture: boolean;
  /** Set when the bytes are a PDF: where the run reads it back from, to send it as it is. */
  readonly pdf?: ReceivedFileRef;
};

/** Received files of the project a session belongs to. */
export interface ReceivedFileStore {
  /** Gives back where it is kept, under the name used: a number is added when the day already has a file of that name. Rejects when it could not be written. */
  save(sessionKey: StoreSessionKey, file: { readonly name: string; readonly bytes: Uint8Array }): Promise<ReceivedFileRef>;
  /** `undefined` when there is no such file: removed, another project's, or a malformed reference. */
  read(sessionKey: StoreSessionKey, ref: ReceivedFileRef): Promise<Uint8Array | undefined>;
  /** The file an id stands for. `undefined` as for `read`; rejects when it could not be looked up. */
  find(sessionKey: StoreSessionKey, id: string): Promise<(ReceivedFileRef & { readonly size: number }) | undefined>;
}
