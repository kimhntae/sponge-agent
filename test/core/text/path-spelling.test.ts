/**
 * 같은 위치의 다른 표기(`//`·`/./`)를 접는 공용 정리 함수 (T-1277, design §5 A).
 */
import { describe, expect, it } from "vitest";
import { foldPathSpelling } from "../../../src/core/text/path-spelling.js";

const ALL_INPUTS: string[] = [];
function track(input: string): string {
  ALL_INPUTS.push(input);
  return input;
}

describe("foldPathSpelling — 같은 위치의 표기를 하나로 (T-1277)", () => {
  it.each([
    ["a//b", "a/b"],
    ["a///b", "a/b"],
    ["projects//alpha/memory.md", "projects/alpha/memory.md"],
  ])("FS-1 겹친 구분자: %s → %s", (input, expected) => {
    expect(foldPathSpelling(track(input))).toBe(expected);
  });

  it.each([
    ["a/./b", "a/b"],
    ["a/.//./b", "a/b"],
    ["projects/./alpha/x", "projects/alpha/x"],
  ])("FS-2 `/./` 접기: %s → %s", (input, expected) => {
    expect(foldPathSpelling(track(input))).toBe(expected);
  });

  it.each(["a/../b", "a//../b", "a/./../b"])("FS-3 `..` 보존: %s → a/../b", (input) => {
    expect(foldPathSpelling(track(input))).toBe("a/../b");
  });

  it.each([
    ["a/.hidden/b", "a/.hidden/b"],
    ["a/.../b", "a/.../b"],
    ["skills/.approved.json", "skills/.approved.json"],
    ["skills/./.approved.json", "skills/.approved.json"],
  ])("FS-4 점으로 시작하는 이름 보존: %s → %s", (input, expected) => {
    expect(foldPathSpelling(track(input))).toBe(expected);
  });

  it.each([
    ["a\\\\b", "a\\b"],
    ["a/\\b", "a/b"],
    ["a\\.\\b", "a\\b"],
  ])("FS-5 백슬래시·혼합 — 첫 구분자만 남는다: %s → %s", (input, expected) => {
    expect(foldPathSpelling(track(input))).toBe(expected);
  });

  it.each(["a/b/c", "", "/", "./x"])("FS-6 정규 표기는 그대로: %j", (input) => {
    expect(foldPathSpelling(track(input))).toBe(input);
  });

  it("FS-6 멱등 — 위 모든 입력에서 fold(fold(x)) === fold(x)", () => {
    expect(ALL_INPUTS.length).toBeGreaterThan(0);
    for (const input of ALL_INPUTS) {
      const once = foldPathSpelling(input);
      expect(foldPathSpelling(once)).toBe(once);
    }
  });
});
