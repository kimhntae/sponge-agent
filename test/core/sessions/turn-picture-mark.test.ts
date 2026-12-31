/** T-2394 — 사용자 줄에 붙는 사진 표시. Telegram 과 Gateway 가 같은 함수를 쓴다. */
import { describe, expect, it } from "vitest";
import { withFileMark, withPictureMark } from "../../../src/core/sessions/turn-picture-mark.js";

describe("withPictureMark (T-2394)", () => {
  it.each([
    [1, "뭐야?", "[사진 1장] 뭐야?"],
    [1, "", "[사진 1장]"],
    [10, "뭐야?", "[사진 10장] 뭐야?"],
    [10, "", "[사진 10장]"],
  ])("M1 ko %i장 + %j", (count, message, marked) => {
    expect(withPictureMark("ko", count, message)).toBe(marked);
  });

  it.each([
    [1, "what?", "[1 picture] what?"],
    [1, "", "[1 picture]"],
    [2, "what?", "[2 pictures] what?"],
    [2, "", "[2 pictures]"],
  ])("M2 en %i장 + %j", (count, message, marked) => {
    expect(withPictureMark("en", count, message)).toBe(marked);
  });
});

describe("withFileMark (T-2398)", () => {
  it("M1 파일만, 파일과 캡션, 그림 파일과 캡션", () => {
    expect(withFileMark("ko", "")).toBe("[파일 1개]");
    expect(withFileMark("ko", "캡션")).toBe("[파일 1개] 캡션");
    expect(withPictureMark("ko", 1, withFileMark("ko", "캡션"))).toBe("[사진 1장] [파일 1개] 캡션");
    expect(withFileMark("en", "caption")).toBe("[1 file] caption");
  });
});
