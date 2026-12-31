import { describe, it, expect } from "vitest";
import { parseRunCompletedData } from "../../../src/contracts/gateway/payloads.js";

/**
 * TC-01 — run.completed payload 경계 검증.
 *
 * 가장 중요한 케이스는 TC-01-1이다. 이 스키마가 실제 emit 형태와 어긋나면 파싱이
 * undefined를 돌려주고, fallback 표시가 안 되는 데 그치지 않고 **토큰 카운터가 조용히
 * 멈춘다**(04_test_plan.md R1). 따라서 추측한 형태가 아니라 run-lifecycle.ts의
 * complete()가 실제로 emit하는 객체를 그대로 쓴다.
 */

/** `src/app/agent/run-lifecycle.ts` complete()의 emit 형태 (:184-191) */
const REAL_EMIT_SHAPE = {
  phase: "complete",
  attempt: 1,
  model: "cc-claude-sonnet-5",
  sessionTotalInput: 100,
  sessionTotalOutput: 50,
  contextOccupiedTokens: 0,
};

describe("parseRunCompletedData — 정상 입력", () => {
  it("TC-01-1: run-lifecycle이 실제로 emit하는 형태를 그대로 통과시킨다", () => {
    expect(parseRunCompletedData(REAL_EMIT_SHAPE)).toEqual(REAL_EMIT_SHAPE);
  });

  it("TC-01-2: contextOccupiedTokens는 선택 필드다", () => {
    const { contextOccupiedTokens: _omitted, ...withoutOptional } = REAL_EMIT_SHAPE;
    expect(parseRunCompletedData(withoutOptional)).toEqual(withoutOptional);
  });

  it("TC-01-3: 서버가 필드를 추가해도 통과한다 (전방 호환)", () => {
    const extended = { ...REAL_EMIT_SHAPE, newServerField: "future" };
    expect(parseRunCompletedData(extended)).toEqual(extended);
  });

  it("C1 대체 모델이 답한 run 의 substituted 를 그대로 읽고, 칸이 없는 옛 형태도 통과한다 (T-2408)", () => {
    expect(parseRunCompletedData({ ...REAL_EMIT_SHAPE, substituted: true })?.substituted).toBe(true);
    const old = parseRunCompletedData(REAL_EMIT_SHAPE);
    expect(old).toBeDefined();
    expect(old).not.toHaveProperty("substituted");
  });

  it("fallback이 있었던 run(attempt >= 2)도 정상 파싱된다", () => {
    const fallback = { ...REAL_EMIT_SHAPE, attempt: 3, model: "gpt-5" };
    expect(parseRunCompletedData(fallback)?.attempt).toBe(3);
  });
});

describe("parseRunCompletedData — 거부", () => {
  it("TC-01-4: phase가 complete가 아니면 거부한다", () => {
    expect(parseRunCompletedData({ ...REAL_EMIT_SHAPE, phase: "started" })).toBeUndefined();
  });

  it.each([
    ["attempt: 0", { attempt: 0 }],
    ["attempt: 1.5 (정수 아님)", { attempt: 1.5 }],
    ['attempt: "1" (문자열)', { attempt: "1" }],
  ])("TC-01-5: %s 은 거부한다", (_label, override) => {
    expect(parseRunCompletedData({ ...REAL_EMIT_SHAPE, ...override })).toBeUndefined();
  });

  it("TC-01-6: 빈 model은 거부한다", () => {
    expect(parseRunCompletedData({ ...REAL_EMIT_SHAPE, model: "" })).toBeUndefined();
  });

  it("TC-01-7: model 필드가 없으면 거부한다", () => {
    const { model: _omitted, ...withoutModel } = REAL_EMIT_SHAPE;
    expect(parseRunCompletedData(withoutModel)).toBeUndefined();
  });
});

describe("parseRunCompletedData — fail-soft", () => {
  it.each([
    ["undefined", undefined],
    ["null", null],
    ["문자열", "run.completed"],
    ["배열", []],
    ["숫자", 42],
    ["빈 객체", {}],
  ])("TC-01-8: %s 를 받아도 던지지 않고 undefined를 돌려준다", (_label, input) => {
    expect(() => parseRunCompletedData(input)).not.toThrow();
    expect(parseRunCompletedData(input)).toBeUndefined();
  });
});
