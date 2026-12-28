/**
 * adapters/providers/_common/list-models.ts
 *
 * The input every wire family's live model listing takes. The provider's id, endpoint and fallback window
 * come from its descriptor, so one family's listing serves every provider on that wire.
 */
import type { ModelProfileEntry } from "../../../contracts/gateway/payloads.js";

/** Why a live listing gave up and returned its fallback. Carries no key, URL or response body. */
export interface ListFailure {
  readonly reason: "auth" | "http" | "network" | "timeout" | "empty" | "parse";
  /** HTTP status, when the failure was an HTTP error. */
  readonly status?: number;
}

export interface ListModelsInput {
  /** Label written on each listed profile (`ModelProfileEntry.provider`). */
  readonly providerId: string;
  readonly apiKey: string;
  /** Endpoint other than the SDK's default; `null` keeps the default. */
  readonly baseUrl: string | null;
  /** Returned unchanged when the listing fails or finds nothing usable. */
  readonly fallback: ModelProfileEntry[];
  /**
   * The window the caller already knows for a model id (the built-in list). Read when the listing gives none, before
   * any default; a window the listing does give always wins.
   */
  readonly knownContextWindow?: (model: string) => number | undefined;
  /** Window for a listed model whose listing gives none and the caller knows none for. */
  readonly defaultContextWindow: number;
  /**
   * How long the whole listing may take before it is cancelled: headers, body and every further page together.
   * Each family hands one `AbortSignal.timeout` to its SDK or `fetch` so the request itself is aborted (an SDK's own
   * `timeout` stops counting once the headers arrive), and does not retry.
   */
  readonly timeoutMs: number;
  /** Called once when the listing fails or finds nothing usable, just before `fallback` is returned. */
  readonly onFailure?: (failure: ListFailure) => void;
}

/**
 * The one listing time limit for every family. A server that accepts the connection and never answers (a LAN
 * address that drops packets, an official endpoint that hangs) would otherwise hold `/model`, the chat send that
 * waits on an expired list, and the setup wizard for the SDK default of minutes; on failure the caller's fallback
 * stands. Same value for all families: nothing measured says any of them needs another.
 */
export const LIST_MODELS_TIMEOUT_MS = 5_000;

/** A family's live listing. Never throws: a failure gives `fallback` (and reports through `onFailure`). */
export type ListModels = (input: ListModelsInput) => Promise<ModelProfileEntry[]>;

/** The failure for an HTTP status: 401/403 are `auth`, anything else `http`. */
export function httpFailure(status: number): ListFailure {
  return { reason: status === 401 || status === 403 ? "auth" : "http", status };
}

/**
 * Classifies a thrown error from an SDK call or `fetch`; only its status, name and class name are read, never its
 * message. The class name matters because the SDKs' own errors keep the plain `name` "Error": their time limit is
 * `APIConnectionTimeoutError`, and a request cut by our signal is `APIUserAbortError`. The only signal a listing
 * passes is its time limit, so an abort is a timeout here.
 */
export function failureOfError(err: unknown): ListFailure {
  if (typeof err === "object" && err !== null) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number") return httpFailure(status);
    const name = (err as { name?: unknown }).name;
    const className = err.constructor?.name;
    if (typeof name === "string") {
      const aborted = name === "AbortError" || className === "APIUserAbortError";
      if (aborted || /timeout/i.test(name) || /timeout/i.test(className ?? "")) return { reason: "timeout" };
      if (name === "SyntaxError") return { reason: "parse" };
    }
  }
  return { reason: "network" };
}
