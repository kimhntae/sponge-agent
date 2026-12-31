/**
 * adapters/channels/telegram/photo-download.ts
 *
 * Fetches the bytes of a photo message (T-2229). Telegram offers each photo in several sizes; the largest one that fits
 * `MAX_TURN_PICTURE_BYTES` is taken, and one that turns out too large gives way to the next smaller one. What arrives is
 * taken as a picture by its first bytes, never by a content type. How one size is fetched, and why a failure is only a
 * reason code, is `telegram-file-fetch.ts`.
 */
import type { PhotoSize } from "grammy/types";
import { MAX_TURN_PICTURE_BYTES, pictureTypeOf } from "../../../contracts/sessions/turn-picture.js";
import type { ToolPicture } from "../../../contracts/tools/tool-picture.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { AbortAfter } from "./polling-supervisor.js";
import { fetchTelegramFile, type FetchFailure, type TelegramFileSource } from "./telegram-file-fetch.js";

/** How long one photo may take, every size tried included. */
export const PHOTO_TIMEOUT_MS = 30_000;

type FailureReason = FetchFailure | "timeout" | "not_a_picture";
type Fetched = { readonly kind: "picture"; readonly picture: ToolPicture } | { readonly kind: "failed"; readonly reason: FailureReason };

export class TelegramPhotoDownloader {
  constructor(
    private readonly options: TelegramFileSource & {
      readonly abortAfter: AbortAfter;
      readonly logger: StructuredLogger | undefined;
    },
  ) {}

  /** The picture, or `undefined` when it could not be fetched (logged) or `signal` aborted. Never rejects. */
  async download(sizes: readonly PhotoSize[], signal: AbortSignal): Promise<ToolPicture | undefined> {
    const limit = AbortSignal.any([signal, this.options.abortAfter(PHOTO_TIMEOUT_MS)]);
    const candidates = sizes
      .filter((size) => size.file_size === undefined || size.file_size <= MAX_TURN_PICTURE_BYTES)
      .sort((a, b) => b.width * b.height - a.width * a.height);
    let reason: FailureReason = "too_large";
    for (const size of candidates) {
      const fetched = await this.fetchSize(size, limit);
      if (fetched.kind === "picture") return fetched.picture;
      reason = fetched.reason;
      if (reason !== "too_large") break;
    }
    if (signal.aborted) return undefined;
    this.options.logger?.warn("telegram.photo.download_failed", { reason: limit.aborted ? "timeout" : reason });
    return undefined;
  }

  private async fetchSize(size: PhotoSize, limit: AbortSignal): Promise<Fetched> {
    const file = await fetchTelegramFile(this.options, size.file_id, MAX_TURN_PICTURE_BYTES, limit);
    if (file.kind === "failed") return file;
    const mimeType = pictureTypeOf(file.bytes);
    if (mimeType === undefined) return { kind: "failed", reason: "not_a_picture" };
    return { kind: "picture", picture: { mimeType, data: file.bytes.toString("base64") } };
  }
}
