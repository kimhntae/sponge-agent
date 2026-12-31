/**
 * Classifies a failed attempt by the kind of failure it was. This file **only classifies**; the
 * behavior after classification is owned elsewhere: whether to move to the next candidate or stop is in
 * `attempt-policy.ts`, the cooldown length is in `backoff.ts`, and cooldown records are in
 * `platform/models/profile-store.ts`.
 *
 * User aborts are not handled here. They are not counted as profile failures (not subject to cooldown);
 * the run simply ends as `aborted`, and `app/agent/runtime.ts` filters them out before classification.
 * Only aborts caused by a timeout reach here, as `timeout`.
 */
import { errorCode } from "../../contracts/errors.js";
import { ProviderAuthError } from "../../contracts/providers/auth-failure.js";
import { ProviderConnectionError } from "../../contracts/providers/connection-failure.js";
import { ProviderKeyUnreadableError } from "../../contracts/providers/key-unreadable.js";
import { CredentialDetectedError } from "../../contracts/security/monitor.js";
import { isContextOverflowError } from "../compaction/overflow.js";

export type FailoverReason =
  | "billing"
  | "rate_limit"
  | "auth"
  | "timeout"
  /** Transient server failure (503 overload, 5xx, Cloudflare, error page); logged apart from timeouts. */
  | "unavailable"
  /** The connection failed before any response came; says nothing about the model (T-1973). */
  | "network"
  | "format"
  /** HTTP 404: the server has no such model (or endpoint). Named so the user sees why the switch happened. */
  | "not_found"
  | "context_overflow"
  /** The answer held text shaped like a key, so it was stopped (T-2267). Not `auth`: no key was refused. */
  | "credential_in_answer"
  /** The provider's stored key could not be read, so no request was made (T-2430). Not `auth`: no key was refused. */
  | "key_unreadable"
  | "unknown";

/** Returns true if the error was caused by a timeout (not a user-initiated abort). */
export function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // AbortSignal.timeout() sets the abort reason to a DOMException with name "TimeoutError"
  const reason = (error as { reason?: unknown }).reason;
  if (reason instanceof Error && reason.name === "TimeoutError") return true;
  if (error.name === "TimeoutError") return true;
  // The Anthropic and OpenAI SDKs' own time limit (T-1982): the message is "Request timed out." and `name` stays
  // "Error", so only the class name says it.
  if (error.constructor.name === "APIConnectionTimeoutError") return true;
  if (error.message.toLowerCase().includes("timeout")) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Signal-specific classifiers (private)
//
// Each helper inspects a single signal type and returns a FailoverReason or
// null (= "this signal does not apply, try the next stage"). classifyError
// orchestrates them in priority order: structured signals (status, code)
// before message heuristics, so an API response message that happens to
// contain a misleading keyword cannot override an explicit HTTP status.
// ---------------------------------------------------------------------------

/** Transient server-side HTTP status codes (overload/outage, Cloudflare) — retry-able, but not a timeout. */
const UNAVAILABLE_STATUS = new Set([500, 502, 503, 521, 522, 523, 524]);

/** Node.js network error codes that indicate a transient timeout. */
const TIMEOUT_NET_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ECONNRESET",
  "ECONNABORTED",
]);

/** Node.js error codes of a connection that was never made: no name resolution, no route, nothing listening. */
const UNREACHABLE_NET_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
]);

/** How far down a `cause` chain the network code is looked for; the bound also ends a chain that loops. */
const MAX_CAUSE_DEPTH = 5;

/** The SDK error of an abort: not a failed connection, whatever its `cause` holds. */
const SDK_ABORT_CLASS = "APIUserAbortError";

/** Classify by HTTP status code. Highest-confidence structured signal. */
function classifyByStatus(error: Error): FailoverReason | null {
  const status = (error as { status?: number }).status;
  if (status === undefined) return null;
  if (status === 402) return "billing";
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  if (status === 408) return "timeout";
  if (status === 400) return "format";
  if (status === 404) return "not_found";
  if (UNAVAILABLE_STATUS.has(status)) return "unavailable"; // transient 5xx + Cloudflare
  return null;
}

/** Classify by Node.js network error code (error.code). */
function classifyByCode(error: Error): FailoverReason | null {
  const code = errorCode(error);
  if (!code) return null;
  if (TIMEOUT_NET_CODES.has(code)) return "timeout";
  return null;
}

/**
 * Classify a request whose connection failed before any response came. The Anthropic and OpenAI SDKs
 * throw `APIConnectionError` for it, with no status or code and the real reason only in `cause`; their errors keep
 * the plain `name` "Error", so the class name is what tells them apart. Anything else is read by the network code
 * on the error or down its `cause` chain. An error with an HTTP status did get a response.
 */
function classifyByConnection(error: Error): FailoverReason | null {
  if ((error as { status?: unknown }).status !== undefined) return null;
  const className = error.constructor.name;
  if (className === SDK_ABORT_CLASS) return null;
  if (className === "APIConnectionError") return "network";
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    const code = errorCode(current);
    if (code !== undefined && UNREACHABLE_NET_CODES.has(code)) return "network";
    if (typeof current !== "object" || current === null) return null;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Classify by the `type` of a structured error object on `.error`. The OpenAI SDK puts the response's inner `error`
 * object there. The Anthropic SDK puts the whole body (`{ type: "error", error: { type } }`), so its `.error.type`
 * reads "error" and matches nothing here; the other stages decide those.
 */
function classifyByPayload(error: Error): FailoverReason | null {
  const type = (error as { error?: { type?: string } }).error?.type;
  if (!type) return null;
  if (type === "overloaded_error" || type === "rate_limit_error") return "rate_limit";
  if (type === "authentication_error") return "auth";
  if (type === "billing_error" || type === "insufficient_quota") return "billing";
  if (type === "invalid_request_error") return "format";
  return null;
}

/** Classify by message heuristics. Last-resort stage; `msg` is already lower-cased. */
function classifyByMessage(msg: string): FailoverReason {
  if (
    msg.includes("credit balance") ||
    msg.includes("billing") ||
    msg.includes("payment required") ||
    msg.includes("quota exceeded") ||
    msg.includes("insufficient credits") ||
    msg.includes("insufficient balance") ||
    msg.includes("plans & billing")
  ) {
    return "billing";
  }

  if (
    msg.includes("rate limit") ||
    msg.includes("rate_limit") ||
    msg.includes("too many requests") ||
    msg.includes("overloaded")
  ) {
    return "rate_limit";
  }

  if (
    msg.includes("unauthorized") ||
    msg.includes("authentication") ||
    msg.includes("invalid api key") ||
    msg.includes("re-authenticate") ||
    msg.includes("oauth token refresh failed") ||
    msg.includes("no api key found") ||
    msg.includes("expired")
  ) {
    return "auth";
  }

  // HTML error page (Cloudflare / proxy) without a parseable status — treat as transient.
  if (msg.includes("<!doctype") || msg.includes("<html")) {
    return "unavailable";
  }

  if (msg.includes("invalid json") || msg.includes("parse error") || msg.includes("malformed")) {
    return "format";
  }

  return "unknown";
}

/**
 * Classify an error into a FailoverReason for routing/cooldown decisions.
 *
 * Priority order (structured signals win over message heuristics):
 *   1. context_overflow — fallback-forbidden signal, always first
 *   2. ProviderConnectionError, ProviderAuthError, CredentialDetectedError, ProviderKeyUnreadableError — the thrower itself said what failed
 *   3. HTTP status code
 *   4. Node.js network error code
 *   5. AbortSignal timeout / DOMException TimeoutError / the SDKs' own time limit
 *   6. connection failed before a response (SDK class, network code down the cause chain)
 *   7. structured JSON error payload (error.error.type)
 *   8. message heuristics (last resort)
 */
export function classifyError(error: unknown): FailoverReason {
  if (!(error instanceof Error)) return "unknown";

  const msg = error.message.toLowerCase();

  // 1. context_overflow — never fall back to another model on a too-large context. Same judgment as the
  //    compaction retry, so an error compaction retries as an overflow is never classified as something else.
  if (isContextOverflowError(error)) {
    return "context_overflow";
  }

  // 2. The thrower recognized the failure by itself. Before every stage that may read the message.
  if (error instanceof ProviderConnectionError) return "network";
  if (error instanceof ProviderAuthError) return "auth";
  if (error instanceof CredentialDetectedError) return "credential_in_answer";
  if (error instanceof ProviderKeyUnreadableError) return "key_unreadable";

  // 3. HTTP status (structured signal — more reliable than message text).
  const byStatus = classifyByStatus(error);
  if (byStatus !== null) return byStatus;

  // 4. Node.js network error code.
  const byCode = classifyByCode(error);
  if (byCode !== null) return byCode;

  // 5. AbortSignal timeout / DOMException TimeoutError / the SDKs' own time limit.
  if (isTimeoutError(error)) return "timeout";

  // 6. The connection failed before a response. After the timeout stages, so what they claim stays a timeout.
  const byConnection = classifyByConnection(error);
  if (byConnection !== null) return byConnection;

  // 7. Structured JSON error payload.
  const byPayload = classifyByPayload(error);
  if (byPayload !== null) return byPayload;

  // 8. Message heuristics (last resort).
  return classifyByMessage(msg);
}
