/**
 * providers/anthropic/stop-reason.ts
 *
 * The Messages API's stop reason → how the turn ended (`TurnEnd`, `_common/run-loop.ts`).
 *
 * The switch covers `AnthropicStopReason` (the SDK's whole union and what it lacks) and closes with a `never` check,
 * so a value the SDK adds breaks the build here instead of completing as a normal answer. A stream that ended
 * without a `message_delta` stop reason is `null`: the answer did not arrive whole.
 *
 * `pause_turn` is for server-side tools, which sponge does not send; if it ever arrives the answer was
 * paused, not finished, so it is reported as incomplete rather than as a whole answer.
 */
import { finishedTurn, type ToolLoopCall, type TurnEnd } from "../_common/run-loop.js";
import type { AnthropicStopReason } from "./types.js";

export type { AnthropicStopReason };

export function endOfTurn(wire: AnthropicStopReason | null, calls: readonly ToolLoopCall[]): TurnEnd {
  if (wire === null) return { kind: "cut", why: "incomplete-stream", dropped: calls.length };
  switch (wire) {
    case "end_turn":
    case "tool_use":
    case "stop_sequence":
      return finishedTurn(calls);
    case "max_tokens":
      return { kind: "cut", why: "output-limit", dropped: calls.length };
    case "model_context_window_exceeded":
      return { kind: "cut", why: "context-full", dropped: calls.length };
    case "refusal":
      return { kind: "cut", why: "refusal", dropped: calls.length };
    case "pause_turn":
      return { kind: "cut", why: "incomplete-stream", dropped: calls.length };
    default: {
      // Compile time: every SDK value is handled above. Run time: a compatible server can still send a
      // string outside the union; it is not known to be a finished answer.
      const unknown: never = wire;
      void unknown;
      return { kind: "cut", why: "incomplete-stream", dropped: calls.length };
    }
  }
}
