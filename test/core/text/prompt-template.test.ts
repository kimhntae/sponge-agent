/**
 * 단순 프롬프트 템플릿 파서 — 머리 주석·trim·선언한 자리표시 각 1회·미선언 0회 (run 20261018_prompt-resources §5 PT).
 */
import { describe, expect, it } from "vitest";
import { parsePromptTemplate } from "../../../src/core/text/prompt-template.js";

describe("parsePromptTemplate", () => {
  it("PT-1 맨 앞 주석을 떼고 앞뒤 공백을 자른다", () => {
    expect(parsePromptTemplate("<!-- note\n- x -->\n\n  본문 {{a}}  \n", ["a"])).toEqual({ ok: true, value: { body: "본문 {{a}}" } });
  });

  it("PT-2 주석이 없는 파일도 받는다", () => {
    expect(parsePromptTemplate("\n본문 {{a}}\n", ["a"])).toEqual({ ok: true, value: { body: "본문 {{a}}" } });
  });

  it("PT-3 선언한 자리표시가 없으면 그 이름을 들어 거부한다", () => {
    const result = parsePromptTemplate("{{a}} only", ["a", "b"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("{{b}}");
  });

  it("PT-4 선언한 자리표시가 두 번이면 거부한다", () => {
    const result = parsePromptTemplate("{{a}} and {{a}}", ["a"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("{{a}}");
  });

  it("PT-5 선언하지 않은 자리표시가 있으면 거부한다", () => {
    const result = parsePromptTemplate("{{a}} {{z}}", ["a"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("{{z}}");
  });

  it("PT-6 빈 본문은 거부하고, 같은 입력은 같은 결과다 — 던지지 않는다", () => {
    expect(parsePromptTemplate("<!-- only -->", []).ok).toBe(false);
    expect(parsePromptTemplate("", []).ok).toBe(false);
    const text = "<!-- c -->\nhello {{a}}";
    expect(parsePromptTemplate(text, ["a"])).toEqual(parsePromptTemplate(text, ["a"]));
    expect(() => parsePromptTemplate("{{", ["a"])).not.toThrow();
  });
});
