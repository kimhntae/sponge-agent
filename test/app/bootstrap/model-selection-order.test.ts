import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import { LIST_MODELS_TIMEOUT_MS, type ListModelsInput } from "../../../src/adapters/providers/_common/list-models.js";
import type { ProviderCredentials } from "../../../src/contracts/providers/descriptor.js";
import type { SpongeEnv } from "../../../src/platform/config/env.js";
import { staticModelProfiles } from "../../../src/core/models/static-profiles.js";
import { modelIdForProvider, normalizeModelRef } from "../../../src/core/models/model-ref.js";

// T-130 C-40, C-44, C-45 — listing order, fallback to the built-in list, and the default model when nothing is saved.
// Family listings are faked: each reports one live model per provider, or its fallback when listed as failing.

const failing = vi.hoisted(() => new Set<string>());
const calls = vi.hoisted(() => [] as string[]);
// T-137: names a provider's fake listing reports instead of the one default live model (set per case).
const liveNames = vi.hoisted(() => new Map<string, string[]>());

// T-1730: the time limit each listing was handed.
const timeouts = vi.hoisted(() => [] as number[]);

const fakeList = async (input: ListModelsInput): Promise<ModelProfileEntry[]> => {
  calls.push(input.providerId);
  timeouts.push(input.timeoutMs);
  if (failing.has(input.providerId)) return input.fallback;
  // The anthropic prefix claims `claude-`, so its live name keeps its own id (T-137 D3 ③).
  const names = liveNames.get(input.providerId) ?? [
    input.providerId === "anthropic" ? "claude-live" : `live-${input.providerId}`,
  ];
  return names.map((name) => ({
    profileId: name,
    provider: input.providerId,
    model: name,
    isDefault: false,
    contextWindow: 1,
  }));
};

vi.mock("../../../src/adapters/providers/anthropic/models.js", () => ({ listAnthropicModels: fakeList }));
vi.mock("../../../src/adapters/providers/openai/models.js", () => ({ listOpenAIModels: fakeList }));
vi.mock("../../../src/adapters/providers/gemini/models.js", () => ({ listGeminiModels: fakeList }));

const { createProfileFetcher, getLiveModelCandidates } = await import("../../../src/app/bootstrap/model-selection.js");

const ALL_ON: ProviderCredentials = { anthropic: "a", openai: "o", google: "g", claudecode: true };
const envOf = (providers: ProviderCredentials) =>
  ({ providers, providerModels: {}, ignoredProviderModels: [] }) as unknown as SpongeEnv;
const providerRuns = (profiles: ModelProfileEntry[]) =>
  profiles.map((p) => p.provider).filter((provider, i, all) => all[i - 1] !== provider);

const dirs: string[] = [];
async function configWith(body: Record<string, unknown> | null): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "model-selection-order-"));
  dirs.push(dir);
  const path = join(dir, "sponge.config.json");
  if (body !== null) await writeFile(path, JSON.stringify(body));
  return path;
}

afterEach(async () => {
  failing.clear();
  liveNames.clear();
  calls.length = 0;
  timeouts.length = 0;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("getLiveModelCandidates — 정적 폴백 (C-40)", () => {
  it("C-40 listModels 가 실패(폴백 반환)해도 정적 후보와 같고, claudecode(static)는 조회 없이 정적만", async () => {
    failing.add("anthropic");
    failing.add("openai");
    failing.add("google");
    const result = await getLiveModelCandidates({
      selectedProviders: new Set(["anthropic", "openai", "google", "claudecode"]),
      apiKeys: { anthropic: "a", openai: "o", google: "g" },
    });
    expect(result).toEqual(staticModelProfiles(ALL_ON));
    expect(calls).not.toContain("claudecode");
  });

  it("C-40 listModels 가 성공하면 실시간 결과를 쓴다", async () => {
    const result = await getLiveModelCandidates({
      selectedProviders: new Set(["anthropic"]),
      apiKeys: { anthropic: "a" },
    });
    expect(result.map((m) => m.profileId)).toEqual(["claude-live"]);
  });
});

describe("T-1730 조회 시간 제한 — 호출자가 한 곳의 값을 넘긴다", () => {
  it("T-1730 마법사(getLiveModelCandidates)와 models.list(createProfileFetcher) 모두 LIST_MODELS_TIMEOUT_MS 를 넘긴다", async () => {
    await getLiveModelCandidates({
      selectedProviders: new Set(["anthropic", "openai", "google"]),
      apiKeys: { anthropic: "a", openai: "o", google: "g" },
    });
    expect(timeouts.length).toBe(3);
    expect(timeouts.every((t) => t === LIST_MODELS_TIMEOUT_MS)).toBe(true);

    timeouts.length = 0;
    await createProfileFetcher({ env: envOf(ALL_ON), configPath: await configWith(null) })();
    expect(timeouts.length).toBeGreaterThan(0);
    expect(timeouts.every((t) => t === LIST_MODELS_TIMEOUT_MS)).toBe(true);
  });

  it("T-1730 값은 5초", () => {
    expect(LIST_MODELS_TIMEOUT_MS).toBe(5_000);
  });
});

describe("기본 모델 fallback (C-44)", () => {
  it.each([
    ["저장된 defaultModel 없음", {}],
    ["못 찾는 defaultModel", { defaultModel: "no-such-model" }],
  ])("C-44 4 provider 전부 켬 + %s → 기본 프로필 = anthropic · claude-sonnet-5-6", async (_label, body) => {
    for (const id of ["anthropic", "openai", "google"]) failing.add(id);
    const profiles = await createProfileFetcher({ env: envOf(ALL_ON), configPath: await configWith(body) })();
    const defaults = profiles.filter((p) => p.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]).toMatchObject({ provider: "anthropic", model: "claude-sonnet-5-6" });
    expect(defaults[0]!.model).not.toBe("cc-sonnet");
  });
});

describe("실시간·위저드 목록 순서 (C-45)", () => {
  const ORDER = ["anthropic", "openai", "google", "claudecode"];

  it("C-45 createProfileFetcher — 4 provider 켬 → anthropic·openai·google·claudecode", async () => {
    const profiles = await createProfileFetcher({ env: envOf(ALL_ON), configPath: await configWith(null) })();
    expect(providerRuns(profiles)).toEqual(ORDER);
  });

  it("C-45 getLiveModelCandidates — 같은 순서", async () => {
    const result = await getLiveModelCandidates({
      selectedProviders: new Set(["claudecode", "google", "openai", "anthropic"]),
      apiKeys: { anthropic: "a", openai: "o", google: "g" },
    });
    expect(providerRuns(result)).toEqual(ORDER);
  });

  it("C-45 한 provider 조회가 실패해 정적으로 떨어져도 그 자리 순서 유지", async () => {
    failing.add("openai");
    const profiles = await createProfileFetcher({ env: envOf(ALL_ON), configPath: await configWith(null) })();
    expect(providerRuns(profiles)).toEqual(ORDER);
    const fromOpenai = profiles.filter((p) => p.provider === "openai");
    expect(fromOpenai.some((p) => p.model.startsWith("live-"))).toBe(false);

    const wizard = await getLiveModelCandidates({
      selectedProviders: new Set(ORDER),
      apiKeys: { anthropic: "a", openai: "o", google: "g" },
    });
    expect(providerRuns(wizard)).toEqual(ORDER);
  });
});

// ---------------------------------------------------------------------------
// T-137 — added models (`providers.<id>.models`), profile-id re-keying of live names (D3, D4, D10 G-6)
// ---------------------------------------------------------------------------
describe("T-137 직접 입력 models·실시간 이름 재키잉", () => {
  const envWith = (providers: ProviderCredentials, providerModels: SpongeEnv["providerModels"]) =>
    ({ providers, providerModels, ignoredProviderModels: [] }) as unknown as SpongeEnv;
  const fetchWith = async (providers: ProviderCredentials, providerModels: SpongeEnv["providerModels"]) =>
    createProfileFetcher({ env: envWith(providers, providerModels), configPath: await configWith(null) })();
  const idsOf = (profiles: ModelProfileEntry[], provider: string) =>
    profiles.filter((p) => p.provider === provider).map((p) => p.profileId);

  it("G-6 접두사가 주장하지 않는 실시간 이름은 provider:이름 으로 키가 바뀌고 model 은 업체 이름 그대로다", async () => {
    liveNames.set("anthropic", ["live-anthropic", "claude-live"]);
    const profiles = await fetchWith({ anthropic: "a" }, {});
    expect(profiles.map((p) => [p.profileId, p.model])).toEqual([
      ["anthropic:live-anthropic", "live-anthropic"],
      ["claude-live", "claude-live"],
    ]);
    expect(normalizeModelRef("anthropic:live-anthropic").provider).toBe("anthropic");
    expect(modelIdForProvider("anthropic:live-anthropic", "anthropic")).toBe("live-anthropic");
  });

  it("M1 openrouter 키 + models → 정적 후보 뒤에 openrouter:이름 이 붙는다", async () => {
    const profiles = await fetchWith({ openrouter: "k" }, { openrouter: ["x-ai/grok-4"] });
    const ids = idsOf(profiles, "openrouter");
    expect(ids.slice(0, -1)).toEqual(staticModelProfiles({ openrouter: "k" }).map((p) => p.profileId));
    expect(ids.at(-1)).toBe("openrouter:x-ai/grok-4");
    const added = profiles.at(-1)!;
    expect(added).toMatchObject({ provider: "openrouter", model: "x-ai/grok-4" });
  });

  it("M2 추가 이름이 정적 목록과 같으면 한 번만 나온다", async () => {
    const staticIds = staticModelProfiles({ openrouter: "k" }).map((p) => p.profileId);
    expect(staticIds).toContain("openrouter:~openai/gpt-mini-latest");
    const profiles = await fetchWith({ openrouter: "k" }, { openrouter: ["~openai/gpt-mini-latest"] });
    expect(idsOf(profiles, "openrouter")).toEqual(staticIds);
  });

  it("M3 실시간 목록이 있는 provider 의 models 는 실시간 목록 뒤에 붙는다", async () => {
    liveNames.set("openai", ["gpt-live-a", "gpt-live-b"]);
    const profiles = await fetchWith({ openai: "o" }, { openai: ["my-tuned", "gpt-live-a"] });
    expect(idsOf(profiles, "openai")).toEqual(["gpt-live-a", "gpt-live-b", "openai:my-tuned"]);
  });

  it("M4 기존 provider 키가 있으면 새 업체 키를 더해도 기본 프로필은 그대로다", async () => {
    failing.add("anthropic");
    failing.add("openai");
    failing.add("google");
    const before = await fetchWith(ALL_ON, {});
    const after = await fetchWith({ ...ALL_ON, openrouter: "k", deepseek: "k", groq: "k" }, {});
    expect(after.find((p) => p.isDefault)).toEqual(before.find((p) => p.isDefault));
    expect(after.filter((p) => p.isDefault)).toHaveLength(1);
    // Keyed providers come first (claudecode is keyless), so the existing keyed providers keep their place.
    const keyedBefore = before.filter((p) => p.provider !== "claudecode");
    expect(after.slice(0, keyedBefore.length)).toEqual(keyedBefore);
    expect(after.filter((p) => p.provider === "claudecode")).toEqual(before.filter((p) => p.provider === "claudecode"));
  });

  it("M5 deepseek 키 + models [deepseek-v4] → profileId 그대로, 라우팅 provider 는 deepseek", async () => {
    const profiles = await fetchWith({ deepseek: "k" }, { deepseek: ["deepseek-v4"] });
    expect(idsOf(profiles, "deepseek")).toContain("deepseek-v4");
    expect(normalizeModelRef("deepseek-v4").provider).toBe("deepseek");
  });

  it("M6 deepseek 키 + models [my-finetune] → deepseek:my-finetune, 라우팅 deepseek, executor 가 받는 id 는 my-finetune", async () => {
    const profiles = await fetchWith({ deepseek: "k" }, { deepseek: ["my-finetune"] });
    const added = profiles.find((p) => p.model === "my-finetune")!;
    expect(added.profileId).toBe("deepseek:my-finetune");
    expect(added.provider).toBe("deepseek");
    expect(normalizeModelRef(added.profileId).provider).toBe("deepseek");
    expect(modelIdForProvider(added.profileId, "deepseek")).toBe("my-finetune");
  });

  it("M11 접두사 붙인 이름과 붙이지 않은 이름이 같은 모델이면 한 번만 나온다 (정규화 뒤 중복 제거)", async () => {
    const profiles = await fetchWith({ openrouter: "k" }, { openrouter: ["openrouter:x-ai/grok-4", "x-ai/grok-4"] });
    expect(idsOf(profiles, "openrouter").filter((id) => id === "openrouter:x-ai/grok-4")).toHaveLength(1);
  });

  it("M-off 키 없는 provider 의 models 는 후보에 나오지 않는다", async () => {
    const profiles = await fetchWith({ anthropic: "a" }, { openrouter: ["x-ai/grok-4"], groq: ["llama-x"] });
    expect(profiles.some((p) => p.provider === "openrouter" || p.provider === "groq")).toBe(false);
  });

  it("M-wizard 위저드 목록(getLiveModelCandidates)은 models 를 싣지 않는다 — 설정을 쓰는 쪽이다", async () => {
    const result = await getLiveModelCandidates({
      selectedProviders: new Set(["openrouter"]),
      apiKeys: { openrouter: "k" },
    });
    expect(result.map((p) => p.profileId)).toEqual(staticModelProfiles({ openrouter: "k" }).map((p) => p.profileId));
  });
});
