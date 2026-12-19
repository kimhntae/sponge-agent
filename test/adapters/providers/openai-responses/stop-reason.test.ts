import { describe, expect, it } from "vitest";
import { endOfTurn, type IncompleteReason } from "../../../../src/adapters/providers/openai-responses/stop-reason.js";
import type { ToolLoopCall } from "../../../../src/adapters/providers/_common/run-loop.js";

const calls: ToolLoopCall[] = [{ id: "a", name: "x", input: {} }, { id: "b", name: "y", input: {} }];
// RS-S7: a reason the SDK adds makes this table incomplete and breaks the typecheck.
const WHY = { max_output_tokens: "output-limit", content_filter: "refusal" } as const satisfies Record<IncompleteReason, string>;

describe("Responses API 종료 → TurnEnd (T-2107)", () => {
  it("RS-S1 completed 는 호출이 없으면 final, 있으면 tools(순서 그대로)", () => {
    expect(endOfTurn({ status: "completed" }, [])).toEqual({ kind: "final" });
    expect(endOfTurn({ status: "completed" }, calls)).toEqual({ kind: "tools", calls });
  });

  it.each(Object.entries(WHY))("RS-S2·S3·S7 incomplete %s → cut %s", (reason, why) => {
    const end = { status: "incomplete", reason: reason as IncompleteReason } as const;
    expect(endOfTurn(end, [])).toEqual({ kind: "cut", why, dropped: 0 });
    expect(endOfTurn(end, calls)).toEqual({ kind: "cut", why, dropped: 2 });
  });

  it.each([
    ["RS-S4 모르는 사유", { status: "incomplete", reason: "steered" as IncompleteReason } as const],
    ["RS-S5 사유 없음", { status: "incomplete", reason: undefined } as const],
    ["RS-S6 끝 이벤트 없음", null],
  ])("%s → cut incomplete-stream", (_name, end) => {
    expect(endOfTurn(end, [])).toEqual({ kind: "cut", why: "incomplete-stream", dropped: 0 });
    expect(endOfTurn(end, calls)).toEqual({ kind: "cut", why: "incomplete-stream", dropped: 2 });
  });
});
