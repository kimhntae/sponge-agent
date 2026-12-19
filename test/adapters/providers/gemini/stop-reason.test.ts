import { describe, it, expect } from "vitest";
import { FinishReason } from "@google/generative-ai";
import { endOfTurn, type GeminiFinishReason } from "../../../../src/adapters/providers/gemini/stop-reason.js";
import type { ToolLoopCall, TurnEnd } from "../../../../src/adapters/providers/_common/run-loop.js";

// T-1226 — Gemini finishReason 전부 → TurnEnd. 표가 SDK enum 을 덮어 값이 늘면 이 파일이 컴파일되지 않는다.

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
  STOP: finished, // GE1
  MAX_TOKENS: cut("output-limit"), // GE2
  SAFETY: cut("refusal"), // GE3
  RECITATION: cut("refusal"),
  LANGUAGE: cut("refusal"),
  BLOCKLIST: cut("refusal"),
  PROHIBITED_CONTENT: cut("refusal"),
  SPII: cut("refusal"),
  MALFORMED_FUNCTION_CALL: cut("incomplete-stream"), // GE4
  OTHER: cut("incomplete-stream"),
  FINISH_REASON_UNSPECIFIED: cut("incomplete-stream"),
} satisfies Record<GeminiFinishReason, Expect>;

describe("gemini endOfTurn (T-1226)", () => {
  it.each(Object.entries(TABLE))("GE %s — 호출 0·2", (wire, expected) => {
    expect(endOfTurn(wire as GeminiFinishReason, [])).toEqual(expected.none);
    expect(endOfTurn(wire as GeminiFinishReason, two)).toEqual(expected.some);
  });

  it("GE4 undefined → incomplete-stream", () => {
    expect(endOfTurn(undefined, two)).toEqual(cut("incomplete-stream").some);
  });

  it("GE5 SDK enum 값 전부가 표에 있다", () => {
    expect(Object.values(FinishReason).sort()).toEqual(Object.keys(TABLE).sort());
  });
});
