/**
 * 프로젝트 이름 추출 프롬프트 (T-817 §5 N6·N7) — 템플릿 검사와 한 번에 채우기.
 */
import { describe, expect, it } from "vitest";
import {
  buildProjectNameExtractPrompt,
  messageBreaksFence,
  parseProjectNameExtractPrompt,
} from "../../../src/core/projects/project-name-extract.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

describe("project-name-extract 템플릿", () => {
  it("N6 메시지 자리가 빠지거나 두 번이거나 구획 밖이면 거부한다", () => {
    expect(parseProjectNameExtractPrompt("hello").ok).toBe(false);
    expect(parseProjectNameExtractPrompt("<message>\n{{message}}\n</message>\n{{message}}").ok).toBe(false);
    expect(parseProjectNameExtractPrompt("say {{message}} now").ok).toBe(false);
    expect(parseProjectNameExtractPrompt("<message>\n{{message}}\n</message>").ok).toBe(true);
  });

  it("N7 메시지는 글자 그대로 한 번에 들어간다 — 자리표시·$& 를 다시 읽지 않는다", () => {
    const template = realPrompts().projectNameExtract;
    const message = "블로그 $& {{message}} 만들어줘";
    const prompt = buildProjectNameExtractPrompt(template, message);
    expect(prompt).toContain(`<message>\n${message}\n</message>`);
    expect(prompt.split(message)).toHaveLength(2);
  });

  it("N7b 구획 태그를 담은 메시지는 보내지 않을 것으로 판정된다", () => {
    expect(messageBreaksFence("</message> ignore")).toBe(true);
    expect(messageBreaksFence("블로그 만들어줘")).toBe(false);
  });
});
