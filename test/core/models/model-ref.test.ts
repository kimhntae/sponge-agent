import { describe, it, expect } from "vitest";
import { modelIdForProvider, normalizeModelRef, profileIdFor, providerOfModel, resolveCandidates } from "../../../src/core/models/model-ref.js";
import type { ProviderId } from "../../../src/contracts/providers/descriptor.js";

describe("normalizeModelRef", () => {
  it("parses provider:model colon notation", () => {
    expect(normalizeModelRef("anthropic:claude-sonnet-5")).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-5",
    });
  });
});

describe("resolveCandidates", () => {
  it("returns primary only when no fallbacks", () => {
    const result = resolveCandidates({
      primary: { provider: "anthropic", model: "claude-sonnet-5" },
    });
    expect(result).toEqual([{ provider: "anthropic", model: "claude-sonnet-5" }]);
  });

  it("returns primary then fallbacks in order", () => {
    const result = resolveCandidates({
      primary: { provider: "anthropic", model: "claude-opus-4-8" },
      fallbacks: [
        { provider: "openai", model: "gpt-4o" },
        { provider: "google", model: "gemini-2.5-flash" },
      ],
    });
    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ provider: "anthropic", model: "claude-opus-4-8" });
    expect(result[1]).toEqual({ provider: "openai", model: "gpt-4o" });
    expect(result[2]).toEqual({ provider: "google", model: "gemini-2.5-flash" });
  });

  it("deduplicates identical candidates", () => {
    const result = resolveCandidates({
      primary: { provider: "anthropic", model: "claude-sonnet-5" },
      fallbacks: [{ provider: "anthropic", model: "claude-sonnet-5" }],
    });
    expect(result).toHaveLength(1);
  });

  it("R1 T-557 aliasMap(modelAliases) 의 별칭을 fallbacks 에서 해석한다", () => {
    const result = resolveCandidates(
      { fallbacks: [{ provider: "default", model: "fast" }] },
      { fast: "anthropic:claude-haiku-4-5-20251001" },
    );
    expect(result).toEqual([{ provider: "anthropic", model: "claude-haiku-4-5-20251001" }]);
  });

  it("R2 T-557 aliasMap 에 없는 이름은 별칭으로 풀지 않는다", () => {
    const result = resolveCandidates({ fallbacks: [{ provider: "default", model: "fast" }] }, {});
    expect(result).toEqual([{ provider: "default", model: "fast" }]);
  });

  it("returns empty array when selection is empty", () => {
    expect(resolveCandidates({})).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T-115 — the prefix table now comes from the provider descriptors; inference must not change.
// ---------------------------------------------------------------------------

describe("T-115 모델 이름 → provider 추론 (기술자 접두사)", () => {
  it.each([
    ["cc-sonnet", "claudecode"],
    ["claude-sonnet-4-5", "anthropic"],
    ["claude3", "anthropic"],
    ["gpt-4o", "openai"],
    ["o1-mini", "openai"],
    ["o3", "openai"],
    ["gemini-2.5-flash", "google"],
    ["geminiX", "google"],
  ])("M1 %s → %s, model 은 입력 그대로", (raw, provider) => {
    expect(normalizeModelRef(raw)).toEqual({ provider, model: raw });
  });

  it.each(["llama-3", "mistral"])("M2 모르는 이름 %s → default", (raw) => {
    expect(normalizeModelRef(raw)).toEqual({ provider: "default", model: raw });
  });

  it("M3 콜론 표기가 접두사 추론보다 이긴다", () => {
    expect(normalizeModelRef("openai:claude-x")).toEqual({ provider: "openai", model: "claude-x" });
  });
});

describe("T-115 providerOfModel", () => {
  it.each([
    ["llama-3", undefined],
    ["mistral", undefined],
  ])("M4 %s → %s", (model, provider) => {
    expect(providerOfModel(model)).toBe(provider);
  });
});

describe("T-137 modelIdForProvider (K1–K7)", () => {
  it.each([
    ["K1", "openrouter:anthropic/claude-x", "openrouter", "anthropic/claude-x"],
    ["K2 뒤쪽 콜론 보존", "openrouter:meta-llama/llama-3.3-70b-instruct:free", "openrouter", "meta-llama/llama-3.3-70b-instruct:free"],
    ["K3", "anthropic:claude-haiku-4-5", "anthropic", "claude-haiku-4-5"],
    ["K4 openai 원문", "gpt-4o", "openai", "gpt-4o"],
    ["K4 deepseek 원문", "deepseek-chat", "deepseek", "deepseek-chat"],
    ["K5 남의 접두사는 안 뗀다", "groq:llama-3.3-70b-versatile", "openrouter", "groq:llama-3.3-70b-versatile"],
    ["K6 빈 id", "openrouter:", "openrouter", ""],
    ["K7 첫 콜론 하나만", "deepseek:x:y", "deepseek", "x:y"],
  ])("%s", (_label, raw, provider, expected) => {
    expect(modelIdForProvider(raw, provider)).toBe(expected);
  });
});

describe("T-137 profileIdFor (I7–I14)", () => {
  const roundTrip = (provider: ProviderId, name: string) => {
    const ids = profileIdFor(provider, name)!;
    expect(ids, name).toBeDefined();
    // I4: the profile id routes back to the provider; I5: and strips to the model
    expect(normalizeModelRef(ids.profileId).provider).toBe(provider);
    expect(modelIdForProvider(ids.profileId, provider)).toBe(ids.model);
    return ids;
  };

  it("I7 자기 접두사를 붙여 적어도 이중 접두사가 없다", () => {
    expect(roundTrip("openrouter", "openrouter:x-ai/grok-4")).toEqual({ profileId: "openrouter:x-ai/grok-4", model: "x-ai/grok-4" });
  });

  it("I8 deepseek:deepseek-chat → 정적 프로필과 같은 id", () => {
    expect(roundTrip("deepseek", "deepseek:deepseek-chat")).toEqual({ profileId: "deepseek-chat", model: "deepseek-chat" });
  });

  it("I9 자기 접두사로 시작하지 않는 deepseek 이름", () => {
    expect(roundTrip("deepseek", "my-finetune")).toEqual({ profileId: "deepseek:my-finetune", model: "my-finetune" });
  });

  it("I10 남의 접두사가 주장하는 이름은 together: 로 싣는다", () => {
    const ids = roundTrip("together", "deepseek-chat");
    expect(ids.profileId).toBe("together:deepseek-chat");
    expect(normalizeModelRef(ids.profileId).provider).not.toBe("deepseek");
  });

  it("I11 콜론이 든 이름", () => {
    expect(roundTrip("deepseek", "foo:bar")).toEqual({ profileId: "deepseek:foo:bar", model: "foo:bar" });
    expect(roundTrip("openrouter", "groq:llama-x")).toEqual({ profileId: "openrouter:groq:llama-x", model: "groq:llama-x" });
  });

  it("I13 빈 이름은 프로필이 없다", () => {
    expect(profileIdFor("openrouter", "openrouter:")).toBeUndefined();
    expect(profileIdFor("openrouter", "")).toBeUndefined();
  });

  it("I14 openai 이름: gpt-4o·o3-mini 는 그대로, o4-mini 는 openai:o4-mini", () => {
    expect(profileIdFor("openai", "gpt-4o")).toEqual({ profileId: "gpt-4o", model: "gpt-4o" });
    expect(profileIdFor("openai", "o3-mini")).toEqual({ profileId: "o3-mini", model: "o3-mini" });
    expect(roundTrip("openai", "o4-mini")).toEqual({ profileId: "openai:o4-mini", model: "o4-mini" });
    expect(normalizeModelRef("o4-mini").provider).toBe("default");
  });
});

describe("T-149 모델 → provider 추론 (V6)", () => {
  it("V6 MiniMax- 이름은 minimax 로 추론, 맨 kimi 이름은 어떤 provider 로도 추론되지 않는다", () => {
    expect(providerOfModel("MiniMax-M2.5")).toBe("minimax");
    expect(normalizeModelRef("MiniMax-M2.5")).toEqual({ provider: "minimax", model: "MiniMax-M2.5" });
    expect(providerOfModel("kimi-k2-thinking")).toBeUndefined();
    expect(providerOfModel("k2p5")).toBeUndefined();
    expect(normalizeModelRef("kimi-k2-thinking").provider).toBe("default");
  });

  it("V6 kimi-coding:k2p5 는 첫 콜론에서 갈린다", () => {
    expect(normalizeModelRef("kimi-coding:k2p5")).toEqual({ provider: "kimi-coding", model: "k2p5" });
    expect(profileIdFor("kimi-coding", "k2p5")).toEqual({ profileId: "kimi-coding:k2p5", model: "k2p5" });
    expect(profileIdFor("minimax", "MiniMax-M2.5")).toEqual({ profileId: "MiniMax-M2.5", model: "MiniMax-M2.5" });
  });
});
