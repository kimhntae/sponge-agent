/**
 * adapters/providers/_common/key-echo.ts
 *
 * Takes the API key out of an error a provider threw (T-2119). OpenAI's answer to a wrong key quotes it, and a short
 * one comes back whole ("Incorrect API key provided: hello", measured 2026-12-19); the error's text then goes to the
 * log and to the run's events. The log's own masking looks for key shapes, and a mistyped key has none, so this
 * looks for the very key the call was made with.
 *
 * The error is changed in place, not wrapped: the failover classification reads its class and status. Only the text
 * fields are touched, never `type` or `code`, which the classification reads too.
 */
const MASK = "***";
const TEXT_FIELDS = ["message", "stack"] as const;
/** Where an SDK error keeps another one: what it was caused by, and the response body (nested once more inside). */
const NESTED_FIELDS = ["cause", "error"] as const;
/** Bounds the walk, which also ends a `cause` chain that loops. */
const MAX_DEPTH = 5;

/** The same value, with every copy of `apiKey` in its texts replaced. Anything that is not an object is left alone. */
export function withoutKeyEcho(error: unknown, apiKey: string | undefined): unknown {
  if (apiKey) scrub(error, apiKey, 0);
  return error;
}

function scrub(value: unknown, apiKey: string, depth: number): void {
  if (typeof value !== "object" || value === null || depth >= MAX_DEPTH) return;
  for (const field of TEXT_FIELDS) {
    const text: unknown = Reflect.get(value, field);
    // `Reflect.set` so that a read-only field is skipped instead of throwing over the provider's own error.
    if (typeof text === "string" && text.includes(apiKey)) Reflect.set(value, field, text.split(apiKey).join(MASK));
  }
  for (const field of NESTED_FIELDS) scrub(Reflect.get(value, field), apiKey, depth + 1);
}
