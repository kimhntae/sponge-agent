/**
 * adapters/channels/telegram/file-receive.ts
 *
 * Takes one file of the owner's (T-2398): fetches it, keeps it with the project's received files, and says what came. A
 * PNG or JPEG small enough for a turn's picture is kept as one too, so the model sees it the way it sees a photo; both
 * the format and the limit are the photos' own (`contracts/sessions/turn-picture.ts`). A PDF is told by its first bytes,
 * not its name, and only its place is passed on: the run reads it back from the received files (T-2410).
 *
 * Failures are logged as codes: the address holds the bot token (`telegram-file-fetch.ts`), and the name is the user's.
 */
import type { Document } from "grammy/types";
import { errorCode, errorMessage } from "../../../contracts/errors.js";
import type { ReceivedFile, ReceivedFileRef, ReceivedFileStore } from "../../../contracts/sessions/received-file.js";
import { PDF_MIME_TYPE } from "../../../contracts/sessions/turn-pdf.js";
import { MAX_TURN_PICTURE_BYTES, pictureTypeOf, type TurnPictureRef, type TurnPictureStore } from "../../../contracts/sessions/turn-picture.js";
import type { StoreSessionKey } from "../../../core/routing/session-key.js";
import { receivedFileName } from "../../../core/sessions/received-file-name.js";
import { binaryKindOf } from "../../../core/tools/binary-kind.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { receivedFileId } from "../../../platform/received-files/received-file-id.js";
import type { AbortAfter } from "./polling-supervisor.js";
import { fetchTelegramFile, type TelegramFileSource } from "./telegram-file-fetch.js";

/** The largest file a bot may download from Telegram. */
export const MAX_RECEIVED_FILE_MB = 20;
export const MAX_RECEIVED_FILE_BYTES = MAX_RECEIVED_FILE_MB * 1024 * 1024;
/** How long one file may take. Its conversation's later messages wait meanwhile. */
export const FILE_TIMEOUT_MS = 120_000;

const UNKNOWN_TYPE = "application/octet-stream";

/** What a document message says of its file. */
export type TelegramDocument = Pick<Document, "file_id" | "file_name" | "mime_type" | "file_size">;

export type ReceiveOutcome =
  /** `picture`: where the same bytes are kept as a picture of the turn. */
  | { readonly kind: "received"; readonly file: ReceivedFile; readonly picture?: TurnPictureRef }
  /** `name` as it would have been kept, for telling the user. */
  | { readonly kind: "missed"; readonly why: "too_large" | "failed"; readonly name: string }
  | { readonly kind: "cancelled" };

export class TelegramFileReceiver {
  constructor(
    private readonly options: TelegramFileSource & {
      readonly abortAfter: AbortAfter;
      /** Without it no file can be kept, so each counts as not received. */
      readonly files: Pick<ReceivedFileStore, "save"> | undefined;
      readonly pictures: Pick<TurnPictureStore, "save"> | undefined;
      readonly logger: StructuredLogger | undefined;
    },
  ) {}

  /** `cancelled` when `signal` aborted before the file was kept. Never rejects. */
  async receive(sessionKey: StoreSessionKey, document: TelegramDocument, signal: AbortSignal): Promise<ReceiveOutcome> {
    const { files, logger } = this.options;
    const announced = announcedType(document.mime_type);
    const missed = (why: "too_large" | "failed"): ReceiveOutcome => ({ kind: "missed", why, name: receivedFileName(document.file_name, announced) });
    if ((document.file_size ?? 0) > MAX_RECEIVED_FILE_BYTES) {
      logger?.warn("telegram.file.download_failed", { reason: "too_large" });
      return missed("too_large");
    }
    const limit = AbortSignal.any([signal, this.options.abortAfter(FILE_TIMEOUT_MS)]);
    const fetched = await fetchTelegramFile(this.options, document.file_id, MAX_RECEIVED_FILE_BYTES, limit);
    if (signal.aborted) return { kind: "cancelled" };
    if (fetched.kind === "failed") {
      logger?.warn("telegram.file.download_failed", { reason: limit.aborted ? "timeout" : fetched.reason });
      return missed(fetched.reason === "too_large" ? "too_large" : "failed");
    }
    const { bytes } = fetched;
    const pictureType = pictureTypeOf(bytes);
    const isPdf = binaryKindOf(bytes) === "pdf";
    const type = pictureType ?? (isPdf ? PDF_MIME_TYPE : announced);
    let kept: ReceivedFileRef;
    try {
      if (files === undefined) throw new Error("no received file store is set");
      kept = await files.save(sessionKey, { name: receivedFileName(document.file_name, type), bytes });
    } catch (error) {
      logger?.warn("telegram.file.save_failed", { sessionKey, errorCode: errorCode(error) ?? "unknown" });
      return missed("failed");
    }
    const picture =
      pictureType !== undefined && bytes.length <= MAX_TURN_PICTURE_BYTES
        ? await this.keepPicture(sessionKey, { mimeType: pictureType, data: bytes.toString("base64") })
        : undefined;
    const file: ReceivedFile = {
      id: receivedFileId(kept),
      name: kept.name,
      type,
      size: bytes.length,
      shownAsPicture: picture !== undefined,
      ...(isPdf ? { pdf: kept } : {}),
    };
    return picture === undefined ? { kind: "received", file } : { kind: "received", file, picture };
  }

  /** The file is kept already, so a failure here only means the model is not shown it. */
  private async keepPicture(sessionKey: StoreSessionKey, picture: Parameters<TurnPictureStore["save"]>[1]): Promise<TurnPictureRef | undefined> {
    try {
      if (this.options.pictures === undefined) throw new Error("no picture store is set");
      return await this.options.pictures.save(sessionKey, picture);
    } catch (error) {
      this.options.logger?.warn("telegram.photo.save_failed", { sessionKey, error: errorMessage(error) });
      return undefined;
    }
  }
}

/** The sender's word for the type, only when it looks like one: it goes to the model. */
function announcedType(mimeType: string | undefined): string {
  return mimeType !== undefined && mimeType.length <= 100 && /^[\w.+-]+\/[\w.+-]+$/.test(mimeType) ? mimeType : UNKNOWN_TYPE;
}
