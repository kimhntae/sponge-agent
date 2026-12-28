import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderCredentials, ProviderId } from "../../../src/contracts/providers/descriptor.js";
import type { ProviderSettings } from "../../../src/contracts/providers/endpoint.js";
import type { SpongeEnv } from "../../../src/platform/config/env.js";

// T-2111 — the window of a model picked from a live listing, through the real listing adapters: only the SDKs and
// `fetch` are faked, and no listing here gives a window.

const ids = vi.hoisted(() => ({ list: [] as string[] }));
const page = vi.hoisted(() => () => {
  const data = ids.list.map((id) => ({ id, owned_by: "openai", created: 1, max_input_tokens: null }));
  return { data, async *[Symbol.asyncIterator]() { yield* data; } };
});
vi.mock("openai", () => ({ default: class { models = { list: async () => page() }; } }));
vi.mock("@anthropic-ai/sdk", () => ({ default: class { models = { list: async () => page() }; } }));

const { createProfileFetcher } = await import("../../../src/app/bootstrap/model-selection.js");
const { STATIC_MODELS } = await import("../../../src/contracts/providers/static-models.js");
const { providerDescriptor } = await import("../../../src/contracts/providers/descriptor.js");
const { staticProfilesOf } = await import("../../../src/core/models/static-profiles.js");

async function windowsOf(id: ProviderId, models: string[], providerSettings: ProviderSettings = {}) {
  ids.list = models;
  const providers: ProviderCredentials = { [id]: providerDescriptor(id).keyEnvName === null ? true : "k" };
  const env = { providers, providerModels: {}, providerSettings, ignoredProviderModels: [] } as unknown as SpongeEnv;
  const profiles = await createProfileFetcher({ env, configPath: "/nonexistent/sponge.config.json" })();
  return Object.fromEntries(profiles.map((p) => [p.model, p.contextWindow]));
}

beforeEach(() => {
  vi.stubGlobal("fetch", async () => ({
    ok: true,
    json: async () => ({
      models: ids.list.map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] })),
    }),
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("실시간 목록에서 고른 모델의 컨텍스트 창 (T-2111)", () => {
  it("C10 OpenAI: 내장 목록에 있는 모델은 내장 창, 없는 모델은 업체 기본값", async () => {
    const builtIn = STATIC_MODELS.openai;
    const windows = await windowsOf("openai", [...builtIn.map((m) => m.model), "gpt-9-unknown"]);
    for (const m of builtIn) expect(windows[m.model], m.model).toBe(m.contextWindow);
    expect(windows["gpt-9-unknown"]).toBe(providerDescriptor("openai").defaultContextWindow);
  });

  // Google's own default equals its built-in windows, so the setting makes the two tell apart.
  it.each([
    ["google", "gemini-3.5-flash-lite", "gemini-3.5-unknown"],
    ["anthropic", "claude-sonnet-5-5", "claude-unknown-x"],
  ] as const)("C11 %s 도 같다 — 내장 모델 %s 는 내장 목록에서 골랐을 때와 같은 창", async (id, known, unknown) => {
    const builtIn = staticProfilesOf(id).find((p) => p.model === known)!;
    const windows = await windowsOf(id, [known, unknown], { [id]: { contextWindow: 64_000 } });
    expect(windows).toEqual({ [known]: builtIn.contextWindow, [unknown]: 64_000 });
  });

  it.each(["ollama", "lmstudio", "vllm"] as const)("C12 로컬 서버 %s 는 설정한 contextWindow 그대로", async (id) => {
    expect(await windowsOf(id, ["llama3.1", "gpt-6-luna"], { [id]: { contextWindow: 32_768 } })).toEqual({
      "llama3.1": 32_768,
      "gpt-6-luna": 32_768,
    });
  });

  it("C15 providers.openai.contextWindow 를 적어도 내장 모델은 내장 창, 없는 모델만 설정값", async () => {
    const builtIn = STATIC_MODELS.openai[0]!;
    const windows = await windowsOf("openai", [builtIn.model, "gpt-9-unknown"], { openai: { contextWindow: 64_000 } });
    expect(windows).toEqual({ [builtIn.model]: builtIn.contextWindow, "gpt-9-unknown": 64_000 });
  });
});
