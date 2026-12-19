import { describe, it, expect } from "vitest";
import { splitTrailingEnter } from "../../../../../src/adapters/channels/cli/input/coalesced-enter.js";

describe("splitTrailingEnter", () => {
  it("글자 + Enter 한 묶음은 글자와 Enter로 가른다", () => {
    expect(splitTrailingEnter("/exit\r")).toEqual({ text: "/exit", enter: true });
    expect(splitTrailingEnter("안녕하세요\r")).toEqual({ text: "안녕하세요", enter: true });
    expect(splitTrailingEnter("t\r")).toEqual({ text: "t", enter: true });
  });

  it("Enter가 없는 묶음은 그대로 둔다", () => {
    expect(splitTrailingEnter("abc")).toEqual({ text: "abc", enter: false });
    expect(splitTrailingEnter("a")).toEqual({ text: "a", enter: false });
    expect(splitTrailingEnter("")).toEqual({ text: "", enter: false });
  });

  it("`\\r` 단독은 대상이 아니다 — Ink가 key.return으로 준다", () => {
    expect(splitTrailingEnter("\r")).toEqual({ text: "\r", enter: false });
  });

  it("중간에 줄바꿈이 있는 여러 줄 붙여넣기는 가르지 않는다", () => {
    expect(splitTrailingEnter("a\rb\r")).toEqual({ text: "a\rb\r", enter: false });
    expect(splitTrailingEnter("a\nb\r")).toEqual({ text: "a\nb\r", enter: false });
    expect(splitTrailingEnter("a\rb")).toEqual({ text: "a\rb", enter: false });
    expect(splitTrailingEnter("a\r\r")).toEqual({ text: "a\r\r", enter: false });
  });

  it("`\\n`으로 끝나는 묶음도 글자와 Enter로 가른다 — 화면 전 cooked 모드 버퍼는 Enter를 `\\n`으로 넘긴다 (T-283)", () => {
    expect(splitTrailingEnter("/help\n")).toEqual({ text: "/help", enter: true });
    expect(splitTrailingEnter("abc\n")).toEqual({ text: "abc", enter: true });
    expect(splitTrailingEnter("안녕\n")).toEqual({ text: "안녕", enter: true });
  });

  it("`\\n`으로 끝나도 앞에 줄바꿈이 있으면 여러 줄 붙여넣기로 두고 가르지 않는다", () => {
    for (const chunk of ["a\nb\n", "a\rb\n", "a\n\n", "a\r\n", "a\n\r"]) {
      expect(splitTrailingEnter(chunk)).toEqual({ text: chunk, enter: false });
    }
  });

  it("`\\n` 단독은 대상이 아니다", () => {
    expect(splitTrailingEnter("\n")).toEqual({ text: "\n", enter: false });
  });
});
