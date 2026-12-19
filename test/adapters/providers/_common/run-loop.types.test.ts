import { describe, it } from "vitest";
import type { ToolLoopTurn, TurnEnd } from "../../../../src/adapters/providers/_common/run-loop.js";

// T-1226 — 닫힌 턴 끝은 불가능한 조합을 타입으로 막는다(검사는 typecheck:test 가 한다).

describe("TurnEnd 타입 (T-1226)", () => {
  it("T1 빈 tools · T2 cut 의 turn-limit/empty · T3 옛 모양은 컴파일되지 않는다", () => {
    // @ts-expect-error — tools 는 호출이 하나 이상
    const t1: TurnEnd = { kind: "tools", calls: [] };
    // @ts-expect-error — turn-limit 은 루프만 정한다
    const t2a: TurnEnd = { kind: "cut", why: "turn-limit", dropped: 0 };
    // @ts-expect-error — empty 는 루프만 정한다
    const t2b: TurnEnd = { kind: "cut", why: "empty", dropped: 0 };
    // @ts-expect-error — toolCalls·cutOff 필드는 없어졌다
    const t3: ToolLoopTurn = { text: "", wire: null, end: { kind: "final" }, toolCalls: [], cutOff: "refusal" };
    void [t1, t2a, t2b, t3];
  });
});
