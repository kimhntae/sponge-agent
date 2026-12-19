/**
 * adapters/providers/gemini/connection-failure.ts
 *
 * Recognizes a Gemini request whose connection failed before any response came (T-1982).
 *
 * The SDK (`@google/generative-ai` 0.24.1) drops the error `fetch` threw: what is left is its base class and the
 * sentence below, with no `cause` and no code. Both must match exactly, because the neighbors are close: an HTTP error
 * and an abort are subclasses of the same class, and an address that cannot be parsed has the same sentence with
 * another ending. No part of the sentence can hold model output. Measured 2026-12-13: a refused connection, a failed
 * name lookup, a failed TLS handshake and a connection closed before the response all end this way.
 *
 * A stream that breaks after the response began is left as it is: the SDK says "Error reading from the stream" for
 * every reading error, so a cut connection cannot be told from a broken response.
 *
 * Limit: a server that accepts the connection and never answers until Node gives up also reads as "fetch failed".
 *
 * The class is read by name, as `core/models/failover.ts` does for the other SDKs.
 */
import { ProviderConnectionError } from "../../../contracts/providers/connection-failure.js";

const FETCH_FAILED = /^\[GoogleGenerativeAI Error\]: Error fetching from \S+: fetch failed$/;

/** The error as a `ProviderConnectionError` when the request never got a response; any other value comes back as is. */
export function asConnectionFailure(error: unknown): unknown {
  if (!(error instanceof Error) || error.constructor.name !== "GoogleGenerativeAIError") return error;
  if ((error as { status?: unknown }).status !== undefined) return error;
  return FETCH_FAILED.test(error.message) ? new ProviderConnectionError(error.message) : error;
}
