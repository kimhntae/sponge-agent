import { describe, it, expect } from "vitest";
import { parseToolCallInput } from "../../src/contracts/execution.js";

// ---------------------------------------------------------------------------
// parseToolCallInput — 모델이 만든 툴 인자는 외부 입력이다.
//
// 네 provider executor가 같은 것을 제각각 다뤘다: openai만 파싱 실패를 잡아 폴백+경고,
// anthropic·gemini는 `as Record<string, unknown>` 맹목 단언, claudecode는 검증 없이 통과.
// 단언은 검증이 아니다 — 배열이나 문자열이 와도 컴파일러만 속고 실패는 도구 안에서
// 터져 원인에서 멀어진다.
// ---------------------------------------------------------------------------
describe("parseToolCallInput", () => {
  it("객체는 통과시킨다", () => {
    const r = parseToolCallInput({ path: "/tmp/a", limit: 3 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.input).toEqual({ path: "/tmp/a", limit: 3 });
  });

  it("빈 객체도 통과시킨다 (인자 없는 도구)", () => {
    const r = parseToolCallInput({});
    expect(r.ok).toBe(true);
  });

  // typeof [] === "object"라 얕은 체크만으로는 통과한다. 도구는 이름 있는 필드를 꺼내므로
  // 배열은 언제나 오류다.
  it("배열은 거부한다", () => {
    const r = parseToolCallInput([1, 2, 3]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("array");
  });

  it("null·undefined를 거부한다", () => {
    expect(parseToolCallInput(null).ok).toBe(false);
    expect(parseToolCallInput(undefined).ok).toBe(false);
  });

  it("원시값을 거부하고 타입을 사유에 담는다", () => {
    const r = parseToolCallInput("just a string");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("string");

    const n = parseToolCallInput(42);
    expect(n.ok).toBe(false);
    if (!n.ok) expect(n.reason).toContain("number");
  });

  // G3 — 던지지 않는다. 인자 하나가 run 전체를 죽이면 모델이 고칠 기회를 잃는다.
  it("어떤 입력에도 던지지 않는다", () => {
    for (const v of [null, undefined, 0, "", [], {}, NaN, Symbol("s"), () => {}]) {
      expect(() => parseToolCallInput(v)).not.toThrow();
    }
  });
});
