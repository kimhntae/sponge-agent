import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_ALIASES, mergeAliases } from "../../../src/platform/config/model-alias.js";

describe("DEFAULT_MODEL_ALIASES", () => {
  it("opus, sonnet, haiku 세 개 alias를 포함해야 함", () => {
    expect(DEFAULT_MODEL_ALIASES).toMatchObject({
      opus: "claude-opus-5-6",
      sonnet: "claude-sonnet-5-6",
      haiku: "claude-haiku-5-5",
    });
  });
});

describe("mergeAliases()", () => {
  it("rawConfig에 modelAliases 없으면 DEFAULT_MODEL_ALIASES만 반환", () => {
    expect(mergeAliases({})).toEqual(DEFAULT_MODEL_ALIASES);
  });

  it("config alias가 DEFAULT보다 우선 (opus 오버라이드)", () => {
    const result = mergeAliases({ modelAliases: { opus: "gpt-4o" } });
    expect(result.opus).toBe("gpt-4o");
    expect(result.sonnet).toBe("claude-sonnet-5-6");
  });

  it("새 alias 추가 (fast, smart)", () => {
    const result = mergeAliases({
      modelAliases: { fast: "claude-haiku-4-5-20251001", smart: "claude-opus-4-8" },
    });
    expect(result.fast).toBe("claude-haiku-4-5-20251001");
    expect(result.smart).toBe("claude-opus-4-8");
    expect(result.opus).toBe("claude-opus-5-6");
  });

  it("haiku 를 4.5 로 고정한 설정은 그대로다 (T-2042)", () => {
    const pinned = mergeAliases({ modelAliases: { haiku: "claude-haiku-4-5-20251001" } });
    expect(pinned.haiku).toBe("claude-haiku-4-5-20251001");
  });

  it("modelAliases 값이 string이 아닌 항목은 무시", () => {
    const result = mergeAliases({ modelAliases: { bad: 123, good: "claude-sonnet-5" } });
    expect(result.good).toBe("claude-sonnet-5");
    expect("bad" in result).toBe(false);
  });

  it("modelAliases가 배열이면 무시하고 DEFAULT 반환", () => {
    expect(mergeAliases({ modelAliases: ["wrong"] })).toEqual(DEFAULT_MODEL_ALIASES);
  });
});

describe("DEFAULT_MODEL_ALIASES — 최신 모델", () => {
  it("sonnet·opus 별칭은 5.6을 가리킨다", async () => {
    const { DEFAULT_MODEL_ALIASES } = await import("../../../src/platform/config/model-alias.js");
    expect(DEFAULT_MODEL_ALIASES["sonnet"]).toBe("claude-sonnet-5-6");
    expect(DEFAULT_MODEL_ALIASES["opus"]).toBe("claude-opus-5-6");
  });
});

describe("mergeAliases — 라이브 해석 우선순위", () => {
  it("라이브 해석이 내장 기본값을 덮는다", async () => {
    const { mergeAliases } = await import("../../../src/platform/config/model-alias.js");
    expect(mergeAliases({}, { sonnet: "claude-sonnet-6" }).sonnet).toBe("claude-sonnet-6");
    expect(mergeAliases({}, { sonnet: "claude-sonnet-6" }).opus).toBe("claude-opus-5-6");
  });

  it("config modelAliases가 라이브 해석보다 우선한다 (사용자 고정)", async () => {
    const { mergeAliases } = await import("../../../src/platform/config/model-alias.js");
    const out = mergeAliases({ modelAliases: { sonnet: "claude-sonnet-4-6" } }, { sonnet: "claude-sonnet-6" });
    expect(out.sonnet).toBe("claude-sonnet-4-6");
  });
});
