/**
 * 프로젝트 이름 추출의 답 읽기 (T-817 §5 N1~N5). 모델 답은 외부 입력 — `{ name?: string }` 하나만 받고, 나머지는 전부 none.
 */
import { describe, expect, it } from "vitest";
import { parseProjectNameAnswer } from "../../../src/contracts/projects/project-name.js";

describe("parseProjectNameAnswer", () => {
  it("N1 이름 있는 답은 named — 앞뒤 공백은 잘린다", () => {
    expect(parseProjectNameAnswer('{"name":"블로그"}')).toEqual({ kind: "named", name: "블로그" });
    expect(parseProjectNameAnswer('{"name":"  블로그  "}')).toEqual({ kind: "named", name: "블로그" });
  });

  it("N2 코드 울타리·앞뒤 글이 붙어도 객체를 읽는다", () => {
    expect(parseProjectNameAnswer('```json\n{"name": "crawl"}\n```')).toEqual({ kind: "named", name: "crawl" });
  });

  it("N3 JSON 이 아니거나 객체가 아니면 none", () => {
    for (const reply of ["", "블로그", "not json {", "[1,2]", "{name: 블로그}", "null"]) {
      expect(parseProjectNameAnswer(reply), reply).toEqual({ kind: "none" });
    }
  });

  it("N4 이름이 없거나 비면 none", () => {
    expect(parseProjectNameAnswer("{}")).toEqual({ kind: "none" });
    expect(parseProjectNameAnswer('{"name":""}')).toEqual({ kind: "none" });
    expect(parseProjectNameAnswer('{"name":"   "}')).toEqual({ kind: "none" });
  });

  it("N5 이름이 문자열이 아니면 none", () => {
    expect(parseProjectNameAnswer('{"name":123}')).toEqual({ kind: "none" });
    expect(parseProjectNameAnswer('{"name":null}')).toEqual({ kind: "none" });
  });
});
