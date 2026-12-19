/**
 * providers/gemini/stop-reason.ts
 *
 * Gemini's `finishReason` → how the turn ended (`TurnEnd`, `_common/run-loop.ts`).
 *
 * The switch covers the SDK's whole `FinishReason` enum and closes with a `never` check, so a value the SDK
 * adds breaks the build here instead of completing as a normal answer.
 *   - The content-blocking stops (safety, recitation, unsupported language, blocklist, prohibited content,
 *     personal data) are a refusal: the model did not answer this request.
 *   - A malformed function call, `OTHER`, an unspecified reason or none at all says nothing about the answer
 *     being finished, so the answer is reported as incomplete.
 */
import type { FinishReason } from "@google/generative-ai";
import { finishedTurn, type ToolLoopCall, type TurnEnd } from "../_common/run-loop.js";

/**
 * The enum's values as a string union — the same closed list, matched by value, so this module needs only
 * the SDK's type and not its runtime enum object.
 */
export type GeminiFinishReason = `${FinishReason}`;

export function endOfTurn(wire: GeminiFinishReason | undefined, calls: readonly ToolLoopCall[]): TurnEnd {
  if (wire === undefined) return { kind: "cut", why: "incomplete-stream", dropped: calls.length };
  switch (wire) {
    case "STOP":
      return finishedTurn(calls);
    case "MAX_TOKENS":
      return { kind: "cut", why: "output-limit", dropped: calls.length };
    case "SAFETY":
    case "RECITATION":
    case "LANGUAGE":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return { kind: "cut", why: "refusal", dropped: calls.length };
    case "MALFORMED_FUNCTION_CALL":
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
