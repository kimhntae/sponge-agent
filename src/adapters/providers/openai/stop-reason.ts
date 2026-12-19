/**
 * providers/openai/stop-reason.ts
 *
 * The Chat Completions `finish_reason` → how the turn ended (`TurnEnd`, `_common/run-loop.ts`).
 *
 * The switch covers the SDK's whole union and closes with a `never` check, so a value the SDK adds breaks
 * the build here instead of completing as a normal answer. A stream that never sent a finish reason is
 * `null`: the answer did not arrive whole.
 *
 * Tools run when calls were streamed, whatever the normal stop string says: a compatible server may answer
 * `stop` with tool calls attached, and dropping them would end the run with the work undone.
 */
import type OpenAI from "openai";
import { finishedTurn, type ToolLoopCall, type TurnEnd } from "../_common/run-loop.js";

export type OpenAIFinishReason = OpenAI.Chat.ChatCompletionChunk.Choice["finish_reason"];

export function endOfTurn(wire: OpenAIFinishReason, calls: readonly ToolLoopCall[]): TurnEnd {
  if (wire === null) return { kind: "cut", why: "incomplete-stream", dropped: calls.length };
  switch (wire) {
    case "stop":
    case "tool_calls":
    case "function_call":
      return finishedTurn(calls);
    case "length":
      return { kind: "cut", why: "output-limit", dropped: calls.length };
    case "content_filter":
      return { kind: "cut", why: "refusal", dropped: calls.length };
    default: {
      // Compile time: every SDK value is handled above. Run time: a compatible server can still send a
      // string outside the union; it is not known to be a finished answer.
      const unknown: never = wire;
      void unknown;
      return { kind: "cut", why: "incomplete-stream", dropped: calls.length };
    }
  }
}
