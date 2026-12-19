// T-1895 — the user's wording of the folder-health notice (run 20261206_health-signal-notice §5 HN-30~32).
import { describe, expect, it } from "vitest";
import { createHealthNoticeGate } from "../../../src/app/projects/health-notice.js";
import { lintProject } from "../../../src/core/projects/lint.js";
import { CURRENT_TEMPLATE_VERSION, DEFAULT_BUDGETS, type ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import type { Locale } from "../../../src/contracts/config/locale.js";
import type { LintFinding } from "../../../src/contracts/projects/context.js";

const manifest: ProjectManifest = { name: "daily", createdAt: "2026-07-05T00:00:00.000Z", templateVersion: CURRENT_TEMPLATE_VERSION, agent: {} };

/** One finding of each kind sponge tells the user, made by the real lint so `facts` is what it really sets. */
function everyUserFinding(): LintFinding[] {
  const over = Array.from({ length: 16 }, (_, i) => `| f${i}/ | | |`).join("\n");
  const findings = lintProject({
    manifest: { ...manifest, templateVersion: CURRENT_TEMPLATE_VERSION - 1 },
    sizes: { memoryMd: DEFAULT_BUDGETS.memoryMd + 7 },
    todoAgeDays: 30,
    currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
    structure: {
      content: `# 구조\n\n## Project folders\n\n| 폴더 | 무엇 | 이름 |\n|---|---|---|\n${over}\n\n## Shared folders\n\n| 폴더 | 무엇 | 이름 |\n|---|---|---|\n`,
      topLevelDirs: [],
      topLevelFiles: ["memory.md.bak-1124"],
    },
    userProfile: { droppedLines: 3 },
  });
  // The held-name kind needs a template older than the name; built by hand with the lint's own fact shape.
  return [
    ...findings,
    { kind: "skeleton_name_held", target: "STRUCTURE.md", detail: "held", facts: { names: "STRUCTURE.md" } },
  ];
}

const notice = (locale: Locale, findings: LintFinding[]): string =>
  createHealthNoticeGate({ told: new Map(), locale, now: () => 0 }).take("daily", findings)!;

describe("project health notice wording (T-1895)", () => {
  it("HN-30 사용자 몫 일곱 종류가 ko·en 모두 한 줄씩 값과 함께 나오고 빈 자리표시가 없다", () => {
    const findings = everyUserFinding();
    expect(new Set(findings.map((f) => f.kind))).toEqual(
      new Set(["stale_todo", "top_level_file", "budget_exceeded", "template_outdated", "structure_over_cap", "skeleton_name_held", "user_profile_over_cap"]),
    );
    for (const locale of ["ko", "en"] as const) {
      const text = notice(locale, findings);
      expect(text.split("\n"), locale).toHaveLength(1 + findings.length);
      expect(text, locale).not.toMatch(/\{\{|undefined|NaN|\?/);
      expect(text, locale).toContain("30");
      expect(text, locale).toContain("memory.md.bak-1124");
      expect(text, locale).toContain(String(DEFAULT_BUDGETS.memoryMd + 7));
    }
  });

  it("HN-31 한국어 문장에는 모델에게 주는 영어 지시문이 없다", () => {
    const text = notice("ko", everyUserFinding());
    expect(text).not.toMatch(/Ask the user|Tell the user|tell the user/);
    expect(text).toMatch(/[가-힣]/);
  });

  it("HN-32 영어 로케일은 영어 문장이고 머리 줄이 있다", () => {
    const text = notice("en", everyUserFinding());
    expect(text).not.toMatch(/[가-힣]/);
    expect(text.split("\n")[0]).toContain("Project check");
  });
});
