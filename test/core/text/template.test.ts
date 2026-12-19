import { describe, expect, it } from "vitest";
import { fillTemplate, templatePlaceholders } from "../../../src/core/text/template.js";

describe("fillTemplate — {{name}} 자리표시 하나 (run 20261018_locale-resources)", () => {
  it("LR-05 자리표시를 값으로 채운다", () => {
    expect(fillTemplate("{{a}} 실패", { a: "모델" })).toBe("모델 실패");
    expect(fillTemplate("n={{n}}", { n: 3 })).toBe("n=3");
  });

  it("LR-06 값의 $&·$1·$$ 는 글자 그대로", () => {
    expect(fillTemplate("[{{a}}]", { a: "$& $1 $$" })).toBe("[$& $1 $$]");
  });

  it("LR-07 값에 든 {{b}} 는 다시 치환되지 않는다", () => {
    expect(fillTemplate("{{a}}/{{b}}", { a: "{{b}}", b: "x" })).toBe("{{b}}/x");
  });

  it("LR-08 같은 자리표시가 두 번이면 둘 다 채운다", () => {
    expect(fillTemplate("{{a}}-{{a}}", { a: "z" })).toBe("z-z");
  });

  it("LR-09 값이 없는 자리표시는 throw — 조용히 {{x}} 를 남기지 않는다", () => {
    expect(() => fillTemplate("hi {{who}}", {})).toThrow(/\{\{who\}\}/);
  });

  it("LR-10 자리표시가 없으면 입력 그대로", () => {
    const text = "그대로 {단일 중괄호} 와 {{ 공백 }}";
    expect(fillTemplate(text, {})).toBe(text);
  });

  it("templatePlaceholders 는 이름을 처음 나온 순서로 한 번씩", () => {
    expect(templatePlaceholders("{{b}} {{a}} {{b}}")).toEqual(["b", "a"]);
    expect(templatePlaceholders("none")).toEqual([]);
  });
});
