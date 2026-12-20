/**
 * adapters/providers/gemini/invalid-key.ts
 *
 * Recognizes Google's answer to a wrong API key (T-2119). Google answers 400, not 401, so the status alone reads as a
 * malformed request. What tells it apart is `reason: "API_KEY_INVALID"` in the error's `details` (measured 2026-12-19
 * on `ListModels` and on `generateContent`). The message is not read: its words are Google's to change, and another
 * 400 can quote them.
 *
 * The model listing reads the details from the response body, and the executor from the SDK error's `errorDetails`.
 */
import { ProviderAuthError } from "../../../contracts/providers/auth-failure.js";
import { asRecord, parseJsonRecord } from "../../../contracts/parse.js";
import { parseGoogleErrorDetails } from "../../../contracts/providers/google-error.js";

const INVALID_KEY_REASON = "API_KEY_INVALID";

/** Whether an error's `details` say the key is not valid. Any other shape is simply "no". */
export function saysInvalidKey(details: unknown): boolean {
  const parsed = parseGoogleErrorDetails(details);
  return parsed.ok && parsed.value.some((detail) => detail.reason === INVALID_KEY_REASON);
}

/** Whether a failed response's body text says the key is not valid. A body that is not JSON says nothing. */
export function bodySaysInvalidKey(body: string): boolean {
  const parsed = parseJsonRecord(body);
  return parsed.ok && saysInvalidKey(asRecord(parsed.value["error"])?.["details"]);
}

/** The error as a `ProviderAuthError` when Google refused the key; any other value comes back as is. */
export function asInvalidKeyFailure(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  return saysInvalidKey((error as { errorDetails?: unknown }).errorDetails) ? new ProviderAuthError(error.message) : error;
}
