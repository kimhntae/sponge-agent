import { describe, it, expect } from "vitest";
import { endOfTurn, type OpenAIFinishReason } from "../../../../src/adapters/providers/openai/stop-reason.js";
import type { ToolLoopCall, TurnEnd } from "../../../../src/adapters/providers/_common/run-loop.js";

// T-1226 — Chat Completions finish_reason 전부 → TurnEnd. 표가 SDK union 을 덮어 값이 늘면 이 파일이 컴파일되지 않는다.

const two: ToolLoopCall[] = [
  { id: "a", name: "x", input: {} },
  { id: "b", name: "y", input: {} },
];

type Expect = { none: TurnEnd; some: TurnEnd };
const finished: Expect = { none: { kind: "final" }, some: { kind: "tools", calls: [two[0]!, two[1]!] } };
const cut = (why: "output-limit" | "refusal" | "incomplete-stream"): Expect => ({
  none: { kind: "cut", why, dropped: 0 },
  some: { kind: "cut", why, dropped: 2 },
});

const TABLE = {
  stop: finished, // OA1
  tool_calls: finished, // OA2
  function_call: finished, // OA3
  length: cut("output-limit"), // OA4
  content_filter: cut("refusal"), // OA5
} satisfies Record<NonNullable<OpenAIFinishReason>, Expect>;

describe("openai endOfTurn (T-1226)", () => {
  it.each(Object.entries(TABLE))("OA %s — 호출 0·2", (wire, expected) => {
    expect(endOfTurn(wire as NonNullable<OpenAIFinishReason>, [])).toEqual(expected.none);
    expect(endOfTurn(wire as NonNullable<OpenAIFinishReason>, two)).toEqual(expected.some);
  });

  it("OA6 null → incomplete-stream", () => {
    expect(endOfTurn(null, [])).toEqual(cut("incomplete-stream").none);
    expect(endOfTurn(null, two)).toEqual(cut("incomplete-stream").some);
  });
});
