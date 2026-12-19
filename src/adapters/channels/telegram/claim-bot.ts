/**
 * adapters/channels/telegram/claim-bot.ts
 *
 * The one-shot bot the setup wizard polls to find the owner (AD1: independent of `TelegramChannelAdapter`).
 * It lives with the channel so grammy stays a Telegram-only dependency; the entrypoint hands this factory to the
 * wizard, whose screen knows only the claim interface and passes only the token. `loopbackApiRoot` is for tests
 * (`create-bot.ts`).
 *
 * A lost connection must reach the screen instead of looking like "still waiting", but grammY hides it: it retries
 * `getUpdates` every 3 s, and `deleteWebhook` and the `getMe` inside `start()` until they succeed. That `getMe` has
 * no abort signal, so its retries would outlive a `start()` that already failed. An API transformer therefore
 * rethrows a lost connection as a plain `Error`, which grammY does not retry in `start()`. For `getUpdates`, which
 * grammY retries on any error but 401 and 409, the listener is told **synchronously**: calling `bot.stop()` inside
 * it clears grammY's running flag before grammY looks at the error, so its loop ends at once.
 *
 * Only a lost connection is changed. 429 and 5xx answers stay with grammY, including a body that is not JSON (a
 * proxy's error page), which also arrives as an `HttpError`.
 *
 * The plain error keeps only the message. `HttpError.error` holds the request URL, token included.
 */
import { HttpError, type Bot } from "grammy";
import { createTelegramBot } from "./create-bot.js";

/** node-fetch's error type for a body that is not JSON: the server did answer. */
const NOT_JSON = "invalid-json";

function lostConnection(error: unknown): error is HttpError {
  if (!(error instanceof HttpError)) return false;
  const cause: unknown = error.error;
  return !(typeof cause === "object" && cause !== null && "type" in cause && cause.type === NOT_JSON);
}

export type ClaimBot = Bot & {
  /**
   * Sets who hears that a `getUpdates` lost its connection, with a message that is safe to show. Requests cancelled
   * by `stop()` are reported too; the listener ignores what comes after it stopped.
   */
  onPollingFailure(listener: (message: string) => void): void;
};

export function createTelegramClaimBot(token: string, loopbackApiRoot?: string): ClaimBot {
  const bot = createTelegramBot(token, loopbackApiRoot);
  let onFailure: ((message: string) => void) | undefined;
  bot.api.config.use(async (prev, method, payload, signal) => {
    try {
      return await prev(method, payload, signal);
    } catch (error) {
      if (!lostConnection(error)) throw error;
      if (method === "getUpdates") onFailure?.(error.message);
      throw new Error(error.message);
    }
  });
  return Object.assign(bot, {
    onPollingFailure: (listener: (message: string) => void) => {
      onFailure = listener;
    },
  });
}
