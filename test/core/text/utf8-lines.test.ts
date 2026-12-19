import { describe, expect, it } from "vitest";
import { Utf8Lines } from "../../../src/core/text/utf8-lines.js";

// T-2106 — 자식 프로세스의 출력은 아무 바이트에서나 잘려 온다. 글자가 잘려도 깨지지 않고, 줄은 줄바꿈에서만 나뉜다.

/** 자리마다 새 인스턴스로 두 조각에 나눠 넣는다. 문자열이 아니라 바이트를 자른다. */
function splitEverywhere(text: string): Array<{ at: number; lines: string[]; rest: string }> {
  const bytes = Buffer.from(text, "utf8");
  return Array.from({ length: bytes.length + 1 }, (_, at) => {
    const reader = new Utf8Lines();
    const lines = [...reader.push(bytes.subarray(0, at)), ...reader.push(bytes.subarray(at))];
    return { at, lines, rest: reader.end() };
  });
}

describe("Utf8Lines (T-2106)", () => {
  it("U1 어느 바이트에서 둘로 나뉘어도 줄이 원문과 같다", () => {
    for (const { at, lines, rest } of splitEverywhere("한글🧽é\n둘째 줄\n")) {
      expect({ at, lines, rest }).toEqual({ at, lines: ["한글🧽é", "둘째 줄"], rest: "" });
    }
  });

  it("U2 한 바이트씩 와도 같다", () => {
    const reader = new Utf8Lines();
    const lines = [...Buffer.from("한글🧽é\n둘째 줄\n", "utf8")].flatMap((byte) => reader.push(Buffer.from([byte])));
    expect(lines).toEqual(["한글🧽é", "둘째 줄"]);
    expect(reader.end()).toBe("");
  });

  it("U3 줄바꿈 없이 끝난 글은 어디서 나뉘어도 end 가 원문대로 준다", () => {
    for (const { at, lines, rest } of splitEverywhere("끝🧽")) {
      expect({ at, lines, rest }).toEqual({ at, lines: [], rest: "끝🧽" });
    }
  });

  it("U4 한 조각의 여러 줄을 빈 줄까지 순서대로 준다", () => {
    const reader = new Utf8Lines();
    expect(reader.push(Buffer.from("a\n\nb\nc"))).toEqual(["a", "", "b"]);
    expect(reader.end()).toBe("c");
  });

  it("U5 여러 조각에 걸친 줄을 한 줄로 잇는다", () => {
    const reader = new Utf8Lines();
    expect(reader.push(Buffer.from("a"))).toEqual([]);
    expect(reader.push(Buffer.from("b\nc"))).toEqual(["ab"]);
    expect(reader.push(Buffer.from("\n"))).toEqual(["c"]);
    expect(reader.end()).toBe("");
  });

  it("U6 빈 조각과 아무것도 없는 끝은 아무것도 만들지 않는다", () => {
    const reader = new Utf8Lines();
    expect(reader.push(Buffer.alloc(0))).toEqual([]);
    expect(reader.end()).toBe("");
  });

  it("U7 글자가 완성되지 않은 채 끝나면 그 자리를 U+FFFD 로 보인다", () => {
    const reader = new Utf8Lines();
    reader.push(Buffer.from("가", "utf8").subarray(0, 2));
    expect(reader.end()).toContain("\uFFFD");
  });

  it("U8 end 를 다시 부르면 빈 글이다", () => {
    const reader = new Utf8Lines();
    reader.push(Buffer.from("남은", "utf8"));
    expect(reader.end()).toBe("남은");
    expect(reader.end()).toBe("");
  });
});
