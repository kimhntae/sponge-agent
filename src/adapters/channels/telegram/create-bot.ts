/**
 * adapters/channels/telegram/create-bot.ts
 *
 * The only place that decides where the bot token goes: it makes the grammY `Bot` (T-1782) and the address a chat's
 * file is fetched from (T-2229). Without a test address both use the real Bot API.
 *
 * Why the address is narrow: grammY puts the bot token in the request path (`<apiRoot>/bot<token>/<method>`), so
 * wherever the address points, the token goes. A file's address (`<apiRoot>/file/bot<token>/<path>`) carries it too;
 * grammY does not fetch files, so `telegramFileRoot` builds that one, after the same check. Only a test assembly
 * passes an address, to reach a fake Bot API on this machine; no config key and no environment variable does. The
 * value must be exactly `http://127.0.0.1:<port>`, compared as text: a URL parser would turn other spellings into the
 * same host, and `isLoopbackHost` (`core/security/loopback.ts`) answers a wider question. Anything else, an empty
 * string included, is refused before a bot exists — never replaced by the real API. The error names neither the token
 * nor the value.
 *
 * Redirects: grammY's fetch follows them (301, 302, 303, 307, 308), and a redirect that keeps the path carries the
 * token to a host this check never saw. With an address, `redirect: "error"` is fixed here. Callers pass only the
 * address: grammY's other client options (`baseFetchConfig`, `buildUrl`, `fetch`) could send the token elsewhere.
 *
 * Every bot made here sends its texts without link previews (`link-preview.ts`, T-2018). Installed before the bot is
 * handed out, so it sits inside whatever the caller adds and sees each request last.
 *
 * grammY's `HttpError` keeps the URL, token included, in its inner `error`. Log `errorMessage(err)`, never the
 * error object.
 */
import { Bot } from "grammy";
import { withoutLinkPreview } from "./link-preview.js";

const LOOPBACK_API_ROOT = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/;
const MAX_PORT = 65_535;
const REAL_API_ROOT = "https://api.telegram.org";

/** The address given for a test's fake Bot API is not `http://127.0.0.1:<port>`. */
export class TelegramApiRootRejectedError extends Error {
  constructor() {
    // No example address: a refused value that is a prefix of it would appear in the message.
    super("Telegram API root rejected: it must be plain HTTP on the IPv4 loopback address with a port");
    this.name = "TelegramApiRootRejectedError";
  }
}

/** `loopbackApiRoot` is for tests only (see the file header). Throws `TelegramApiRootRejectedError` on any other address. */
export function createTelegramBot(token: string, loopbackApiRoot?: string): Bot {
  const bot = newBot(token, loopbackApiRoot);
  bot.api.config.use(withoutLinkPreview);
  return bot;
}

/**
 * Where this bot's files are: append `/<file_path>`. **The token is in it**, so it is never logged, and the caller must
 * refuse redirects. Same `loopbackApiRoot` rule as `createTelegramBot`.
 */
export function telegramFileRoot(token: string, loopbackApiRoot?: string): string {
  if (loopbackApiRoot !== undefined) assertLoopbackApiRoot(loopbackApiRoot);
  return `${loopbackApiRoot ?? REAL_API_ROOT}/file/bot${token}`;
}

function assertLoopbackApiRoot(value: string): void {
  const port = LOOPBACK_API_ROOT.exec(value)?.[1];
  if (port === undefined || Number(port) > MAX_PORT) throw new TelegramApiRootRejectedError();
}

function newBot(token: string, loopbackApiRoot: string | undefined): Bot {
  if (loopbackApiRoot === undefined) return new Bot(token);
  assertLoopbackApiRoot(loopbackApiRoot);
  return new Bot(token, { client: { apiRoot: loopbackApiRoot, baseFetchConfig: { redirect: "error" } } });
}
