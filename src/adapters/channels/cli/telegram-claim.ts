/**
 * One attempt to find the Telegram owner for the wizard, split onto a minimal interface that does not depend on
 * the grammy `Bot` instance, so it can be unit-tested without Ink rendering.
 *
 * An attempt ends once: with a candidate, an error, or a call to the returned stop function. Whatever comes after
 * that — a cancelled request, a late `start()` failure, another message — is ignored.
 *
 * `bot.stop()` is called once and **synchronously** when the attempt ends. Inside the message handler that fixes
 * which update grammY confirms last: the one with the code, not the ones after it in the same batch.
 *
 * Only messages reach the callbacks, never error objects: grammY's hold the request URL, token included.
 */
import { parseBotUsername, parseClaimMessage, parsePendingUpdateCount } from "../../../contracts/channels/owner-claim.js";
import { errorMessage } from "../../../contracts/errors.js";
import { candidateFrom, type OwnerCandidate } from "../../../core/setup/owner-claim.js";

export type TelegramClaimBot = {
  api: { getMe(): Promise<unknown>; getWebhookInfo(): Promise<unknown> };
  on(event: "message", handler: (ctx: { message?: unknown }) => void): void;
  /** Reports a lost polling connection synchronously, before the bot decides whether to retry. */
  onPollingFailure(listener: (message: string) => void): void;
  start(): Promise<void>;
  stop(): Promise<void>;
};

export type TelegramClaimOptions = {
  /** The one-time code this attempt accepts. */
  code: string;
  /** The bot is reachable; polling starts next. */
  onUsername: (username: string) => void;
  /** Someone sent the code. Called at most once; nobody is the owner until the user confirms. */
  onCandidate: (candidate: OwnerCandidate) => void;
  /** The attempt failed before there was a candidate. Called at most once. */
  onError: (message: string) => void;
  /** Polling ended, but Telegram was not told which update was handled last, so it may be delivered again. */
  onStopFailed: () => void;
};

/**
 * Looks up the bot's username, then polls until someone sends the code in a 1:1 chat.
 *
 * Returns the function that ends the attempt. It may be called any number of times, and always returns the same
 * promise: it never rejects, and settles once both `bot.stop()` and `bot.start()` have, so the next attempt can
 * wait for it and not poll the same token twice at once.
 */
export function startTelegramOwnerClaim(bot: TelegramClaimBot, options: TelegramClaimOptions): () => Promise<void> {
  let ended = false;
  let ending: Promise<void> | undefined;
  let polling: Promise<void> = Promise.resolve();

  const end = (): Promise<void> => {
    ended = true;
    ending ??= Promise.all([bot.stop().catch(() => options.onStopFailed()), polling]).then(() => undefined);
    return ending;
  };

  const fail = (message: string): void => {
    if (ended) return;
    void end();
    options.onError(message);
  };

  void (async () => {
    try {
      const username = parseBotUsername(await bot.api.getMe());
      if (ended) return;
      if (username === undefined) throw new Error("Unexpected response to 'getMe'");
      options.onUsername(username);
      bot.on("message", (ctx) => {
        if (ended) return;
        const message = parseClaimMessage(ctx.message);
        const candidate = message && candidateFrom(message, options.code);
        if (candidate === undefined) return;
        void end();
        options.onCandidate(candidate);
      });
      bot.onPollingFailure(fail);
      polling = bot.start().catch((err: unknown) => fail(errorMessage(err)));
    } catch (err) {
      fail(errorMessage(err));
    }
  })();

  return end;
}

/**
 * How many updates Telegram still holds for this bot. Asks without polling, so nothing is consumed. Rejects when the
 * answer has no usable count: an unknown count must not read as zero.
 */
export async function readPendingUpdateCount(bot: TelegramClaimBot): Promise<number> {
  const count = parsePendingUpdateCount(await bot.api.getWebhookInfo());
  if (count === undefined) throw new Error("Unexpected response to 'getWebhookInfo'");
  return count;
}
