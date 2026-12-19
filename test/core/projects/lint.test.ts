import { describe, expect, it } from "vitest";
import {
  FINDING_AUDIENCE,
  identitySummary,
  isIdentityEmpty,
  lintProject,
  renderProjectHealth,
  STALE_TODO_DAYS_THRESHOLD,
  userFindings,
} from "../../../src/core/projects/lint.js";
import type { LintFinding, LintFindingKind } from "../../../src/contracts/projects/context.js";
import { structureMdWith } from "../../helpers/structure-table.js";
import {
  CURRENT_TEMPLATE_VERSION,
  DEFAULT_BUDGETS,
  type ProjectManifest,
} from "../../../src/contracts/projects/manifest.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

const manifest: ProjectManifest = {
  name: "stocks",
  createdAt: "2026-07-05T00:00:00.000Z",
  templateVersion: CURRENT_TEMPLATE_VERSION,
  agent: {},
};

describe("lintProject", () => {
  it("정상 상태면 발견 없음", () => {
    const findings = lintProject({
      manifest,
      sizes: { projectMd: 100, todoMd: 100, memoryMd: 100 },
        todoAgeDays: 1,
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
    });
    expect(findings).toEqual([]);
  });

  it("예산 초과 파일마다 budget_exceeded 발견", () => {
    const findings = lintProject({
      manifest,
      sizes: { projectMd: DEFAULT_BUDGETS.projectMd + 1, memoryMd: DEFAULT_BUDGETS.memoryMd + 1 },
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
    });
    expect(findings.map((f) => f.kind)).toEqual(["budget_exceeded", "budget_exceeded"]);
    expect(findings.map((f) => f.target)).toEqual(["PROJECT.md", "memory.md"]);
  });

  it("T-1428 일일 로그 예산을 지워도 세 파일의 예산 검사는 남는다 — 예산+1 이면 세 건, 예산과 같으면 0건", () => {
    const over = lintProject({
      manifest,
      sizes: {
        projectMd: DEFAULT_BUDGETS.projectMd + 1,
        todoMd: DEFAULT_BUDGETS.todoMd + 1,
        memoryMd: DEFAULT_BUDGETS.memoryMd + 1,
      },
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
    });
    expect(over.map((f) => f.kind)).toEqual(["budget_exceeded", "budget_exceeded", "budget_exceeded"]);
    expect(over.map((f) => f.target)).toEqual(["PROJECT.md", "todo.md", "memory.md"]);
    const atBudget = lintProject({
      manifest,
      sizes: { projectMd: DEFAULT_BUDGETS.projectMd, todoMd: DEFAULT_BUDGETS.todoMd, memoryMd: DEFAULT_BUDGETS.memoryMd },
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
    });
    expect(atBudget).toEqual([]);
    expect(over.some((f) => f.target === "daily log")).toBe(false);
  });

  it("T-1420-7 예산 경계는 만들 때의 언어를 따른다 — en 은 2배, 언어 없음은 기본값", () => {
    const sizes = { memoryMd: 17_000 };
    const en = lintProject({ manifest: { ...manifest, locale: "en" }, sizes, currentTemplateVersion: CURRENT_TEMPLATE_VERSION });
    expect(en.filter((f) => f.kind === "budget_exceeded")).toEqual([]);
    const plain = lintProject({ manifest, sizes, currentTemplateVersion: CURRENT_TEMPLATE_VERSION });
    const exceeded = plain.filter((f) => f.kind === "budget_exceeded");
    expect(exceeded).toHaveLength(1);
    expect(exceeded[0]!.detail).toBe("memory.md 17000 chars > budget 16000");
  });

  it("미로드 파일(undefined)은 예산 검사를 건너뛴다 — shared 세션 대비", () => {
    const findings = lintProject({
      manifest,
      sizes: {},
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
    });
    expect(findings).toEqual([]);
  });

  it("stale todo·구버전 템플릿 감지", () => {
    const findings = lintProject({
      manifest: { ...manifest, templateVersion: CURRENT_TEMPLATE_VERSION - 0 },
      sizes: {},
      todoAgeDays: STALE_TODO_DAYS_THRESHOLD + 1,
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION + 1,
    });
    expect(findings.map((f) => f.kind)).toEqual([
      "stale_todo",
      "template_outdated",
    ]);
  });

  it("stale_todo 는 열린 항목이 있을 때만 낸다 (T-1894)", () => {
    const base = {
      manifest,
      sizes: {},
      todoAgeDays: STALE_TODO_DAYS_THRESHOLD + 1,
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
    };
    expect(lintProject({ ...base, todoOpenItems: 1 }).map((f) => f.kind)).toEqual(["stale_todo"]);
    expect(lintProject({ ...base, todoOpenItems: 0 })).toEqual([]);
  });

  it("임계 이하 경계값은 발견 없음", () => {
    const findings = lintProject({
      manifest,
      sizes: { projectMd: DEFAULT_BUDGETS.projectMd },
      todoAgeDays: STALE_TODO_DAYS_THRESHOLD,
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
    });
    expect(findings).toEqual([]);
  });
});

describe("renderProjectHealth", () => {
  it("발견 없으면 undefined — 신호 블록 생략", () => {
    expect(renderProjectHealth([], realPrompts().projectHealth)).toBeUndefined();
  });

  it("발견들을 한 줄 <project_health> 신호로 환원", () => {
    // T-1895: only the agent's findings reach the model's line, so the wrapping is exercised with two of those.
    const rendered = renderProjectHealth([
      { kind: "structure_unlisted_folder", target: "STRUCTURE.md", detail: "folders missing from the STRUCTURE.md table: a/" },
      { kind: "structure_damaged", target: "STRUCTURE.md", detail: "STRUCTURE.md is missing" },
    ], realPrompts().projectHealth);
    expect(rendered).toContain("<project_health>");
    expect(rendered).toContain("folders missing from the STRUCTURE.md table: a/");
    expect(rendered).toContain("STRUCTURE.md is missing");
    expect(rendered?.split("\n")).toHaveLength(1);
  });

  it("PD-71 신호에 거부/실패 그대로 보고 규칙이 붙고, 로그 정리 안내는 붙지 않는다 (정리 밀림은 시스템 작업 큐가 판정)", () => {
    const rendered = renderProjectHealth([
      { kind: "structure_damaged", target: "STRUCTURE.md", detail: "STRUCTURE.md is missing" },
    ], realPrompts().projectHealth);
    expect(rendered).not.toContain("project_distill");
    expect(rendered).not.toContain("do not move the log files yourself");
    // T-125: the rule is the shared reportAsIs fragment.
    expect(rendered).toContain("Report a failed, refused or skipped result as it is — never say the work is done.");
    expect(rendered?.startsWith("<project_health>")).toBe(true);
    expect(rendered?.endsWith("</project_health>")).toBe(true);
  });
});

/** 사용자 프로필이 손으로 상한을 넘긴 경우의 신호 (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-47). */
describe("lintProject — 사용자 프로필", () => {
  const base = {
    manifest,
    sizes: { projectMd: 100, todoMd: 100, memoryMd: 100 },
    todoAgeDays: 1,
    currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
  };

  it("UP-47 빠진 줄이 있으면 user_profile_over_cap 한 건이고 줄 수가 보인다", () => {
    const findings = lintProject({ ...base, userProfile: { droppedLines: 2 } });
    expect(findings).toEqual([
      {
        kind: "user_profile_over_cap",
        target: "USER.md",
        detail:
          "the user profile (USER.md) is over its cap (12 lines, 80 characters per line): 2 line(s) are not loaded — tell the user to shorten the file by hand, it cannot be fixed with tools",
        facts: { maxLines: 12, maxLineChars: 80, droppedLines: 2 },
      },
    ]);
    // T-1895: sponge tells the user this one itself (the count is in the notice), so the model's line stays empty.
    expect(renderProjectHealth(findings, realPrompts().projectHealth)).toBeUndefined();
  });

  it("UP-47 빠진 줄이 없거나 프로필을 읽지 않았으면 신호가 없다", () => {
    expect(lintProject({ ...base, userProfile: { droppedLines: 0 } })).toEqual([]);
    expect(lintProject(base)).toEqual([]);
  });
});

describe("identity_empty — 하는 일이 빈 동안의 신호 (T-162)", () => {
  const md = (identity: string, always = "") => `# p\n\n## Identity\n\n${identity}\n## Always\n\n${always}\n## Never\n`;
  const lint = (projectMd: string | undefined) =>
    lintProject({
      manifest,
      sizes: {},
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
      ...(projectMd !== undefined ? { projectMd } : {}),
    }).filter((finding) => finding.kind === "identity_empty");

  it("L1 Identity 아래가 비어 있으면 발견 1건", () => {
    expect(isIdentityEmpty(md(""))).toBe(true);
    expect(lint(md(""))).toHaveLength(1);
  });

  it("L2 공백·빈 줄뿐이어도 발견", () => {
    expect(lint(md("   \n\n  \n"))).toHaveLength(1);
  });

  it("L3 말투 줄만 있으면 발견 — 말투는 하는 일이 아니다", () => {
    expect(lint(md("Tone: 간결하고 자연스럽게\n"))).toHaveLength(1);
    expect(isIdentityEmpty(md("tone: friendly\n"))).toBe(true);
  });

  it("L4 하는 일 한 문장과 말투 줄이 있으면 발견 없음", () => {
    expect(lint(md("웹 크롤링 스크립트와 결과 정리\nTone: 간결하게\n"))).toEqual([]);
  });

  it("L5 Always 아래에만 내용이 있어도 Identity 기준으로 발견", () => {
    expect(lint(md("Tone: x\n", "- 확인 없이 메일을 보내지 않는다\n"))).toHaveLength(1);
  });

  it("Identity 제목이 없거나 본문을 주지 않으면(예약 실행 등) 이 신호는 없다", () => {
    expect(isIdentityEmpty("# p\n\n## Always\n")).toBe(false);
    expect(lint(undefined)).toEqual([]);
  });

  it("L6 신호는 영어 한 줄로 <project_health> 에 실리고 다른 발견과 각각 들어간다", () => {
    const findings = lintProject({
      manifest: { ...manifest, templateVersion: CURRENT_TEMPLATE_VERSION - 1 },
      sizes: {},
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
      projectMd: md(""),
    });
    expect(findings.map((f) => f.kind).sort()).toEqual(["identity_empty", "template_outdated"]);
    const identity = findings.find((f) => f.kind === "identity_empty")!;
    expect(identity.detail).not.toMatch(/[가-힣]/);
    expect(identity.detail).toMatch(/required, not optional/i);
    const rendered = renderProjectHealth(findings, realPrompts().projectHealth)!;
    expect(rendered).toContain(identity.detail);
    expect(rendered.split("\n")).toHaveLength(1);
  });

  it("L7 T-1465 일을 시키면 채우고 알린 뒤 그대로 진행하고, 시작해도 되는지 묻지 않으며, 일 없이 열면 목적을 묻는 앞부분은 남는다", () => {
    const findings = lintProject({
      manifest,
      sizes: {},
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
      projectMd: md(""),
    });
    const detail = findings.find((f) => f.kind === "identity_empty")!.detail;
    // Filling comes before asking, and asking is tied to a message that holds no task.
    expect(detail.search(/write one line under ## Identity/i)).toBeGreaterThanOrEqual(0);
    expect(detail.search(/write one line under ## Identity/i)).toBeLessThan(detail.search(/ask what the project is for/i));
    expect(detail).toMatch(/ask what the project is for only when the message holds no task/i);
    expect(detail).toMatch(/do the requested task in the same turn/i);
    expect(detail).not.toMatch(/start only after|ask whether to start that task/i);
  });
});

describe("identitySummary — 표의 설명 한 줄 (T-334 §5 I1~I4)", () => {
  const md = (identity: string) => `# p\n\n## Identity\n\n${identity}\n## Always\n\n- 항상 하는 일\n`;

  it("I1 빈 줄 → tone: 줄 → 본문이면 본문 첫 줄", () => {
    expect(identitySummary(md("\n\nTone: 간결하게\n웹 크롤링 결과 정리\n"))).toBe("웹 크롤링 결과 정리");
  });

  it("I2 Identity 가 비면 undefined — isIdentityEmpty 가 true 인 입력과 일치", () => {
    for (const input of [md(""), md("   \n\n"), md("tone: friendly\n")]) {
      expect(isIdentityEmpty(input)).toBe(true);
      expect(identitySummary(input)).toBeUndefined();
    }
    const filled = md("하는 일\n");
    expect(isIdentityEmpty(filled)).toBe(false);
    expect(identitySummary(filled)).toBe("하는 일");
  });

  it("I3 여러 줄 본문이면 첫 줄만, 개행 없음", () => {
    const summary = identitySummary(md("첫 줄 설명\n둘째 줄 설명\n셋째\n"));
    expect(summary).toBe("첫 줄 설명");
    expect(summary).not.toMatch(/[\r\n]/);
  });

  it("I4 ## Identity 절이 없으면 undefined", () => {
    expect(identitySummary("# p\n\n## Always\n\n- 무엇\n")).toBeUndefined();
  });
});

/**
 * T-1432 — a 1st-version project whose `STRUCTURE.md` is the user's (held, T-1424). The structure-doc checks
 * would tell the agent to recreate or fix a sponge table under the user's name; only the held signal is given.
 */
describe("lintProject — held 사용자 STRUCTURE.md (T-1432)", () => {
  const v1: ProjectManifest = {
    ...manifest,
    templateVersion: 1,
    skeletonNames: { through: CURRENT_TEMPLATE_VERSION, held: ["STRUCTURE.md"] },
  };
  const kinds = (findings: ReturnType<typeof lintProject>): string[] => findings.map((f) => f.kind);
  const structureKinds = ["structure_damaged", "structure_over_cap", "structure_unlisted_folder", "structure_reverted"];

  it("L-H1 held 이고 본문이 없으면 구조 문서 없음 신호가 없고 skeleton_name_held 만 나온다", () => {
    const findings = lintProject({
      manifest: v1,
      sizes: {},
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
      structure: { content: undefined, topLevelDirs: ["STRUCTURE.md", "docs"], topLevelFiles: ["PROJECT.md"] },
    });
    expect(kinds(findings).filter((k) => structureKinds.includes(k))).toEqual([]);
    expect(findings.filter((f) => f.kind === "skeleton_name_held").map((f) => f.target)).toEqual(["STRUCTURE.md"]);
  });

  it("L-H1 기록 전(아직 판정 안 함)이라도 집에 있으면 held 로 보고 같다", () => {
    const findings = lintProject({
      manifest: { ...manifest, templateVersion: 1 },
      sizes: {},
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
      structure: { content: undefined, topLevelDirs: ["STRUCTURE.md"], topLevelFiles: [] },
    });
    expect(kinds(findings).filter((k) => structureKinds.includes(k))).toEqual([]);
    expect(kinds(findings)).toContain("skeleton_name_held");
  });

  it("L-H2 held 이면 훼손·상한·표에 없는 폴더·되돌림 신호가 없고, 최상위 파일 신호는 그대로다", () => {
    const findings = lintProject({
      manifest: v1,
      sizes: {},
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
      structure: { content: "# 내 메모\n", topLevelDirs: ["임시"], topLevelFiles: ["STRUCTURE.md", "report.md"], reverted: true },
    });
    expect(kinds(findings).filter((k) => structureKinds.includes(k))).toEqual([]);
    expect(kinds(findings)).toContain("top_level_file");
    expect(kinds(findings)).toContain("skeleton_name_held");
  });

  it("L-H3 held 가 아니면 구조 신호는 지금과 같다", () => {
    const findings = lintProject({
      manifest: { ...v1, skeletonNames: { through: CURRENT_TEMPLATE_VERSION, held: [] } },
      sizes: {},
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
      structure: { content: undefined, topLevelDirs: [], topLevelFiles: [], reverted: true },
    });
    expect(kinds(findings)).toContain("structure_damaged");
    expect(kinds(findings)).toContain("structure_reverted");
    expect(kinds(findings)).not.toContain("skeleton_name_held");
  });
});

/**
 * T-1854 — the lint states every finding it sees. Who hears them is the assembly's decision: a session
 * without the owner present is not linted at all (`project-context-service.test.ts`), so the lint has no
 * per-kind filter for it.
 */
describe("lintProject — 소유자 여부와 무관하게 발견을 전부 돌려준다 (T-1854)", () => {
  const overCapStructure = `# 구조\n\n## Project folders\n\n| 폴더 | 무엇 | 이름 |\n|---|---|---|\n${Array.from(
    { length: 16 },
    (_, i) => `| f${i}/ | | |`,
  ).join("\n")}\n\n## Shared folders\n\n| 폴더 | 무엇 | 이름 |\n|---|---|---|\n`;
  const heldManifest: ProjectManifest = {
    ...manifest,
    templateVersion: 1,
    skeletonNames: { through: CURRENT_TEMPLATE_VERSION, held: ["STRUCTURE.md"] },
  };
  const emptyIdentity = "# p\n\n## Identity\n\n\n## Always\n\n## Never\n";
  type Input = Parameters<typeof lintProject>[0];
  const base: Input = { manifest, sizes: {}, currentTemplateVersion: CURRENT_TEMPLATE_VERSION };

  /** Inputs that each produce one finding kind. */
  const each: Array<[string, Input]> = [
    ["top_level_file", { ...base, structure: { content: structureMdWith([]), topLevelDirs: [], topLevelFiles: ["report.md"] } }],
    ["structure_over_cap", { ...base, structure: { content: overCapStructure, topLevelDirs: [], topLevelFiles: [] } }],
    ["skeleton_name_held", { ...base, manifest: heldManifest, structure: { content: undefined, topLevelDirs: ["STRUCTURE.md"], topLevelFiles: [] } }],
    ["identity_empty", { ...base, projectMd: emptyIdentity }],
    ["user_profile_over_cap", { ...base, userProfile: { droppedLines: 2 } }],
    ["structure_damaged", { ...base, structure: { content: undefined, topLevelDirs: [], topLevelFiles: [] } }],
    ["structure_unlisted_folder", { ...base, structure: { content: structureMdWith([]), topLevelDirs: ["임시"], topLevelFiles: [] } }],
    ["budget_exceeded", { ...base, sizes: { projectMd: DEFAULT_BUDGETS.projectMd + 1 } }],
    ["stale_todo", { ...base, todoAgeDays: STALE_TODO_DAYS_THRESHOLD + 1 }],
    ["template_outdated", { ...base, currentTemplateVersion: CURRENT_TEMPLATE_VERSION + 1 }],
    ["structure_reverted", { ...base, structure: { content: structureMdWith([]), topLevelDirs: [], topLevelFiles: [], reverted: true } }],
  ];

  it.each(each)("C1 %s 입력이면 그 종류가 나온다", (kind, input) => {
    expect(lintProject(input).map((f) => f.kind)).toContain(kind);
  });

  it("C2 여러 문제를 합친 입력에서 여덟 종류가 모두 나온다 — 빠지는 종류가 없다", () => {
    const kindsFound = lintProject({
      ...base,
      sizes: { projectMd: DEFAULT_BUDGETS.projectMd + 1 },
      todoAgeDays: STALE_TODO_DAYS_THRESHOLD + 1,
      projectMd: emptyIdentity,
      userProfile: { droppedLines: 1 },
      structure: { content: overCapStructure, topLevelDirs: ["임시"], topLevelFiles: ["report.md"], reverted: true },
    }).map((f) => f.kind);
    expect(kindsFound).toEqual(
      expect.arrayContaining([
        "budget_exceeded",
        "stale_todo",
        "identity_empty",
        "user_profile_over_cap",
        "structure_over_cap",
        "structure_unlisted_folder",
        "top_level_file",
        "structure_reverted",
      ]),
    );
  });
});

/** T-1895 — who acts on a finding decides where it goes (run 20261206_health-signal-notice §5 HN-01~05). */
describe("FINDING_AUDIENCE — 사용자 몫은 sponge 안내 줄, 에이전트 몫은 모델 줄 (T-1895)", () => {
  const USER = [
    "stale_todo",
    "top_level_file",
    "budget_exceeded",
    "template_outdated",
    "structure_over_cap",
    "skeleton_name_held",
    "user_profile_over_cap",
  ] as const;
  const AGENT = ["identity_empty", "structure_damaged", "structure_unlisted_folder", "structure_reverted", "project_md_damaged"] as const;
  const finding = (kind: LintFindingKind): LintFinding => ({ kind, target: "t", detail: `detail of ${kind}` });

  it("HN-01 모든 종류가 한 번씩 분류되고 user 7·agent 5 다", () => {
    const entries = Object.entries(FINDING_AUDIENCE);
    expect(entries.filter(([, who]) => who === "user").map(([k]) => k).sort()).toEqual([...USER].sort());
    expect(entries.filter(([, who]) => who === "agent").map(([k]) => k).sort()).toEqual([...AGENT].sort());
    expect(entries).toHaveLength(USER.length + AGENT.length);
  });

  it("HN-02 에이전트 몫은 종류마다 모델 줄에 실린다", () => {
    for (const kind of AGENT) {
      const line = renderProjectHealth([finding(kind)], realPrompts().projectHealth);
      expect(line, kind).toContain("<project_health>");
      expect(line, kind).toContain(`detail of ${kind}`);
    }
  });

  it("HN-03 사용자 몫만 있으면 모델 줄이 없다 — 빈 껍데기도 없다", () => {
    expect(renderProjectHealth(USER.map(finding), realPrompts().projectHealth)).toBeUndefined();
  });

  it("HN-04 섞여 있으면 에이전트 몫만 원래 순서로 실리고 감싸는 문장은 그대로다", () => {
    const line = renderProjectHealth(
      [finding("stale_todo"), finding("structure_damaged"), finding("top_level_file"), finding("identity_empty")],
      realPrompts().projectHealth,
    )!;
    expect(line).toContain("detail of structure_damaged; detail of identity_empty");
    for (const kind of USER) expect(line).not.toContain(`detail of ${kind}`);
    expect(line.startsWith("<project_health>If tidying looks needed, suggest it to the user naturally: ")).toBe(true);
    expect(userFindings([finding("stale_todo"), finding("identity_empty")]).map((f) => f.kind)).toEqual(["stale_todo"]);
  });

  it("HN-05 사용자 몫 발견은 문구 값(facts)을 갖고, 바로 아래 파일만 정렬한 이름 전체를 subject 로 갖는다", () => {
    const findings = lintProject({
      manifest,
      sizes: {},
      todoAgeDays: 30,
      currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
      structure: {
        content: structureMdWith([]),
        topLevelDirs: [],
        topLevelFiles: ["z.txt", "a.bak", "m.md", "b.md", "c.md", "d.md"],
      },
    });
    const stale = findings.find((f) => f.kind === "stale_todo")!;
    expect(stale.facts).toEqual({ days: 30 });
    expect(stale.subject).toBeUndefined();
    const top = findings.find((f) => f.kind === "top_level_file")!;
    expect(top.subject).toBe("a.bak/b.md/c.md/d.md/m.md/z.txt");
    expect(top.facts).toEqual({ files: "a.bak, b.md, c.md, d.md, m.md", count: 6 });
  });
});
