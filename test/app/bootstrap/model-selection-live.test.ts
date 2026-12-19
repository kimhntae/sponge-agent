import { describe, expect, it, vi } from "vitest";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import type { ListModelsInput } from "../../../src/adapters/providers/_common/list-models.js";

// Moved from test/platform/config/model-catalog.test.ts (T-130): the wizard's live candidates now come from
// app/bootstrap/model-selection.ts, which calls each family adapter's listing.

const liveAnthropicModel: ModelProfileEntry = {
  profileId: "claude-opus-5",
  provider: "anthropic",
  model: "claude-opus-5",
  isDefault: false,
  contextWindow: 200_000,
};

vi.mock("../../../src/adapters/providers/anthropic/models.js", () => ({
  listAnthropicModels: vi.fn(async (input: ListModelsInput) => (input.apiKey ? [liveAnthropicModel] : input.fallback)),
}));
vi.mock("../../../src/adapters/providers/openai/models.js", () => ({
  listOpenAIModels: vi.fn(async (input: ListModelsInput) => input.fallback),
}));
vi.mock("../../../src/adapters/providers/gemini/models.js", () => ({
  listGeminiModels: vi.fn(async (input: ListModelsInput) => input.fallback),
}));

const { getLiveModelCandidates } = await import("../../../src/app/bootstrap/model-selection.js");
const { listOpenAIModels } = await import("../../../src/adapters/providers/openai/models.js");
const { modelIdForProvider, normalizeModelRef } = await import("../../../src/core/models/model-ref.js");

describe("getLiveModelCandidates()", () => {
  it("호출된 provider의 fetchFn을 사용자가 입력한 API 키로 조회해 결과를 반환", async () => {
    const result = await getLiveModelCandidates({
      selectedProviders: new Set(["anthropic"]),
      apiKeys: { anthropic: "sk-test" },
    });
    expect(result).toEqual([liveAnthropicModel]);
  });

  it("API 키가 없으면 static fallback을 반환 (fetchFn은 fallback을 그대로 반환)", async () => {
    const result = await getLiveModelCandidates({
      selectedProviders: new Set(["anthropic"]),
      apiKeys: {},
    });
    expect(result.length).toBeGreaterThan(0);
    expect(result.every((m) => m.provider === "anthropic")).toBe(true);
    expect(result).not.toEqual([liveAnthropicModel]);
  });

  it("선택되지 않은 provider는 결과에서 제외", async () => {
    const result = await getLiveModelCandidates({
      selectedProviders: new Set(["anthropic"]),
      apiKeys: { anthropic: "sk-test", openai: "sk-other" },
    });
    expect(result.every((m) => m.provider === "anthropic")).toBe(true);
  });

  it("claudecode는 fetchFn이 없어 API 키 유무와 무관하게 static 목록만 반환", async () => {
    const result = await getLiveModelCandidates({
      selectedProviders: new Set(["claudecode"]),
      apiKeys: {},
    });
    expect(result.map((m) => m.profileId)).toEqual(["cc-sonnet", "cc-opus", "cc-haiku"]);
  });

  it("anthropic·claudecode를 함께 골라도 claudecode는 별칭만 — anthropic 목록을 cc- 고정 ID로 복제하지 않는다", async () => {
    const result = await getLiveModelCandidates({
      selectedProviders: new Set(["anthropic", "claudecode"]),
      apiKeys: { anthropic: "sk-test" },
    });
    expect(result.filter((m) => m.provider === "claudecode").map((m) => m.profileId)).toEqual([
      "cc-sonnet",
      "cc-opus",
      "cc-haiku",
    ]);
    expect(result.filter((m) => m.provider === "anthropic")).toEqual([liveAnthropicModel]);
  });
});

describe("getLiveModelCandidates() — 실시간 이름의 프로필 id (T-137 I14, D10 G-6)", () => {
  const live = (model: string): ModelProfileEntry => ({
    profileId: model,
    provider: "openai",
    model,
    isDefault: false,
    contextWindow: 128_000,
  });

  it("I14 접두사가 주장하는 gpt-4o·o3-mini 는 이름 그대로, 주장되지 않는 o4-mini 는 openai:o4-mini 로 라우팅이 돌아온다", async () => {
    vi.mocked(listOpenAIModels).mockImplementationOnce(async () => [live("gpt-4o"), live("o3-mini"), live("o4-mini")]);
    const result = await getLiveModelCandidates({
      selectedProviders: new Set(["openai"]),
      apiKeys: { openai: "sk-test" },
    });
    expect(result.map((m) => m.profileId)).toEqual(["gpt-4o", "o3-mini", "openai:o4-mini"]);
    expect(result.map((m) => m.model)).toEqual(["gpt-4o", "o3-mini", "o4-mini"]);
    const rekeyed = result[2]!;
    expect(normalizeModelRef(rekeyed.profileId).provider).toBe("openai");
    expect(modelIdForProvider(rekeyed.profileId, "openai")).toBe("o4-mini");
    // Before T-137 the bare name had no prefix match and was routed to the default provider.
    expect(normalizeModelRef("o4-mini").provider).toBe("default");
  });
});

describe("getLiveModelCandidates() — 로컬 모델 서버 (T-138 L24)", () => {
  const local = (model: string): ModelProfileEntry => ({
    profileId: model,
    provider: "ollama",
    model,
    isDefault: false,
    contextWindow: 8192,
  });

  it("T-138 L24 고른 로컬 서버의 목록이 ollama:<id> 로 들어가고, 고르지 않은 로컬 서버는 조회 0회", async () => {
    vi.mocked(listOpenAIModels).mockClear();
    vi.mocked(listOpenAIModels).mockImplementationOnce(async () => [local("llama3.1"), local("qwen2.5")]);
    const result = await getLiveModelCandidates({ selectedProviders: new Set(["ollama"]), apiKeys: {} });
    expect(result.map((m) => m.profileId)).toEqual(["ollama:llama3.1", "ollama:qwen2.5"]);
    expect(listOpenAIModels).toHaveBeenCalledTimes(1);
    expect(vi.mocked(listOpenAIModels).mock.calls[0]![0]).toMatchObject({
      providerId: "ollama",
      apiKey: "sponge-local",
      baseUrl: "http://127.0.0.1:11434/v1",
    });
  });

  it("T-138 L24 로컬 서버를 하나도 안 고르면 openai-chat 목록 조회가 없다", async () => {
    vi.mocked(listOpenAIModels).mockClear();
    await getLiveModelCandidates({ selectedProviders: new Set(["anthropic"]), apiKeys: { anthropic: "sk-test" } });
    expect(listOpenAIModels).not.toHaveBeenCalled();
  });
});
