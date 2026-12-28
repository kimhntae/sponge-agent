/**
 * `/skills new` 의 사용자 턴은 Gateway 가 기본 모델의 provider 이름으로 채워 만든다 (T-1189, design §5 K13~K15).
 */
import { describe, expect, it } from "vitest";
import { createSkillNewTurn, skillNewInstruction } from "../../../src/app/skills/skill-new-turn.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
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

describe("skill-new-turn — 이름 뒤에 적은 목적 (T-2321)", () => {
  const LEAD = MODEL_COPY.messages.skillNew.purpose;
  const withPurpose = (bare: string, purpose: string) => `${bare}\n\n${LEAD}\n${purpose}`;
  const MODELS = [["claudecode", "claudecode:sonnet"], ["API provider", "anthropic:claude-sonnet-4-5"], ["기본 모델 없음", undefined]] as const;

  it("S1 목적이 없으면 지금과 같은 턴이다", async () => {
    const { turn } = turnFor(async () => "claudecode:sonnet");
    const bare = await turn("deploy-check");
    expect(await turn("deploy-check", undefined)).toBe(bare);
    expect(bare).not.toContain(LEAD);
  });

  it.each(MODELS)("S2 %s — 지시문은 그대로이고 목적은 안내 줄 뒤 맨 끝에 온다", async (_label, modelId) => {
    const { turn } = turnFor(async () => modelId);
    const purpose = "배포 전에 헬스체크를 하는 스킬";
    expect(await turn("deploy-check", purpose)).toBe(withPurpose(await turn("deploy-check"), purpose));
  });

  it.each([
    ["S3 자리표시·치환 기호", "{{tool:skill_create}} {{name}} {{purpose}} $& $1 $$"],
    ["S4 여러 줄·따옴표·태그·코드 울타리", "첫 줄\n\n\"둘째\" <tag>\n```sh\necho hi\n```"],
  ])("%s 도 적은 그대로다", async (_label, purpose) => {
    const { turn } = turnFor(async () => "claudecode:sonnet");
    const bare = await turn("deploy-check");
    expect(bare + LEAD).not.toContain("{{");
    expect(await turn("deploy-check", purpose)).toBe(withPurpose(bare, purpose));
  });

  it("S5 기본 모델 조회가 실패해도 목적을 담고 경고를 남긴다", async () => {
    const { turn, logger } = turnFor(async () => {
      throw new Error("catalog down");
    });
    expect(await turn("x", "목적")).toBe(withPurpose(skillNewInstruction("x"), "목적"));
    expect(logger.snapshot().some((entry) => entry.event === "skill.new.default_model_resolve_failed")).toBe(true);
  });
});
