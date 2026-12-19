// T-554 G10 — 이름을 정규식에 문자 그대로 넣는 escapeRegExp 는 core/text 한 곳.
import { describe, expect, it } from "vitest";
import { escapeRegExp } from "../../../src/core/text/escape-regexp.js";

describe("escapeRegExp", () => {
  it("T17 메타문자 .*+?^${}()|[]\\ 가 모두 이스케이프되어 원문과만 맞는다", () => {
    const s = ".*+?^${}()|[]\\";
    const re = new RegExp(`^${escapeRegExp(s)}$`);
    expect(re.test(s)).toBe(true);
    expect(new RegExp(escapeRegExp(s)).test(s)).toBe(true);
    for (const ch of s) expect(escapeRegExp(ch), ch).toBe(`\\${ch}`);
  });

  it("T17 점은 아무 문자가 아니다 — MEMORY.md 가 MEMORYxmd 와 맞지 않는다", () => {
    const re = new RegExp(`^${escapeRegExp("MEMORY.md")}$`);
    expect(re.test("MEMORY.md")).toBe(true);
    expect(re.test("MEMORYxmd")).toBe(false);
  });

  it("T17 메타문자가 없으면 그대로", () => {
    expect(escapeRegExp("daily-logs")).toBe("daily-logs");
  });
});
