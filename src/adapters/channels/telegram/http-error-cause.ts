/**
 * adapters/channels/telegram/http-error-cause.ts
 *
 * Why a Telegram request failed before any answer came, as two log fields (T-2138).
 *
 * grammY's `HttpError` says only "Network request for '<method>' failed!"; what tells a timeout from a dropped
 * connection or a DNS failure is the `name` and `code` of the error inside it (`error`, from node-fetch). The rest of
 * that inner error must not reach a log: its message, and whatever wraps or is wrapped by it, holds the request URL
 * with the bot token (`create-bot.ts`). So this is the one place that looks inside, and it hands out those two
 * strings, never the object.
 *
 * The `HttpError` is told by its name, not by `instanceof`, for the reason given in `send-retry.ts`.
 */

export type HttpErrorCause = {
  /** The inner error's class, e.g. `FetchError`, `AbortError`. */
  readonly causeName?: string;
  /** The system error code, e.g. `ECONNRESET`, `ENOTFOUND`. An aborted request has none. */
  readonly causeCode?: string;
};

/** The log fields for `err`; empty when it is not an `HttpError` or its inner error has neither string. Never throws. */
export function httpErrorCause(err: unknown): HttpErrorCause {
  try {
    if (property(err, "name") !== "HttpError") return {};
    const inner = property(err, "error");
    const name = property(inner, "name");
    const code = property(inner, "code");
    return {
      ...(typeof name === "string" ? { causeName: name } : {}),
      ...(typeof code === "string" ? { causeCode: code } : {}),
    };
  } catch {
    // A property that throws when read. The caller is logging a failure, which must not be replaced by this one.
    return {};
  }
}

function property(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}
