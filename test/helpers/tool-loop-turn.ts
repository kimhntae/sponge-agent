import { finishedTurn, type ToolLoopCall, type ToolLoopTurn } from "../../src/adapters/providers/_common/run-loop.js";

/**
 * A fake model turn written as "text + the calls it streamed + why it was cut, if it was", turned into the
 * loop's closed `TurnEnd` the way the providers' `endOfTurn` does for a normal stop: calls → `tools`, none →
 * `final`, a cut reason → `cut` dropping every call. Keeps the loop tests readable as scenarios.
 */
export type TurnSpec = {
  text: string;
  toolCalls: ToolLoopCall[];
  cutOff?: "output-limit" | "refusal" | "incomplete-stream";
  usage?: ToolLoopTurn["usage"];
  wire?: string | null;
};

export function turnOf(spec: TurnSpec): ToolLoopTurn {
  return {
    text: spec.text,
    end:
      spec.cutOff !== undefined
        ? { kind: "cut", why: spec.cutOff, dropped: spec.toolCalls.length }
        : finishedTurn(spec.toolCalls),
    wire: spec.wire ?? null,
    ...(spec.usage ? { usage: spec.usage } : {}),
  };
}
