/**
 * `/skills new` 의 사용자 턴은 Gateway 가 기본 모델의 provider 이름으로 채워 만든다 (T-1189, design §5 K13~K15).
 */
import { describe, expect, it } from "vitest";
import { createSkillNewTurn, skillNewInstruction } from "../../../src/app/skills/skill-new-turn.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

function turnFor(resolveDefaultModelId: () => Promise<string | undefined>) {
  const logger = new InMemoryStructuredLogger();
  return { turn: createSkillNewTurn({ resolveDefaultModelId, logger }), logger };
}

describe("skill-new-turn (T-1189)", () => {
  it("K13 기본 모델이 claudecode 면 문장의 도구 이름이 MCP 이름이다", async () => {
    const { turn } = turnFor(async () => "claudecode:sonnet");
    const text = await turn("deploy-check");
    expect(text).toContain("mcp__sponge__skill_create");
    expect(text).toContain('"deploy-check"');
    expect(text).not.toContain("{{");
  });

  it("K14 기본 모델이 API provider 면 맨 이름이다", async () => {
    const { turn } = turnFor(async () => "anthropic:claude-sonnet-4-5");
    const text = await turn("deploy-check");
    expect(text).toMatch(/(?<![A-Za-z0-9_])skill_create(?![A-Za-z0-9_])/);
    expect(text).not.toContain("mcp__sponge__");
    expect(text).toContain('"deploy-check"');
    expect(text).not.toContain("{{");
  });

  it("K15 기본 모델이 없으면 맨 이름(API 이름)으로 만들고 예외를 내지 않는다", async () => {
    const { turn } = turnFor(async () => undefined);
    const text = await turn("x");
    expect(text).toContain("skill_create");
    expect(text).not.toContain("mcp__sponge__");
    expect(text).not.toContain("{{");
  });

  it("K15 기본 모델 조회가 실패해도 맨 이름으로 만들고 경고를 남긴다", async () => {
    const { turn, logger } = turnFor(async () => {
      throw new Error("catalog down");
    });
    const text = await turn("x");
    expect(text).toContain("skill_create");
    expect(text).not.toContain("{{");
    expect(logger.snapshot().some((entry) => entry.event === "skill.new.default_model_resolve_failed")).toBe(true);
  });

  it("L-07 문장 함수는 언어를 받지 않는다 — 기본 이름 규칙은 내부 이름", () => {
    expect(skillNewInstruction("x")).toContain("skill_create");
    expect(skillNewInstruction("x")).not.toContain("{{");
  });
});
