import { describe, expect, it } from "vitest";
import { renderProjectKickoff } from "../../../src/core/projects/kickoff.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

// T-162 — 새 프로젝트의 첫 실행 메시지. 문구 원본은 prompts/project-kickoff.md.
describe("renderProjectKickoff (T-162)", () => {
  const kickoff = renderProjectKickoff(realPrompts().projectKickoff, "crawl");

  it("K2 그 프로젝트 이름을 담고 자리표시자가 남지 않는다", () => {
    expect(kickoff).toContain("crawl");
    expect(kickoff).not.toContain("{{");
  });

  it("K2 초안 다섯 항목을 모두 말한다 — 폴더 구조(STRUCTURE)는 초안 항목이 아니다", () => {
    for (const slot of ["Identity", "Tone", "Always", "Never", "todo"]) {
      expect(kickoff).toContain(slot);
    }
    expect(kickoff).not.toMatch(/STRUCTURE/);
  });

  it("K2 모델에게 가는 지시라 영어로 쓴다", () => {
    expect(kickoff).not.toMatch(/[가-힣]/);
  });
});
