import { describe, expect, it } from "vitest";
import { lastTextOf } from "../../../src/core/text/last-turn-excerpt.js";

describe("lastTextOf — 답에서 마지막 글만 (T-2002)", () => {
  it.each([
    ["L1 자리가 없으면 글 전체", "A\n\nB", undefined, "A\n\nB"],
    ["L1 빈 글", "", undefined, ""],
    ["L2 자리부터 끝까지", "A\n\nB", 3, "B"],
    ["L2 자리 0 은 전체", "A\n\nB", 0, "A\n\nB"],
    ["L3 마지막 글 안의 빈 줄로 다시 자르지 않는다", "A\n\nB\n\nC", 3, "B\n\nC"],
  ])("%s", (_name, text, start, expected) => {
    expect(lastTextOf(text, start)).toBe(expected);
  });
});
