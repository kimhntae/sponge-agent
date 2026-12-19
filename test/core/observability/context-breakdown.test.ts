import { describe, it, expect } from "vitest";
import {
  buildContextBreakdown as buildContextBreakdownIn,
  estimateToolDefinitionTokens,
} from "../../../src/core/observability/context-breakdown.js";

const buildContextBreakdown = (input: Omit<Parameters<typeof buildContextBreakdownIn>[0], "locale">) =>
  buildContextBreakdownIn({ ...input, locale: "ko" });

describe("buildContextBreakdown", () => {
  it("값이 있는 섹션만 행으로 만든다", () => {
    const result = buildContextBreakdown({
      texts: { runtimePrompt: "a".repeat(400), projectMd: "b".repeat(200) },
    });
    expect(result.sections.map((s) => s.id)).toEqual(["runtimePrompt", "projectMd"]);
  });

  it("빈 문자열·undefined 섹션은 생략한다", () => {
    const result = buildContextBreakdown({
      texts: { runtimePrompt: "a".repeat(400), skillsPrompt: "", projectMd: undefined },
    });
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]!.id).toBe("runtimePrompt");
  });

  it("섹션 순서가 조립 순서(assembly.ts)를 따른다 — 입력 순서와 무관", () => {
    const result = buildContextBreakdown({
      texts: {
        todoMd: "d".repeat(100),
        runtimePrompt: "a".repeat(100),
        memoryMd: "c".repeat(100),
        projectMd: "b".repeat(100),
      },
    });
    expect(result.sections.map((s) => s.id)).toEqual([
      "runtimePrompt",
      "projectMd",
      "memoryMd",
      "todoMd",
    ]);
  });

  it("stable/variable 그룹을 파트별로 정확히 매긴다", () => {
    const result = buildContextBreakdown({
      texts: { projectMd: "a".repeat(100), memoryMd: "b".repeat(100), todoMd: "c".repeat(100) },
      tokens: { tools: 50, history: 70 },
    });
    const groups = Object.fromEntries(result.sections.map((s) => [s.id, s.group]));
    expect(groups["projectMd"]).toBe("stable");
    expect(groups["memoryMd"]).toBe("stable");
    expect(groups["todoMd"] ?? "variable").toBe("variable");
    expect(groups["tools"]).toBe("tools");
    expect(groups["history"]).toBe("history");
  });

  it("일일 요약은 stable 그룹의 별도 행이고, 일일 로그(variable)와 따로 잰다 — 순서는 memory.md 다음", () => {
    const result = buildContextBreakdown({
      texts: { memoryMd: "m".repeat(40), dailySummary: "s".repeat(80), dailyLogs: "d".repeat(120) },
    });
    const ids = result.sections.map((s) => s.id);
    expect(ids).toEqual(["memoryMd", "dailySummary", "dailyLogs"]);
    const summary = result.sections.find((s) => s.id === "dailySummary")!;
    expect(summary.group).toBe("stable");
    expect(summary.label).toBe("일일 요약");
    expect(summary.tokens).toBe(32);
    expect(result.sections.find((s) => s.id === "dailyLogs")!.group).toBe("variable");
  });

  it("일일 요약이 없으면 행을 만들지 않는다", () => {
    const result = buildContextBreakdown({ texts: { dailyLogs: "d".repeat(40) } });
    expect(result.sections.map((s) => s.id)).toEqual(["dailyLogs"]);
  });

  it("합계와 비율을 계산한다 (비율 합은 반올림 오차 내)", () => {
    const result = buildContextBreakdown({ tokens: { tools: 300, history: 100 } });
    expect(result.totalTokens).toBe(400);
    const tools = result.sections.find((s) => s.id === "tools")!;
    const history = result.sections.find((s) => s.id === "history")!;
    expect(tools.percentOfTotal).toBe(75);
    expect(history.percentOfTotal).toBe(25);
  });

  it("windowTokens가 있으면 창 대비 점유율을 낸다", () => {
    const result = buildContextBreakdown({ tokens: { history: 500 }, windowTokens: 2000 });
    expect(result.percentOfWindow).toBe(25);
  });

  it("T-1932 글로 잰 구성의 창 대비 점유율은 새 추정을 따른다 — ASCII 4,000자는 창 2,000 의 80%", () => {
    const result = buildContextBreakdown({ texts: { runtimePrompt: "x".repeat(4_000) }, windowTokens: 2000 });
    expect(result.totalTokens).toBe(1_600);
    expect(result.percentOfWindow).toBe(80);
  });

  it("windowTokens 미상(0)이면 점유율은 0이다 — 추측하지 않는다", () => {
    const result = buildContextBreakdown({ tokens: { history: 500 } });
    expect(result.windowTokens).toBe(0);
    expect(result.percentOfWindow).toBe(0);
  });

  it("점유율은 100을 넘지 않는다", () => {
    const result = buildContextBreakdown({ tokens: { history: 9999 }, windowTokens: 100 });
    expect(result.percentOfWindow).toBe(100);
  });

  it("입력이 전부 비면 빈 결과를 낸다 (throw 하지 않음)", () => {
    const result = buildContextBreakdown({});
    expect(result.sections).toEqual([]);
    expect(result.totalTokens).toBe(0);
    expect(result.percentOfWindow).toBe(0);
  });

  it("tokens가 texts보다 우선한다 (이미 합산된 값을 재추정하지 않음)", () => {
    const result = buildContextBreakdown({
      texts: { history: "x".repeat(4000) },
      tokens: { history: 7 },
    });
    expect(result.sections.find((s) => s.id === "history")!.tokens).toBe(7);
  });

  it("토큰 0인 섹션은 행을 만들지 않는다", () => {
    const result = buildContextBreakdown({ tokens: { tools: 0, history: 10 } });
    expect(result.sections.map((s) => s.id)).toEqual(["history"]);
  });

  it("라벨에 컨텍스트 본문이 섞이지 않는다 (고정 문자열만)", () => {
    const secret = "SECRET-MEMORY-BODY";
    const result = buildContextBreakdown({ texts: { memoryMd: secret.repeat(20) } });
    for (const section of result.sections) {
      expect(section.label).not.toContain(secret);
    }
  });
});

describe("estimateToolDefinitionTokens", () => {
  it("이름·설명·스키마를 모두 합산한다", () => {
    const tokens = estimateToolDefinitionTokens([
      { name: "bash", description: "run a command", inputSchema: { type: "object" } },
    ]);
    expect(tokens).toBeGreaterThan(0);
  });

  it("도구가 늘면 단조 증가한다", () => {
    const one = estimateToolDefinitionTokens([
      { name: "bash", description: "run", inputSchema: {} },
    ]);
    const two = estimateToolDefinitionTokens([
      { name: "bash", description: "run", inputSchema: {} },
      { name: "grep", description: "search", inputSchema: {} },
    ]);
    expect(two).toBeGreaterThan(one);
  });

  it("빈 목록은 0", () => {
    expect(estimateToolDefinitionTokens([])).toBe(0);
  });

  it("inputSchema가 없어도 throw 하지 않는다", () => {
    expect(() =>
      estimateToolDefinitionTokens([{ name: "x", description: "y", inputSchema: undefined }]),
    ).not.toThrow();
  });

  it("T-K6-6 STRUCTURE.md는 stable 묶음에서 PROJECT.md 다음 줄로 나온다", () => {
    const result = buildContextBreakdown({
      texts: { projectMd: "b".repeat(200), structureMd: "c".repeat(120), memoryMd: "d".repeat(80) },
    });
    expect(result.sections.map((s) => s.id)).toEqual(["projectMd", "structureMd", "memoryMd"]);
    const structure = result.sections.find((s) => s.id === "structureMd")!;
    expect(structure).toMatchObject({ group: "stable", label: "STRUCTURE.md" });
    expect(structure.tokens).toBeGreaterThan(0);
  });
});

/** `/ctx-viz` 의 사용자 프로필 파트 (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-48). */
describe("buildContextBreakdown — 사용자 프로필 파트", () => {
  const texts = { runtimePrompt: "a".repeat(400), skillsPrompt: "s".repeat(200), projectMd: "b".repeat(200) };

  it("UP-48 프로필이 있으면 stable 그룹에, 스킬 뒤·PROJECT.md 앞 자리에 한 행이 있다", () => {
    const result = buildContextBreakdown({ texts: { ...texts, userProfile: "u".repeat(120) } });
    expect(result.sections.map((s) => s.id)).toEqual(["runtimePrompt", "skillsPrompt", "userProfile", "projectMd"]);
    const row = result.sections.find((s) => s.id === "userProfile")!;
    expect(row.group).toBe("stable");
    expect(row.label).toBe("사용자 프로필 (USER.md)");
    // 파트 합계 = 전체 (기존 합계 불변식).
    expect(result.sections.reduce((sum, s) => sum + s.tokens, 0)).toBe(result.totalTokens);
    expect(buildContextBreakdownIn({ texts: { userProfile: "u".repeat(120) }, locale: "en" }).sections[0]!.label).toBe(
      "User profile (USER.md)",
    );
  });

  it("UP-48 프로필이 없으면 행이 없다 — 제3자에게 닿는 세션의 표에 프로필이 보이지 않는다", () => {
    for (const userProfile of [undefined, ""]) {
      const result = buildContextBreakdown({ texts: { ...texts, userProfile } });
      expect(result.sections.map((s) => s.id)).toEqual(["runtimePrompt", "skillsPrompt", "projectMd"]);
    }
  });
});

describe("사이트 경험 행 (T-1473 P5)", () => {
  it("P5 browserSites 는 variable 그룹, todo 다음·project_health 앞, ko·en 이름이 있다", () => {
    const texts = { todoMd: "a".repeat(100), browserSites: "b".repeat(100), projectHealth: "c".repeat(100) };
    const ko = buildContextBreakdownIn({ texts, locale: "ko" });
    expect(ko.sections.map((s) => s.id)).toEqual(["todoMd", "browserSites", "projectHealth"]);
    const row = ko.sections.find((s) => s.id === "browserSites")!;
    expect(row.group).toBe("variable");
    expect(row.label).toBe("브라우저 사이트 기록");
    expect(buildContextBreakdownIn({ texts, locale: "en" }).sections.find((s) => s.id === "browserSites")!.label).toBe("browser site memory");
  });
});
