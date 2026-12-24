import { describe, expect, it } from "vitest";
import { PROJECT_KICKOFF_OPENING, isProjectKickoff, renderProjectKickoff } from "../../../src/core/projects/kickoff.js";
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

// T-2176 — 기록에 남은 시작 지시문을 첫머리로 알아본다. 프롬프트 문구를 고쳐 첫머리가 어긋나면 P-1 이 잡는다.
describe("isProjectKickoff (T-2176)", () => {
  const render = (name: string): string => renderProjectKickoff(realPrompts().projectKickoff, name);

  it("P-1 배포하는 프롬프트는 고정 첫머리로 시작한다", () => {
    expect(render("crawl").startsWith(PROJECT_KICKOFF_OPENING)).toBe(true);
    expect(isProjectKickoff(render("crawl"))).toBe(true);
  });

  it.each(["한글 이름", 'say "hi"', "긴".repeat(100)])("P-2 이름과 상관없이 알아본다: %s", (name) => {
    expect(isProjectKickoff(render(name))).toBe(true);
  });

  it("P-3 앞의 공백·줄바꿈은 건너뛴다", () => {
    expect(isProjectKickoff(`\n  ${render("crawl")}`)).toBe(true);
  });

  it.each(["", "[sponge] 이게 뭐야?", 'The project "crawl" was just created', `이 문장이 뭐야?\n${render("crawl")}`])(
    "P-4 사용자가 친 글은 시작 지시문이 아니다: %s",
    (text) => {
      expect(isProjectKickoff(text)).toBe(false);
    },
  );
});
