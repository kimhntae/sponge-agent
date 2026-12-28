/**
 * providers/gemini/stop-reason.ts
 *
 * Gemini's `finishReason` → how the turn ended (`TurnEnd`, `_common/run-loop.ts`).
 *
 * The switch covers the SDK's whole `FinishReason` enum and closes with a `never` check, so a value the SDK
 * adds breaks the build here instead of completing as a normal answer.
 *   - The content-blocking stops (safety, recitation, unsupported language, blocklist, prohibited content,
 *     personal data) are a refusal: the model did not answer this request.
 *     The image variants and the stops for a limited account belong here too.
 *   - `CONTINUATION` means the answer reached the size one request may return. The executor turns the SDK's automatic
 *     continuation off, so to sponge it is an output limit.
 *   - A malformed or unexpected function call, a missing image, `OTHER`, an unspecified reason or none at all says
 *     nothing about the answer being finished, so the answer is reported as incomplete.
 *   - A blocked prompt gets no candidate and so no stop reason; `promptFeedback.blockReason` is the only sign of it.
 *     It is a refusal: without this it would read as an answer that broke off for no reason.
 */
import type { FinishReason } from "@google/genai";
import { finishedTurn, type ToolLoopCall, type TurnEnd } from "../_common/run-loop.js";

/**
 * The enum's values as a string union — the same closed list, matched by value, so this module needs only
 * the SDK's type and not its runtime enum object.
 */
export type GeminiFinishReason = `${FinishReason}`;

export function endOfTurn(
  wire: GeminiFinishReason | undefined,
  calls: readonly ToolLoopCall[],
  blockReason?: string,
): TurnEnd {
  if (wire === undefined && blockReason !== undefined) return { kind: "cut", why: "refusal", dropped: calls.length };
  if (wire === undefined) return { kind: "cut", why: "incomplete-stream", dropped: calls.length };
  switch (wire) {
    case "STOP":
      return finishedTurn(calls);
    case "MAX_TOKENS":
    case "CONTINUATION":
      return { kind: "cut", why: "output-limit", dropped: calls.length };
    case "SAFETY":
    case "RECITATION":
    case "LANGUAGE":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
    case "IMAGE_SAFETY":
    case "IMAGE_PROHIBITED_CONTENT":
    case "IMAGE_RECITATION":
    case "MODEL_ARMOR":
    case "ESCALATION":
    case "PUP_LIMITED_DISABLED":
      return { kind: "cut", why: "refusal", dropped: calls.length };
    case "MALFORMED_FUNCTION_CALL":
    case "UNEXPECTED_TOOL_CALL":
    case "TOO_MANY_TOOL_CALLS":
    case "MISSING_THOUGHT_SIGNATURE":
    case "MALFORMED_RESPONSE":
    case "IMAGE_OTHER":
    case "NO_IMAGE":
    case "OTHER":
    case "FINISH_REASON_UNSPECIFIED":
      return { kind: "cut", why: "incomplete-stream", dropped: calls.length };
    default: {
      // Compile time: every SDK value is handled above. Run time: the server can still send a value
      // newer than this SDK; it is not known to be a finished answer.
      const unknown: never = wire;
      void unknown;
      return { kind: "cut", why: "incomplete-stream", dropped: calls.length };
    }
  }
}
