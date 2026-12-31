/**
 * T-2420 — 조건을 못 채운 프로젝트·공용 스킬의 목록 줄. CLI 와 Telegram 이 같이 쓴다. 한국어 기대값은 글자로 적는다 —
 * 문구 객체로 비교하면 글자가 바뀌어도 통과한다.
 */
import { describe, expect, it } from "vitest";
import type { UnmetSkill } from "../../../src/contracts/skills/draft-admin.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";
import { builtinStateLine, unusedBuiltinLines } from "../../../src/core/skills/builtin-skill-report.js";
import { unmetSkillLines } from "../../../src/core/skills/unmet-skill-lines.js";

const textOf = (locale: "ko" | "en") => {
  const { builtin, listUnmet } = ownerCommandText(locale).skills;
  return { ...builtin, listUnmet };
};
const skill = (source: UnmetSkill["source"], name: string, missingBins: string[], missingEnvs: string[] = []): UnmetSkill =>
  ({ name, source, missingBins, missingEnvs });
const linesOf = (unmet: UnmetSkill, locale: "ko" | "en" = "ko") => {
  const lines = unmetSkillLines({ active: [unmet.name], blocked: new Set(), unmet: [unmet], builtin: [] }, textOf(locale));
  return [...lines.project.values(), ...lines.shared];
};

describe("unmetSkillLines (T-2420)", () => {
  it("T-2420 T1 프로젝트 스킬의 줄은 없는 실행 파일과 환경 변수를 말한다", () => {
    expect(linesOf(skill("project", "p", ["gh"], ["KEY"])))
      .toEqual(["  ⚠ p — 조건이 맞지 않아 쓰이지 않음 — 없는 실행 파일: gh · 없는 환경 변수: KEY"]);
  });

  it("T-2420 T2 공용 스킬의 줄은 공용이라고 말한다", () => {
    expect(linesOf(skill("user", "s", ["gh"]))).toEqual(["  ⚠ s (공용 · 조건이 맞지 않아 쓰이지 않음) — 없는 실행 파일: gh"]);
  });

  it.each(["project", "user"] as const)("T-2420 T1·T2 영어 줄에는 이름이 있고 한글이 없다 (%s)", (source) => {
    const [line = ""] = linesOf(skill(source, "p", ["gh"], ["KEY"]), "en");
    for (const part of ["⚠ p ", "gh", "KEY"]) expect(line).toContain(part);
    expect(line).not.toMatch(/[ㄱ-힝]/);
  });

  it("T-2420 T3 줄바꿈이 든 없는 이름은 줄을 늘리지 않고 드러난다 — 프로젝트·공용·내장 줄과 show 의 사유 줄", () => {
    const forged = "gh\n  ✓ fake";
    const state = { missingBins: [forged], missingEnvs: [] };
    const builtin = textOf("ko");
    const all = [
      linesOf(skill("project", "p", [forged])),
      linesOf(skill("user", "s", [forged])),
      builtinStateLine({ name: "b", enabled: true, ...state }, builtin),
      builtinStateLine({ name: "b", enabled: true, missingBins: [], missingEnvs: [], shadowedBy: "user", shadowUnmet: state }, builtin),
      unusedBuiltinLines("p", { enabled: true, ...state }, builtin),
    ];
    for (const lines of all) {
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("\n");
      expect(lines[0]).toContain("gh⟨U+000A⟩");
    }
  });
});
