import { describe, it, expect } from "vitest";
import { bashCommandOf } from "../../../src/core/tools/bash-command.js";

describe("bashCommandOf — bash 명령 추출 한 곳 (T-554 D8·T11)", () => {
  it("T11 bash 의 command 문자열만 꺼낸다", () => {
    expect(bashCommandOf("bash", { command: "ls" })).toBe("ls");
  });

  it("T11 다른 도구 이름이면 명령 없음", () => {
    expect(bashCommandOf("skill_run", { command: "ls" })).toBeUndefined();
    expect(bashCommandOf("mcp__sponge__bash", { command: "ls" })).toBeUndefined();
  });

  it("T11 command 가 없거나 문자열이 아니면 명령 없음", () => {
    expect(bashCommandOf("bash", {})).toBeUndefined();
    expect(bashCommandOf("bash", { command: 1 })).toBeUndefined();
    expect(bashCommandOf("bash", { command: null })).toBeUndefined();
  });

  it("T11 input 이 객체가 아니면 명령 없음 (null·undefined·문자열)", () => {
    expect(bashCommandOf("bash", null)).toBeUndefined();
    expect(bashCommandOf("bash", undefined)).toBeUndefined();
    expect(bashCommandOf("bash", "ls")).toBeUndefined();
  });

  it("T11 input 이 배열이면 명령 없음", () => {
    expect(bashCommandOf("bash", ["ls"])).toBeUndefined();
  });

  // Moved from tool-executor.test.ts (T-154 X1) when the function left the adapter — same cases, same expectations.
  it("X1 bash 의 command 문자열만 꺼내고 그 밖은 명령 없음이다", () => {
    expect(bashCommandOf("bash", { command: "ls" })).toBe("ls");
    expect(bashCommandOf("bash", {})).toBeUndefined();
    expect(bashCommandOf("bash", { command: 1 })).toBeUndefined();
    expect(bashCommandOf("bash", undefined)).toBeUndefined();
    expect(bashCommandOf("skill_run", { command: "ls" })).toBeUndefined();
  });
});
