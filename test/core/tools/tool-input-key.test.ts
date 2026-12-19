/**
 * T-1933 — 도구 입력의 비교 키(`stableKey`). claudecode 에서 MCP 서버와 CLI 스트림이 같은 호출을 이름·입력으로
 * 맞출 때 쓴다(크론 사전 점검의 거부 짝 맞추기와 runtime 의 기록 줄이 한 벌을 쓴다).
 */
import { describe, it, expect } from "vitest";
import { stableKey } from "../../../src/core/tools/tool-input-key.js";

describe("stableKey (T-1933)", () => {
  it("F11 키 순서만 다르면(중첩 포함) 같은 키", () => {
    expect(stableKey({ b: 1, a: { d: 2, c: 3 } })).toBe(stableKey({ a: { c: 3, d: 2 }, b: 1 }));
  });

  it("F11 값이 하나 다르면 다른 키", () => {
    expect(stableKey({ a: 1, b: 2 })).not.toBe(stableKey({ a: 1, b: 3 }));
  });

  it("F11 배열 순서가 다르면 다른 키", () => {
    expect(stableKey({ a: [1, 2] })).not.toBe(stableKey({ a: [2, 1] }));
  });

  it("F11 undefined · 빈 객체도 예외 없이 키를 낸다", () => {
    expect(() => stableKey(undefined)).not.toThrow();
    expect(typeof stableKey(undefined)).toBe("string");
    expect(stableKey({})).toBe("{}");
  });

  it("F11 같은 입력에 두 번 부르면 같은 문자열 (결정적)", () => {
    const input = { path: "a", nested: { z: [1, { y: 2, x: 1 }] } };
    expect(stableKey(input)).toBe(stableKey(input));
  });
});
