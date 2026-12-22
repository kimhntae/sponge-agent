/**
 * Static model profiles per provider. The first describe is the old `PROVIDER_REGISTRY` suite moved here
 * (T-130): the registry was split into descriptors, `STATIC_MODELS` and `staticProfilesOf`.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ProviderCredentials } from "../../../src/contracts/providers/descriptor.js";
import { isLocalModelServer, providerDescriptor } from "../../../src/contracts/providers/descriptor.js";
import { STATIC_MODELS, modelListOrder } from "../../../src/contracts/providers/static-models.js";
import {
  addedModelProfiles,
  builtInContextWindow,
  savedLocalDefaultProfile,
  savedModelProfile,
  staticModelProfiles,
  staticProfilesOf,
  withAddedModels,
} from "../../../src/core/models/static-profiles.js";
import { modelIdForProvider, normalizeModelRef } from "../../../src/core/models/model-ref.js";

const providers = modelListOrder().map((name) => ({
  name,
  descriptor: providerDescriptor(name),
  models: staticProfilesOf(name),
}));

// T-138 D1: a local model server is keyless, listed live, and has no built-in models, so the old registry
// invariants below hold for every other provider and the opposite is asserted for the servers.
const nonLocal = providers.filter((p) => !isLocalModelServer(p.descriptor));
const localServers = providers.filter((p) => isLocalModelServer(p.descriptor));

describe("정적 모델 목록 (옛 PROVIDER_REGISTRY)", () => {
  it("모든 provider는 models 배열 필수 (로컬 서버 제외 — 비어 있는 것이 정상)", () => {
    nonLocal.forEach((p) => {
      expect(p.models.length).toBeGreaterThan(0);
    });
  });

  it("모든 model의 provider 필드는 provider.name과 일치", () => {
    providers.forEach((provider) => {
      provider.models.forEach((model) => {
        expect(model.provider).toBe(provider.name);
        expect(model.isDefault).toBe(false); // Registry time: always false
      });
    });
  });

  it("실시간 조회(옛 fetchFn)가 있으면 envKey도 있어야 함 (non-null)", () => {
    nonLocal.forEach((provider) => {
      if (provider.descriptor.modelListing === "live") {
        expect(typeof provider.descriptor.keyEnvName).toBe("string");
      }
    });
  });

  it("envKey null이면 실시간 조회(옛 fetchFn) 없어야 함", () => {
    nonLocal.forEach((provider) => {
      if (provider.descriptor.keyEnvName === null) {
        expect(provider.descriptor.modelListing).not.toBe("live");
      }
    });
  });

  it("T-138 L12 로컬 서버(ollama·lmstudio·vllm)는 keyless·live·정적 프로필 0개 — 옛 불변식의 반대", () => {
    expect(localServers.map((p) => p.name)).toEqual(["ollama", "lmstudio", "vllm"]);
    localServers.forEach((p) => {
      expect(p.descriptor.keyEnvName, p.name).toBeNull();
      expect(p.descriptor.modelListing, p.name).toBe("live");
      expect(p.models, p.name).toEqual([]);
    });
    // switched on or not, no local server adds a built-in profile
    expect(staticModelProfiles({ ollama: true, lmstudio: true, vllm: true })).toEqual([]);
  });

  it("AC-9: 모든 정적 model은 양수 contextWindow를 가진다", () => {
    providers.forEach((provider) => {
      provider.models.forEach((model) => {
        expect(model.contextWindow as number).toBeGreaterThan(0);
      });
    });
  });

  it("AC-9: Opus·Sonnet·Haiku 5.5는 1M, Haiku 4.5는 200k, gpt-6-luna는 1.05M 컨텍스트 창", () => {
    const all = providers.flatMap((p) => p.models);
    const window = (id: string) => all.find((m) => m.profileId === id)?.contextWindow;
    expect(window("claude-opus-5-6")).toBe(1_000_000);
    expect(window("claude-sonnet-5-6")).toBe(1_000_000);
    expect(window("claude-opus-5")).toBe(1_000_000);
    expect(window("claude-sonnet-5-5")).toBe(1_000_000);
    expect(window("cc-opus")).toBe(1_000_000);
    expect(window("cc-sonnet")).toBe(1_000_000);
    expect(window("claude-haiku-4-5-20251001")).toBe(200_000);
    expect(window("claude-haiku-5-5")).toBe(1_000_000);
    expect(window("cc-haiku")).toBe(1_000_000);
    expect(window("gpt-6-luna")).toBe(1_050_000);
  });
});

describe("T-130 staticModelProfiles = 기준값 staticCandidates", () => {
  const baseline = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../../fixtures/provider-layer-baseline.json"), "utf8"),
  ) as { staticCandidates: Record<string, unknown[]> };
  const inputs: Record<string, ProviderCredentials> = {
    all: { claudecode: true, anthropic: "k", openai: "k", google: "k" },
    anthropic: { anthropic: "k" },
    openai: { openai: "k" },
    google: { google: "k" },
    claudecode: { claudecode: true },
    none: {},
  };

  it("C-16 6입력 모두 기준값과 deep equal (순서·contextWindow 포함)", () => {
    expect(Object.keys(inputs).sort()).toEqual(Object.keys(baseline.staticCandidates).sort());
    for (const [name, credentials] of Object.entries(inputs)) {
      expect(staticModelProfiles(credentials), name).toEqual(baseline.staticCandidates[name]);
    }
  });
});

describe("T-137 프로필 id (I1–I6·I14) 와 직접 입력 모델 (M1·M2·M11)", () => {
  const gateways = ["openrouter", "groq", "together", "fireworks"] as const;
  const everyone: ProviderCredentials = {
    claudecode: true, anthropic: "k", openai: "k", google: "k",
    openrouter: "k", deepseek: "k", groq: "k", together: "k", fireworks: "k",
  };

  it("I1 기존 4개 + deepseek 의 정적 프로필은 profileId === model", () => {
    for (const id of ["anthropic", "openai", "google", "claudecode", "deepseek"] as const) {
      for (const p of staticProfilesOf(id)) expect(p.profileId, `${id}/${p.model}`).toBe(p.model);
    }
  });

  it("I2 게이트웨이·호스팅 4곳은 <provider>:<model> 이고 model 은 업체 원래 id", () => {
    const entry = staticProfilesOf("openrouter").find((p) => p.model === "~openai/gpt-mini-latest");
    expect(entry).toMatchObject({ profileId: "openrouter:~openai/gpt-mini-latest", provider: "openrouter", model: "~openai/gpt-mini-latest" });
    for (const id of gateways) {
      for (const p of staticProfilesOf(id)) expect(p.profileId, `${id}/${p.model}`).toBe(`${id}:${p.model}`);
    }
  });

  it("I3 같은 업체 id 를 두 게이트웨이가 가져도 profileId 가 겹치지 않는다", () => {
    const a = withAddedModels("openrouter", [], ["meta-llama/x"]);
    const b = withAddedModels("together", [], ["meta-llama/x"]);
    expect(a[0]!.profileId).not.toBe(b[0]!.profileId);
  });

  it("I4·I5 게이트웨이 profileId 는 그 게이트웨이로 라우팅되고 model 칸으로 되돌아온다", () => {
    for (const id of gateways) {
      for (const p of staticProfilesOf(id)) {
        expect(normalizeModelRef(p.profileId).provider, p.profileId).toBe(id);
        expect(modelIdForProvider(p.profileId, id), p.profileId).toBe(p.model);
      }
    }
  });

  it("I6 전체 정적 프로필에 profileId 중복이 없다", () => {
    const all = staticModelProfiles(everyone);
    expect(new Set(all.map((p) => p.profileId)).size).toBe(all.length);
  });

  it("I14 withAddedModels 는 실시간 목록을 profileIdFor 로 다시 매긴다 (o4-mini → openai:o4-mini)", () => {
    const live = ["gpt-4o", "o3-mini", "o4-mini"].map((model) => ({
      profileId: model, provider: "openai", model, isDefault: false, contextWindow: 128_000,
    }));
    expect(withAddedModels("openai", live).map((p) => [p.profileId, p.model])).toEqual([
      ["gpt-4o", "gpt-4o"],
      ["o3-mini", "o3-mini"],
      ["openai:o4-mini", "o4-mini"],
    ]);
  });

  it("M1 openrouter 키 + models 는 정적 후보 뒤에 openrouter:<name> 으로 붙는다", () => {
    const list = staticModelProfiles({ openrouter: "k" }, { openrouter: ["x-ai/grok-4"] });
    const statics = staticProfilesOf("openrouter");
    expect(list.slice(0, statics.length)).toEqual(statics);
    expect(list[list.length - 1]).toMatchObject({ profileId: "openrouter:x-ai/grok-4", provider: "openrouter", model: "x-ai/grok-4" });
    expect(list).toHaveLength(statics.length + 1);
  });

  it("M2 정적 목록과 같은 이름은 한 번만 나온다", () => {
    const list = staticModelProfiles({ openrouter: "k" }, { openrouter: ["~openai/gpt-mini-latest"] });
    expect(list.filter((p) => p.profileId === "openrouter:~openai/gpt-mini-latest")).toHaveLength(1);
    expect(list).toHaveLength(staticProfilesOf("openrouter").length);
  });

  it("M11 접두사를 붙인 이름과 붙이지 않은 이름은 중복으로 센다", () => {
    const list = staticModelProfiles({ openrouter: "k" }, { openrouter: ["openrouter:x-ai/grok-4", "x-ai/grok-4"] });
    expect(list.filter((p) => p.profileId === "openrouter:x-ai/grok-4")).toHaveLength(1);
  });

  it("직접 입력 모델은 켜진 provider 에만 붙는다", () => {
    expect(staticModelProfiles({ openai: "k" }, { openrouter: ["x-ai/grok-4"] }).some((p) => p.provider === "openrouter")).toBe(false);
  });
});

describe("T-149 anthropic-messages 업체 정적 프로필 (M4)", () => {
  it("M4 새 업체 모델의 context window 는 기술자 기본값, claude 이름의 기존 값은 그대로", () => {
    const window = (provider: "minimax" | "kimi-coding", model: string) =>
      staticProfilesOf(provider).find((p) => p.model === model)?.contextWindow;
    expect(window("minimax", "MiniMax-M3")).toBe(200_000);
    expect(window("minimax", "MiniMax-M3.1-Flash")).toBe(200_000);
    expect(window("kimi-coding", "k3.1-pro")).toBe(262_144);
    expect(window("kimi-coding", "k3.1-pro-highspeed")).toBe(262_144);
    const anthropic = staticProfilesOf("anthropic");
    expect(anthropic.find((p) => p.model === "claude-opus-5")?.contextWindow).toBe(1_000_000);
    expect(anthropic.find((p) => p.model === "claude-haiku-4-5-20251001")?.contextWindow).toBe(200_000);
  });
});

describe("T-138 로컬 서버 프로필 (L12–L14)", () => {
  it("T-138 L13 직접 입력 모델은 <provider>:<name> 프로필이 되고 창은 설정값 ?? 8192", () => {
    expect(staticModelProfiles({ ollama: true }, { ollama: ["llama3.1"] })).toEqual([
      { profileId: "ollama:llama3.1", provider: "ollama", model: "llama3.1", isDefault: false, contextWindow: 8192 },
    ]);
    expect(
      staticModelProfiles({ ollama: true }, { ollama: ["llama3.1"] }, { ollama: { contextWindow: 32768 } })[0]!.contextWindow,
    ).toBe(32768);
    // another server's setting does not leak
    expect(
      addedModelProfiles({ vllm: true }, { vllm: ["m"] }, { ollama: { contextWindow: 32768 } })[0]!.contextWindow,
    ).toBe(8192);
  });

  it("T-138 L14 savedLocalDefaultProfile: 켜진 로컬 서버의 저장된 기본 모델이 정적 목록에 없으면 프로필 하나", () => {
    const profile = savedLocalDefaultProfile({ ollama: true }, "ollama:llama3.1", []);
    expect(profile).toEqual({
      profileId: "ollama:llama3.1", provider: "ollama", model: "llama3.1", isDefault: false, contextWindow: 8192,
    });
    expect(savedLocalDefaultProfile({ ollama: true }, "ollama:llama3.1", [], { ollama: { contextWindow: 32768 } })!.contextWindow).toBe(32768);
    // the name may itself contain colons (ollama tags)
    expect(savedLocalDefaultProfile({ ollama: true }, "ollama:llama3.1:8b", [])).toMatchObject({
      profileId: "ollama:llama3.1:8b", model: "llama3.1:8b",
    });
  });

  it("T-138 L14 savedLocalDefaultProfile: 꺼짐·이미 있음·로컬 아님·저장값 없음이면 undefined", () => {
    expect(savedLocalDefaultProfile({}, "ollama:llama3.1", [])).toBeUndefined();
    expect(savedLocalDefaultProfile({ vllm: true }, "ollama:llama3.1", [])).toBeUndefined();
    const builtIn = staticModelProfiles({ ollama: true }, { ollama: ["llama3.1"] });
    expect(savedLocalDefaultProfile({ ollama: true }, "ollama:llama3.1", builtIn)).toBeUndefined();
    expect(savedLocalDefaultProfile({ openrouter: "k" }, "openrouter:openai/gpt-4o", [])).toBeUndefined();
    expect(savedLocalDefaultProfile({ anthropic: "k" }, "claude-sonnet-5-5", [])).toBeUndefined();
    expect(savedLocalDefaultProfile({ ollama: true }, null, [])).toBeUndefined();
    expect(savedLocalDefaultProfile({ ollama: true }, "", [])).toBeUndefined();
  });
});

describe("내장 목록의 컨텍스트 창 (T-2111)", () => {
  const builtIn = STATIC_MODELS.openai[0]!;
  const vendorDefault = providerDescriptor("openai").defaultContextWindow;
  const similar = [`${builtIn.model}-2026-01-01`, builtIn.model.toUpperCase(), builtIn.model.slice(0, -1)];
  const addedWindow = (name: string) => withAddedModels("openai", [], [name])[0]!.contextWindow;

  it("C1 정확히 같은 ID 면 내장 목록에 적힌 창", () => {
    expect(builtIn.contextWindow).not.toBe(vendorDefault);
    for (const entry of STATIC_MODELS.openai) {
      expect(builtInContextWindow("openai", entry.model), entry.model).toBe(entry.contextWindow);
    }
  });

  it.each(similar)("C2 비슷할 뿐인 이름 %s 는 추측하지 않고 업체 기본값", (name) => {
    expect(builtInContextWindow("openai", name)).toBeUndefined();
    expect(addedWindow(name)).toBe(vendorDefault);
  });

  it("C3 다른 업체로 물으면 값이 없다", () => {
    expect(builtInContextWindow("google", builtIn.model)).toBeUndefined();
    expect(builtInContextWindow("anthropic", builtIn.model)).toBeUndefined();
  });

  it("C4 받은 값 → 내장 창 → 계열표 → 업체 기본값 순서", () => {
    const given = { profileId: builtIn.model, provider: "openai", model: builtIn.model, isDefault: false, contextWindow: 7 };
    expect(withAddedModels("openai", [given])[0]!.contextWindow).toBe(7);
    expect(addedWindow(builtIn.model)).toBe(builtIn.contextWindow);
    expect(withAddedModels("anthropic", [], ["claude-opus-6"])[0]!.contextWindow).toBe(1_000_000);
    expect(addedWindow("gpt-unknown")).toBe(vendorDefault);
  });

  it("C13 설정에 더한 모델도 내장 ID 면 내장 창", () => {
    const windows = addedModelProfiles({ openai: "k" }, { openai: [builtIn.model, "gpt-unknown"] }).map((p) => p.contextWindow);
    expect(windows).toEqual([builtIn.contextWindow, vendorDefault]);
  });

  it("C14 저장한 모델의 프로필도 내장 ID 면 내장 창", () => {
    expect(savedModelProfile(builtIn.model, () => true)!.contextWindow).toBe(builtIn.contextWindow);
    expect(savedModelProfile("gpt-unknown", () => true)!.contextWindow).toBe(vendorDefault);
  });
});

describe("withAddedModels — 목록이 준 출력 최대치 (T-2057)", () => {
  const live = (provider: string, model: string, maxOutputTokens?: number) => ({
    profileId: model, provider, model, isDefault: false, contextWindow: 200_000,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  });

  it("T-2057 C3 값이 있는 항목은 프로필 id 를 다시 매겨도 값이 남는다", () => {
    expect(withAddedModels("anthropic", [live("anthropic", "claude-haiku-5-5", 128_000)])[0]!.maxOutputTokens).toBe(128_000);
    const rekeyed = withAddedModels("openai", [live("openai", "o4-mini", 64_000)])[0]!;
    expect(rekeyed).toMatchObject({ profileId: "openai:o4-mini", maxOutputTokens: 64_000 });
  });

  it("T-2057 C4 값이 없는 항목과 직접 더한 모델에는 칸 자체가 없다", () => {
    const list = withAddedModels("anthropic", [live("anthropic", "claude-haiku-5-5")], ["claude-mine"]);
    expect(list).toHaveLength(2);
    for (const entry of list) expect("maxOutputTokens" in entry, entry.model).toBe(false);
  });
});
