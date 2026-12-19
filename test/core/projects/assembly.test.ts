import { describe, expect, it } from "vitest";
import {
  assembleMainContext,
  assembleSharedContext,
} from "../../../src/core/projects/assembly.js";

const stable = {
  runtimePrompt: "RUNTIME_PROMPT",
  skillsPrompt: "<available_skills>META_ONLY</available_skills>",
  projectMd: "PROJECT_IDENTITY",
};

const variable = {
  memoryMd: "MEMORY_MARKER",
  dailyLogs: "DAILY_LOG_MARKER",
  todoMd: "TODO_MARKER",
  projectHealth: "<project_health>HEALTH_MARKER</project_health>",
};

describe("assembleMainContext", () => {
  it("stable은 런타임→skills→PROJECT.md 순서를 지킨다", () => {
    const result = assembleMainContext(stable, variable);
    const s = result.stable;
    expect(s.indexOf("RUNTIME_PROMPT")).toBeLessThan(s.indexOf("META_ONLY"));
    expect(s.indexOf("META_ONLY")).toBeLessThan(s.indexOf("PROJECT_IDENTITY"));
    // 코드 프로젝트 모드 폐지(D-A5) — repo 문서 블록이 없다.
    expect(s).not.toContain("repo_instructions");
  });

  it("stable은 memory.md를 맨 끝(PROJECT.md 뒤)에 둔다", () => {
    const s = assembleMainContext(stable, variable).stable;
    expect(s.indexOf("PROJECT_IDENTITY")).toBeLessThan(s.indexOf("MEMORY_MARKER"));
    expect(s.endsWith("</project_memory>")).toBe(true);
  });

  it("variable은 일일 로그→todo→health 순서를 지키고 memory를 담지 않는다", () => {
    const result = assembleMainContext(stable, variable);
    const v = result.variable ?? "";
    expect(v).not.toContain("MEMORY_MARKER");
    expect(v.indexOf("DAILY_LOG_MARKER")).toBeLessThan(v.indexOf("TODO_MARKER"));
    expect(v.indexOf("TODO_MARKER")).toBeLessThan(v.indexOf("HEALTH_MARKER"));
  });

  it("자주 바뀌는 내용은 stable에 절대 섞이지 않는다 (캐시 prefix 보호)", () => {
    const result = assembleMainContext(stable, variable);
    expect(result.stable).not.toContain("DAILY_LOG_MARKER");
    expect(result.stable).not.toContain("TODO_MARKER");
    expect(result.stable).not.toContain("HEALTH_MARKER");
  });

  it("memory만 바꾸면 variable은 그대로, 일일 로그 등만 바꾸면 stable은 그대로다 (캐시 경계)", () => {
    const a = assembleMainContext(stable, variable);
    const memoryChanged = assembleMainContext(stable, { ...variable, memoryMd: "MEMORY_V2" });
    expect(memoryChanged.variable).toBe(a.variable);
    expect(memoryChanged.stable).not.toBe(a.stable);
    // 증류 직후에도 memory 앞쪽(런타임·skills·PROJECT.md)은 byte-identical prefix
    const cut = a.stable.indexOf("<project_memory>");
    expect(memoryChanged.stable.slice(0, cut)).toBe(a.stable.slice(0, cut));

    const logChanged = assembleMainContext(stable, {
      ...variable,
      dailyLogs: "DAILY_V2",
      todoMd: "TODO_V2",
      projectHealth: "HEALTH_V2",
    });
    expect(logChanged.stable).toBe(a.stable);
    expect(logChanged.variable).not.toBe(a.variable);
  });

  it("memory가 비면 <project_memory> 태그 자체가 없다", () => {
    const { memoryMd: _omit, ...withoutMemory } = variable;
    const baseline = assembleMainContext(stable, withoutMemory).stable;
    for (const memoryMd of [undefined, "", "  \n"]) {
      const result = assembleMainContext(stable, {
        ...withoutMemory,
        ...(memoryMd !== undefined ? { memoryMd } : {}),
      });
      expect(result.stable).toBe(baseline);
      expect(result.stable).not.toContain("<project_memory>");
    }
  });

  it("빈 variable 파트는 variable 필드 자체를 생략한다", () => {
    const result = assembleMainContext(stable, {});
    expect(result.variable).toBeUndefined();
  });

  it("빈 파트는 건너뛰고 나머지만 조립한다", () => {
    const result = assembleMainContext(
      { projectMd: "PROJECT_IDENTITY" },
      { todoMd: "TODO_MARKER" },
    );
    expect(result.stable).toContain("PROJECT_IDENTITY");
    expect(result.stable).not.toContain("RUNTIME_PROMPT");
    expect(result.variable).toContain("TODO_MARKER");
  });
});

describe("assembleSharedContext", () => {
  it("variable이 존재하지 않는다 — 개인층 입력 타입 자체가 없다", () => {
    const result = assembleSharedContext(stable);
    expect(result.variable).toBeUndefined();
    expect(result.stable).toContain("PROJECT_IDENTITY");
  });

  it("PM-15 공유 조립은 memory를 타입으로도 문자열로도 받지 못한다", () => {
    // @ts-expect-error — StableParts에는 memoryMd가 없다 (D16: 컴파일 단계 차단)
    const result = assembleSharedContext({ ...stable, memoryMd: "MEMORY_MARKER" });
    // 런타임에도 조립 대상이 아니다
    expect(result.stable).not.toContain("MEMORY_MARKER");
    expect(result.stable).not.toContain("<project_memory>");
  });
});

/**
 * 사용자 프로필 블록 (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-40~42·UP-49).
 * 프로필은 개인층 파트다 — 제3자에게 닿는 조립 함수는 타입으로도 받지 못한다.
 */
describe("사용자 프로필 블록", () => {
  const PROFILE = "# User\n\n- Name: PROFILE_MARKER";

  it("UP-40 프로필이 있으면 stable 에 <user_profile> 블록이 스킬 목록 뒤·<project> 앞에 한 번 있다", () => {
    const result = assembleMainContext(stable, { ...variable, userProfile: PROFILE });
    const s = result.stable;
    expect(s.split("<user_profile>").length - 1).toBe(1);
    expect(s.split("</user_profile>").length - 1).toBe(1);
    expect(s).toContain(`<user_profile>\n${PROFILE}\n</user_profile>`);
    expect(s.indexOf("META_ONLY")).toBeLessThan(s.indexOf("<user_profile>"));
    expect(s.indexOf("</user_profile>")).toBeLessThan(s.indexOf("<project>"));
    expect(s.indexOf("</user_profile>")).toBeLessThan(s.indexOf("MEMORY_MARKER"));
    // 자주 바뀌지 않는 내용이다 — variable 에 섞이지 않는다.
    expect(result.variable ?? "").not.toContain("PROFILE_MARKER");
  });

  it("UP-41 프로필이 없거나 비면 블록이 없고 결과가 프로필을 모르던 조립과 글자까지 같다", () => {
    const without = assembleMainContext(stable, variable);
    expect(without.stable).not.toContain("user_profile");
    for (const userProfile of [undefined, "", "   \n "]) {
      expect(assembleMainContext(stable, { ...variable, ...(userProfile === undefined ? {} : { userProfile }) })).toEqual(without);
    }
    // 변경 전의 기대 문자열 — 순서와 꼬리표가 그대로다.
    expect(without.stable).toBe(
      [
        "RUNTIME_PROMPT",
        "<available_skills>META_ONLY</available_skills>",
        "<project>\nPROJECT_IDENTITY\n</project>",
        "<project_memory>\nMEMORY_MARKER\n</project_memory>",
      ].join("\n\n"),
    );
  });

  it("PM-20 UP-42 제3자에게 닿는 조립은 프로필을 타입으로도 문자열로도 받지 못한다", () => {
    // @ts-expect-error — StableParts 에는 userProfile 이 없다 (프로필은 소유자의 것이다)
    const result = assembleSharedContext({ ...stable, userProfile: PROFILE });
    expect(result.stable).not.toContain("PROFILE_MARKER");
    expect(result.stable).not.toContain("user_profile");
  });

  it("UP-49 조립은 받은 프로필을 블록 하나로만 감싼다 — 닫는 꼬리표는 정확히 한 번", () => {
    // 꼬리표가 든 줄은 `viewUserProfile` 이 빼고 넘긴다(core/projects/user-profile.test.ts). 여기는 그 뒤의 모양이다.
    const s = assembleMainContext(stable, { ...variable, userProfile: "- Name: x" }).stable;
    expect(s.split("</user_profile>").length - 1).toBe(1);
  });
});

describe("일일 요약 배치 (일일 요약 D4)", () => {
  it("<daily_summary> 는 stable 블록의 마지막 섹션이다 — memory.md 다음, variable 에는 없다", () => {
    const result = assembleMainContext(stable, { ...variable, dailySummary: "SUMMARY_MARKER" });
    expect(result.stable.endsWith("<daily_summary>\nSUMMARY_MARKER\n</daily_summary>")).toBe(true);
    expect(result.stable.indexOf("MEMORY_MARKER")).toBeLessThan(result.stable.indexOf("SUMMARY_MARKER"));
    expect(result.variable ?? "").not.toContain("daily_summary");
  });

  it("요약이 없으면 태그 자체가 없고 stable 은 요약 도입 전과 같다", () => {
    const without = assembleMainContext(stable, variable);
    expect(`${without.stable}${without.variable ?? ""}`).not.toContain("daily_summary");
    expect(assembleMainContext(stable, { ...variable, dailySummary: "  " }).stable).toBe(without.stable);
  });

  it("일일 로그(variable)가 바뀌어도 요약이 든 stable 은 바이트까지 같다", () => {
    const a = assembleMainContext(stable, { ...variable, dailySummary: "S" });
    const b = assembleMainContext(stable, { ...variable, dailySummary: "S", dailyLogs: "DAILY_LOG_MARKER\n- one more" });
    expect(b.stable).toBe(a.stable);
    expect(b.variable).not.toBe(a.variable);
  });
});

describe("사이트 경험 블록 (T-1473 R-7)", () => {
  const sites = "SITES_MARKER";

  it("P1 <browser_sites> 는 variable 안 todo 다음·project_health 앞", () => {
    const v = assembleMainContext(stable, { ...variable, browserSites: sites }).variable ?? "";
    expect(v).toContain(`<browser_sites>\n${sites}\n</browser_sites>`);
    expect(v.indexOf("TODO_MARKER")).toBeLessThan(v.indexOf("<browser_sites>"));
    expect(v.indexOf("</browser_sites>")).toBeLessThan(v.indexOf("HEALTH_MARKER"));
  });

  it("P2 stable 에는 없다 — 기록이 바뀌어도 stable 은 같다", () => {
    const a = assembleMainContext(stable, { ...variable, browserSites: "A" });
    const b = assembleMainContext(stable, { ...variable, browserSites: "B" });
    expect(a.stable).not.toContain("<browser_sites>");
    expect(a.stable).toBe(b.stable);
  });

  it("P3 공유(제3자) 조립에는 블록이 없다", () => {
    expect(JSON.stringify(assembleSharedContext(stable))).not.toContain("browser_sites");
  });

  it("P4 비었거나 없으면 태그도 없고 기존 조립과 같다", () => {
    const base = assembleMainContext(stable, variable);
    expect(assembleMainContext(stable, { ...variable, browserSites: "  " })).toEqual(base);
    expect(base.variable).not.toContain("<browser_sites>");
  });
});
