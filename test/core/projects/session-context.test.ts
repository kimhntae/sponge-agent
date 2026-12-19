import { describe, it, expect } from "vitest";
import {
  normalizeContextKey,
  sessionContextSize,
  setSessionContextEntry,
  renderSessionContext,
  SESSION_CONTEXT_BUDGET_CHARS,
} from "../../../src/core/projects/session-context.js";

describe("normalizeContextKey", () => {
  it("소문자 영숫자·하이픈·언더스코어로 정규화한다", () => {
    expect(normalizeContextKey("Ticket-ID")).toBe("ticket-id");
    expect(normalizeContextKey("my_key")).toBe("my_key");
  });

  it("태그 속성을 깨뜨릴 문자를 제거한다", () => {
    expect(normalizeContextKey('a"b<c>d')).toBe("abcd");
  });

  it("정규화 후 비면 무효", () => {
    expect(normalizeContextKey("!!!")).toBeUndefined();
    expect(normalizeContextKey("   ")).toBeUndefined();
  });

  it("너무 긴 키는 무효", () => {
    expect(normalizeContextKey("a".repeat(41))).toBeUndefined();
    expect(normalizeContextKey("a".repeat(40))).toBe("a".repeat(40));
  });
});

describe("setSessionContextEntry", () => {
  it("항목을 추가한다", () => {
    const r = setSessionContextEntry([], "ticket", "PROJ-123");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.entries).toEqual([{ key: "ticket", value: "PROJ-123" }]);
  });

  it("같은 키는 덮어쓴다", () => {
    const first = setSessionContextEntry([], "ticket", "A");
    if (!first.ok) throw new Error("setup");
    const second = setSessionContextEntry(first.entries, "ticket", "B");
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.entries).toEqual([{ key: "ticket", value: "B" }]);
  });

  it("입력 배열을 변형하지 않는다 (순수)", () => {
    const entries = [{ key: "a", value: "1" }];
    const snapshot = JSON.parse(JSON.stringify(entries));
    setSessionContextEntry(entries, "b", "2");
    expect(entries).toEqual(snapshot);
  });

  it("무효한 키를 거부한다", () => {
    const r = setSessionContextEntry([], "!!!", "v");
    expect(r).toMatchObject({ ok: false, reason: "invalid_key" });
  });

  it("빈 값을 거부한다", () => {
    expect(setSessionContextEntry([], "k", "   ")).toMatchObject({ ok: false, reason: "empty_value" });
  });

  /** 조용한 절단은 사용자가 넣은 줄 아는 값을 소리 없이 없앤다 — 거부하고 사유를 준다. */
  it("★ 예산 초과 시 자르지 않고 거부한다", () => {
    const r = setSessionContextEntry([], "k", "x".repeat(SESSION_CONTEXT_BUDGET_CHARS + 1));
    expect(r).toMatchObject({ ok: false, reason: "budget_exceeded" });
    // 문장은 핸들러가 만든다(`context-handlers.test.ts`) — 여기서는 문장에 들어갈 값을 본다.
    expect(r).toEqual({
      ok: false,
      reason: "budget_exceeded",
      budgetChars: SESSION_CONTEXT_BUDGET_CHARS,
      size: SESSION_CONTEXT_BUDGET_CHARS + 2,
    });
  });

  it("기존 값을 줄이는 수정은 예산 때문에 막히지 않는다", () => {
    const big = setSessionContextEntry([], "k", "x".repeat(SESSION_CONTEXT_BUDGET_CHARS - 10));
    if (!big.ok) throw new Error("setup");
    const smaller = setSessionContextEntry(big.entries, "k", "short");
    expect(smaller.ok).toBe(true);
  });
});

describe("sessionContextSize", () => {
  it("키와 값을 모두 센다 (둘 다 프롬프트에 실린다)", () => {
    expect(sessionContextSize([{ key: "ab", value: "cde" }])).toBe(5);
  });

  it("빈 목록은 0", () => {
    expect(sessionContextSize([])).toBe(0);
  });
});

describe("renderSessionContext", () => {
  it("<context name=...> 블록으로 렌더한다", () => {
    const out = renderSessionContext([{ key: "ticket", value: "PROJ-123" }]);
    expect(out).toBe('<context name="ticket">\nPROJ-123\n</context>');
  });

  it("여러 항목을 줄바꿈으로 잇는다", () => {
    const out = renderSessionContext([
      { key: "a", value: "1" },
      { key: "b", value: "2" },
    ]);
    expect(out).toContain('name="a"');
    expect(out).toContain('name="b"');
  });

  /** 빈 블록을 만들면 그만큼이 매 run 낭비된다. */
  it("항목이 없으면 undefined (빈 블록을 만들지 않는다)", () => {
    expect(renderSessionContext([])).toBeUndefined();
  });
});
