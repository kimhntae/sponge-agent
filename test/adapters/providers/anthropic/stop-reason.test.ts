import { describe, it, expect } from "vitest";
import { endOfTurn, type AnthropicStopReason } from "../../../../src/adapters/providers/anthropic/stop-reason.js";
import type { ToolLoopCall, TurnEnd } from "../../../../src/adapters/providers/_common/run-loop.js";

// T-1226 — Messages API stop_reason 전부 → TurnEnd. 표가 SDK union 을 덮어 값이 늘면 이 파일이 컴파일되지 않는다.

const two: ToolLoopCall[] = [
  { id: "a", name: "x", input: {} },
  { id: "b", name: "y", input: {} },
];

type Expect = { none: TurnEnd; some: TurnEnd };
const finished: Expect = { none: { kind: "final" }, some: { kind: "tools", calls: [two[0]!, two[1]!] } };
const cut = (why: "output-limit" | "context-full" | "refusal" | "incomplete-stream"): Expect => ({
  none: { kind: "cut", why, dropped: 0 },
  some: { kind: "cut", why, dropped: 2 },
});

const TABLE = {
  end_turn: finished, // AN1
  tool_use: finished, // AN2
  stop_sequence: finished, // AN3
  max_tokens: cut("output-limit"), // AN4
  refusal: cut("refusal"), // AN5
  model_context_window_exceeded: cut("context-full"), // T-2057 C16
  pause_turn: cut("incomplete-stream"), // AN6
} satisfies Record<AnthropicStopReason, Expect>;

describe("anthropic endOfTurn (T-1226)", () => {
  it.each(Object.entries(TABLE))("AN %s — 호출 0·2", (wire, expected) => {
    expect(endOfTurn(wire as AnthropicStopReason, [])).toEqual(expected.none);
    expect(endOfTurn(wire as AnthropicStopReason, two)).toEqual(expected.some);
  });

  it("AN9 null → incomplete-stream", () => {
    expect(endOfTurn(null, [])).toEqual(cut("incomplete-stream").none);
    expect(endOfTurn(null, two)).toEqual(cut("incomplete-stream").some);
  });
});
