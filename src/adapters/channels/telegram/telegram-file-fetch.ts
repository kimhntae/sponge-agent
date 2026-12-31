/**
 * adapters/channels/telegram/telegram-file-fetch.ts
 *
 * Fetches the bytes of one file Telegram holds, for photos (`photo-download.ts`) and files (`file-receive.ts`) alike. An
 * announced size is only a hint, so the bytes are counted as they come and reading stops past the limit.
 *
 * **The bot token is in the file's address**, which `create-bot.ts` decides (`telegramFileRoot`). A failure is
 * therefore reported as a reason code only: the thrown error, its cause and the address stay in this file. Redirects
 * are refused, since one would carry the token to another host.
 */
import type { Api } from "grammy";
import { isRecord } from "../../../contracts/parse.js";

export type FetchFailure = "get_file" | "file_path" | "network" | "http" | "too_large";
export type FetchedFile = { readonly kind: "bytes"; readonly bytes: Buffer } | { readonly kind: "failed"; readonly reason: FetchFailure };

/** Where files come from: the call that finds one, and `telegramFileRoot` (`create-bot.ts`), which holds the bot token and is never logged. */
export type TelegramFileSource = { readonly api: Pick<Api, "getFile">; readonly fileRoot: string };

/** What `getFile` answers for a file over the size a bot may download. */
const TOO_BIG_MARKER = "file is too big";

/** The file's bytes when there are at most `maxBytes` of them. Never rejects. */
export async function fetchTelegramFile(source: TelegramFileSource, fileId: string, maxBytes: number, limit: AbortSignal): Promise<FetchedFile> {
  let filePath: string | undefined;
  try {
    filePath = (await untilAborted(source.api.getFile(fileId), limit)).file_path;
  } catch (error) {
    return { kind: "failed", reason: saysTooBig(error) ? "too_large" : "get_file" };
  }
  if (filePath === undefined || !isPlainPath(filePath)) return { kind: "failed", reason: "file_path" };
  try {
    const response = await fetch(`${source.fileRoot}/${filePath}`, { redirect: "error", signal: limit });
    if (!response.ok) {
      await response.body?.cancel();
      return { kind: "failed", reason: "http" };
    }
    const bytes = await readAtMost(response.body, maxBytes);
    return bytes === undefined ? { kind: "failed", reason: "too_large" } : { kind: "bytes", bytes };
  } catch {
    return { kind: "failed", reason: "network" };
  }
}

function saysTooBig(error: unknown): boolean {
  return isRecord(error) && typeof error["description"] === "string" && error["description"].includes(TOO_BIG_MARKER);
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

/** `work`, given up when `signal` aborts: grammY takes only its own polyfill's signal (`polling-supervisor.ts`). */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error("aborted"));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
