/**
 * T-1201 — 사용자 글에서 없어진 도구 이름을 줄 단위로 찾는다. 이름 전체만 — 다른 이름의 일부는 걸리지 않는다.
 */
import { describe, expect, it } from "vitest";
import { findRetiredToolMentions } from "../../../src/core/tools/retired-tool-mentions.js";

const find = (text: string) => findRetiredToolMentions(text, ["skill_run"]);

describe("T-1201 findRetiredToolMentions", () => {
  it("C3 단독 이름은 1줄로 걸린다", () => {
    expect(find("run skill_run now")).toEqual([{ line: 1, name: "skill_run" }]);
  });

  it("C4 MCP 접두·백틱·괄호·마침표 경계는 걸린다", () => {
    for (const text of ["mcp__sponge__skill_run", "`skill_run`", "(skill_run)", "use skill_run."]) {
      expect(find(text), text).toEqual([{ line: 1, name: "skill_run" }]);
    }
  });

  it("C5 뒤에 이름 문자가 붙으면 다른 이름이다", () => {
    for (const text of ["skill_runner", "skill_run_v2", "skill_run2"]) expect(find(text), text).toEqual([]);
  });

  it("C6 앞에 영숫자가 붙으면 다른 이름이다", () => {
    for (const text of ["xskill_run", "2skill_run"]) expect(find(text), text).toEqual([]);
  });

  it("C7 여러 줄(CRLF 포함) — 줄 번호가 맞고 한 줄의 두 번은 한 건, 빈 글은 없음", () => {
    const text = "clean\r\nstill clean\r\ncall skill_run\nnothing\nskill_run then skill_run again";
    expect(find(text)).toEqual([
      { line: 3, name: "skill_run" },
      { line: 5, name: "skill_run" },
    ]);
    expect(find("")).toEqual([]);
  });

  it("이름이 식별자가 아니면 정규식으로 쓰지 않고 던진다", () => {
    expect(() => findRetiredToolMentions("x", ["a.b"])).toThrow(/identifier/);
  });
});
