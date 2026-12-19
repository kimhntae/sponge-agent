/**
 * providers/openai-responses/stop-reason.ts
 *
 * How a Responses API stream ended → how the turn ended (`TurnEnd`, `_common/run-loop.ts`).
 *
 * A failed response never reaches this file: the executor throws it, so failover runs. What is left is a response
 * that completed, one the server cut (`incomplete`, with a reason), and a stream that stopped without saying either
 * (`null`). Only the first is a finished answer. The switch covers the SDK's whole union of reasons and closes with a
 * `never` check, so a reason the SDK adds breaks the build here instead of completing as a normal answer.
 */
import type OpenAI from "openai";
import { finishedTurn, type ToolLoopCall, type TurnEnd } from "../_common/run-loop.js";

export type IncompleteReason = NonNullable<OpenAI.Responses.Response.IncompleteDetails["reason"]>;

/** The closing event of a stream that did not fail. */
export type ResponseEnd =
  | { readonly status: "completed" }
  | { readonly status: "incomplete"; readonly reason: IncompleteReason | undefined };

export function endOfTurn(end: ResponseEnd | null, calls: readonly ToolLoopCall[]): TurnEnd {
  const dropped = calls.length;
  if (end === null) return { kind: "cut", why: "incomplete-stream", dropped };
  if (end.status === "completed") return finishedTurn(calls);
  switch (end.reason) {
    case "max_output_tokens":
      return { kind: "cut", why: "output-limit", dropped };
    case "content_filter":
      return { kind: "cut", why: "refusal", dropped };
    case undefined:
      return { kind: "cut", why: "incomplete-stream", dropped };
    default: {
      // Compile time: every SDK value is handled above. Run time: the server can send a reason newer than the SDK.
      const unknown: never = end.reason;
      void unknown;
      return { kind: "cut", why: "incomplete-stream", dropped };
    }
  }
}

/** The end as one string for the `provider.turn_end` log. */
export function wireOf(end: ResponseEnd | null): string | null {
  if (end === null) return null;
  return end.status === "incomplete" && end.reason !== undefined ? `incomplete:${end.reason}` : end.status;
}
