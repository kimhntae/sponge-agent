/**
 * adapters/providers/gemini/connection-failure.ts
 *
 * Recognizes a Gemini request whose connection failed before any response came (T-1982).
 *
 * The SDK (`@google/genai` 3.12.0) lets the error of Node's `fetch` through as it is: a `TypeError` that says
 * "fetch failed", with the reason in `cause`. An HTTP error is the SDK's `ApiError` with a `status`, an abort is an
 * `AbortError`, and an address that cannot be parsed is a `TypeError` with another sentence. `core/models/failover.ts`
 * reads network codes down the `cause` chain, but not undici's own (`UND_ERR_SOCKET`, a connection closed before the
 * response), so the sentence decides here and the code only goes into the message for the log.
 *
 * The executor asks only about opening the stream. One that breaks after the response began says "terminated" and is
 * left as it is: part of the answer did arrive.
 *
 * Limit: a server that accepts the connection and never answers until Node gives up also reads as "fetch failed".
 */
import { ProviderConnectionError } from "../../../contracts/providers/connection-failure.js";

const FETCH_FAILED = "fetch failed";

/** The error as a `ProviderConnectionError` when the request never got a response; any other value comes back as is. */
export function asConnectionFailure(error: unknown): unknown {
  if (!(error instanceof TypeError) || error.message !== FETCH_FAILED || "status" in error) return error;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return new ProviderConnectionError(typeof code === "string" ? `${FETCH_FAILED} (${code})` : FETCH_FAILED);
}
