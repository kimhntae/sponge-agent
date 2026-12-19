import { describe, expect, it } from "vitest";
import {
  CompactionFailureError,
  isContextOverflowError,
} from "../../../src/core/compaction/overflow.js";
import { ContextOverflowError } from "../../../src/contracts/compaction/context-overflow.js";

describe("컨텍스트 오버플로우 오류 여부 확인", () => {
  it("Error 아닌 값 → false 반환", () => {
    expect(isContextOverflowError("context length exceeded")).toBe(false);
    expect(isContextOverflowError(null)).toBe(false);
    expect(isContextOverflowError(42)).toBe(false);
  });

  it("'context length' 메시지 감지", () => {
    expect(isContextOverflowError(new Error("context length exceeded"))).toBe(true);
  });

  it("'context_length_exceeded' 메시지 감지", () => {
    expect(isContextOverflowError(new Error("context_length_exceeded"))).toBe(true);
  });

  it("'context window' 메시지 감지", () => {
    expect(isContextOverflowError(new Error("context window is full"))).toBe(true);
  });

  it("'too many tokens' 메시지 감지", () => {
    expect(isContextOverflowError(new Error("too many tokens in prompt"))).toBe(true);
  });

  it("'prompt is too long' 메시지 감지", () => {
    expect(isContextOverflowError(new Error("prompt is too long"))).toBe(true);
  });

  it("대소문자 구분 없음", () => {
    expect(isContextOverflowError(new Error("Context Length Exceeded"))).toBe(true);
  });

  it("무관한 에러 → false 반환", () => {
    expect(isContextOverflowError(new Error("network timeout"))).toBe(false);
    expect(isContextOverflowError(new Error("billing quota exceeded"))).toBe(false);
  });
});

describe("CompactionFailureError", () => {
  it("올바른 name 속성", () => {
    const err = new CompactionFailureError("failed");
    expect(err.name).toBe("CompactionFailureError");
    expect(err.message).toBe("failed");
  });

  it("cause 저장", () => {
    const cause = new Error("root cause");
    const err = new CompactionFailureError("failed", cause);
    expect(err.cause).toBe(cause);
  });

  it("C7 cause 를 주지 않으면 cause 는 undefined", () => {
    expect(new CompactionFailureError("failed").cause).toBeUndefined();
  });

  it("C8 cause 는 내장 Error.cause 처럼 열거되지 않는다", () => {
    const err = new CompactionFailureError("failed", new Error("root"));
    expect(Object.keys(err)).not.toContain("cause");
  });
});

// T-1517 — the thrown type comes before any message text; vendor wording stays in the provider layer.
describe("isContextOverflowError — 타입이 먼저 (T-1517)", () => {
  const GEMINI_MESSAGE =
    "[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com: [400 Bad Request] " +
    "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).";

  it("C2 공통 목록에 없는 Gemini 문구라도 ContextOverflowError 면 true", () => {
    expect(isContextOverflowError(new ContextOverflowError(GEMINI_MESSAGE))).toBe(true);
  });

  it("C3 문구 신호가 전혀 없어도 ContextOverflowError 면 true", () => {
    expect(isContextOverflowError(new ContextOverflowError("unrelated"))).toBe(true);
  });

  it("C3b 같은 Gemini 문구를 감싸지 않은 평범한 Error 는 false — 업체 문구는 core 목록에 없다", () => {
    expect(isContextOverflowError(new Error(GEMINI_MESSAGE))).toBe(false);
  });

  it("C9d status 429 + 공통 문구 'too many tokens' 는 true — classifyError 와 같은 답", () => {
    expect(isContextOverflowError(Object.assign(new Error("too many tokens in request"), { status: 429 }))).toBe(true);
  });
});
