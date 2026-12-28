/**
 * adapters/channels/telegram/photo-download.ts
 *
 * Fetches the bytes of a photo message (T-2229). Telegram offers each photo in several sizes; the largest one that fits
 * `MAX_PHOTO_BYTES` is taken. The announced `file_size` is optional and only a hint, so the bytes are counted as they
 * come and a size that turns out too large gives way to the next smaller one. What arrives is taken as a picture by its
 * first bytes, never by a content type.
 *
 * **The bot token is in the file's address**, which `create-bot.ts` decides (`telegramFileRoot`). A failure is
 * therefore reported as a reason code only: the thrown error, its cause and the address stay in this file. Redirects
 * are refused, since one would carry the token to another host.
 */
import type { Api } from "grammy";
import type { PhotoSize } from "grammy/types";
import type { ToolPicture } from "../../../contracts/tools/tool-picture.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { AbortAfter } from "./polling-supervisor.js";

/** The size one picture may have; the Anthropic API's own limit for an image. */
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
/** How long one photo may take, every size tried included. */
export const PHOTO_TIMEOUT_MS = 30_000;

type FailureReason = "timeout" | "get_file" | "file_path" | "network" | "http" | "too_large" | "not_a_picture";
type Fetched = { readonly kind: "picture"; readonly picture: ToolPicture } | { readonly kind: "failed"; readonly reason: FailureReason };

export class TelegramPhotoDownloader {
  constructor(
    private readonly options: {
      readonly api: Pick<Api, "getFile">;
      /** `telegramFileRoot` (`create-bot.ts`). Holds the bot token: never logged. */
      readonly fileRoot: string;
      readonly abortAfter: AbortAfter;
      readonly logger: StructuredLogger | undefined;
    },
  ) {}

  /** The picture, or `undefined` when it could not be fetched (logged) or `signal` aborted. Never rejects. */
  async download(sizes: readonly PhotoSize[], signal: AbortSignal): Promise<ToolPicture | undefined> {
    const limit = AbortSignal.any([signal, this.options.abortAfter(PHOTO_TIMEOUT_MS)]);
    const candidates = sizes
      .filter((size) => size.file_size === undefined || size.file_size <= MAX_PHOTO_BYTES)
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
    let filePath: string | undefined;
    try {
      filePath = (await untilAborted(this.options.api.getFile(size.file_id), limit)).file_path;
    } catch {
      return { kind: "failed", reason: "get_file" };
    }
    if (filePath === undefined || !isPlainPath(filePath)) return { kind: "failed", reason: "file_path" };
    try {
      const response = await fetch(`${this.options.fileRoot}/${filePath}`, { redirect: "error", signal: limit });
      if (!response.ok) {
        await response.body?.cancel();
        return { kind: "failed", reason: "http" };
      }
      const bytes = await readAtMost(response.body, MAX_PHOTO_BYTES);
      if (bytes === undefined) return { kind: "failed", reason: "too_large" };
      const mimeType = pictureTypeOf(bytes);
      if (mimeType === undefined) return { kind: "failed", reason: "not_a_picture" };
      return { kind: "picture", picture: { mimeType, data: bytes.toString("base64") } };
    } catch {
      return { kind: "failed", reason: "network" };
    }
  }
}

/** Telegram's paths look like `photos/file_12.jpg`. Anything that could leave the bot's file address is refused. */
function isPlainPath(filePath: string): boolean {
  return /^[\w.-]+(\/[\w.-]+)*$/.test(filePath) && !filePath.split("/").some((part) => /^\.+$/.test(part));
}

/** The whole body, or `undefined` as soon as it passes `limit`; the rest is not read. */
async function readAtMost(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Buffer | undefined> {
  if (body === null) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}

const JPEG_START = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pictureTypeOf(bytes: Buffer): ToolPicture["mimeType"] | undefined {
  if (bytes.subarray(0, JPEG_START.length).equals(JPEG_START)) return "image/jpeg";
  if (bytes.subarray(0, PNG_START.length).equals(PNG_START)) return "image/png";
  return undefined;
}

/** `work`, given up when `signal` aborts: grammY takes only its own polyfill's signal (`polling-supervisor.ts`). */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error("aborted"));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
