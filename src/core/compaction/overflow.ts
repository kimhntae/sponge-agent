// ---------------------------------------------------------------------------
// Context-overflow error detection
//
// The one judgment of "this failure is a context overflow", shared by the compaction retry and failover
// classification so the two never answer differently. The thrown type comes first: a provider that recognized its
// vendor's wording has already said so by throwing `ContextOverflowError`, and that wording stays in the provider
// layer (`adapters/providers/_common/overflow-utils.ts`), so adding a provider does not touch this list. The
// generic phrases below are the fallback for errors no provider wrapped (e.g. a provider that does not map them).
// ---------------------------------------------------------------------------

import { ContextOverflowError } from "../../contracts/compaction/context-overflow.js";

const OVERFLOW_PATTERNS = [
  "context length",
  "context_length_exceeded",
  "context_window_exceeded",
  "context window",
  "too many tokens",
  "maximum context",
  "maximum context length",
  "prompt is too long",
  "tokens exceed",
  "reduce the length",
  "input too large",
];

/**
 * Returns true when `error` is a context-overflow error: a `ContextOverflowError` whatever its message, otherwise an
 * error whose message matches a generic phrase (or `extraPatterns`).
 *
 * @param extraPatterns  Provider-specific patterns, passed only by the provider layer when it decides whether to wrap.
 */
export function isContextOverflowError(error: unknown, extraPatterns: string[] = []): boolean {
  if (error instanceof ContextOverflowError) return true;
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  if (OVERFLOW_PATTERNS.some((p) => msg.includes(p))) return true;
  if (extraPatterns.some((p) => msg.includes(p))) return true;
  // Some providers return status 400 with a "context" message for overflow errors.
  if ("status" in error && error.status === 400 && msg.includes("context")) return true;
  return false;
}

export class CompactionFailureError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "CompactionFailureError";
  }
}
