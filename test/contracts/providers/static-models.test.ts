/** T-130 C-04·C-43 — static model lists and model list order. */
import { describe, expect, it } from "vitest";
import { PROVIDER_DESCRIPTORS, providerDescriptor, type ProviderId } from "../../../src/contracts/providers/descriptor.js";
import { STATIC_MODELS, modelListOrder } from "../../../src/contracts/providers/static-models.js";

const NEW_VENDORS = ["openrouter", "deepseek", "groq", "together", "fireworks"];
const ANTHROPIC_VENDORS = ["minimax", "kimi-coding"];
const LOCAL_SERVERS = ["ollama", "lmstudio", "vllm"];

describe("T-130 정적 모델 목록", () => {
  it("C-04 STATIC_MODELS 키 집합 = 기술자 id 집합", () => {
    expect(new Set(Object.keys(STATIC_MODELS))).toEqual(new Set(PROVIDER_DESCRIPTORS.map((d) => d.id)));
  });

  it("C-43 modelListOrder() = anthropic·openai·google·claudecode (기술자 순서와 다르다)", () => {
    expect(modelListOrder().filter((id) => !NEW_VENDORS.includes(id) && !ANTHROPIC_VENDORS.includes(id) && !LOCAL_SERVERS.includes(id))).toEqual([
      "anthropic", "openai", "google", "claudecode",
    ]);
    // keyed providers in descriptor order (new vendors after google, T-149 vendors after those), the keyless claudecode last
    expect(modelListOrder()).toEqual([
      "anthropic", "openai", "google", "openrouter", "deepseek", "groq", "together", "fireworks",
      "minimax", "kimi-coding", "claudecode", "ollama", "lmstudio", "vllm",
    ]);
    expect(PROVIDER_DESCRIPTORS[0]!.id).toBe("claudecode");
  });
});

describe("T-137 정적 모델 목록 (L1–L3)", () => {
  const names = (id: ProviderId) => STATIC_MODELS[id].map((m) => m.model);

  it("L2 새 5개의 목록은 D8 의 이름·순서와 같고 contextWindow 칸이 없다", () => {
    expect(names("openrouter")).toEqual(["~openai/gpt-mini-latest", "~google/gemini-flash-latest", "~deepseek/deepseek-flash-latest"]);
    expect(names("deepseek")).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    expect(names("groq")).toEqual(["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
    expect(names("together")).toEqual(["deepseek-ai/DeepSeek-V4.1-Flash", "zai-org/GLM-5.3-Flash"]);
    expect(names("fireworks")).toEqual([
      "accounts/fireworks/models/gpt-oss-120b",
      "accounts/fireworks/models/glm-5p3-flash",
    ]);
    for (const id of NEW_VENDORS) {
      for (const m of STATIC_MODELS[id as ProviderId]) expect("contextWindow" in m, `${id}/${m.model}`).toBe(false);
    }
  });
});

describe("T-149 정적 모델 목록 (M1–M3)", () => {
  const names = (id: ProviderId) => STATIC_MODELS[id].map((m) => m.model);

  it("M1 기존 9개 provider 의 목록은 main(222c2642) 리터럴과 깊게 같다", () => {
    expect(STATIC_MODELS.anthropic).toEqual([
      { model: "claude-sonnet-5-6" },
      { model: "claude-opus-5-6" },
      { model: "claude-sonnet-5-5" },
      { model: "claude-opus-5-5" },
      { model: "claude-sonnet-5" },
      { model: "claude-opus-5" },
      { model: "claude-haiku-5-5" },
      { model: "claude-haiku-4-5-20251001" },
    ]);
    expect(STATIC_MODELS.openai).toEqual([
      { model: "gpt-6-luna", contextWindow: 1_050_000 },
      { model: "gpt-6.1-terra", contextWindow: 1_050_000 },
      { model: "gpt-6.2-sol", contextWindow: 1_050_000 },
      { model: "gpt-6.3-astra", contextWindow: 1_050_000 },
    ]);
    expect(STATIC_MODELS.openai[0]!.model).toBe(providerDescriptor("openai").fallbackModel); // RS-D3
    expect(STATIC_MODELS.google).toEqual([
      { model: "gemini-2.5-flash", contextWindow: 1_048_576 },
      { model: "gemini-2.5-pro", contextWindow: 1_048_576 },
      { model: "gemini-2.5-flash-lite", contextWindow: 1_048_576 },
      { model: "gemini-3.5-flash", contextWindow: 1_048_576 },
      { model: "gemini-3.1-pro-preview", contextWindow: 1_048_576 },
      { model: "gemini-3.1-flash-lite", contextWindow: 1_048_576 },
      { model: "gemini-3-flash-preview", contextWindow: 1_048_576 },
    ]);
    expect(STATIC_MODELS.claudecode).toEqual([{ model: "cc-sonnet" }, { model: "cc-opus" }, { model: "cc-haiku" }]);
    expect(STATIC_MODELS.openrouter).toEqual([
      { model: "~openai/gpt-mini-latest" }, { model: "~google/gemini-flash-latest" }, { model: "~deepseek/deepseek-flash-latest" },
    ]);
    expect(STATIC_MODELS.deepseek).toEqual([{ model: "deepseek-flash" }, { model: "deepseek-v4-pro" }]);
    expect(STATIC_MODELS.groq).toEqual([{ model: "openai/gpt-oss-120b" }, { model: "openai/gpt-oss-20b" }]);
    expect(STATIC_MODELS.together).toEqual([
      { model: "deepseek-ai/DeepSeek-V4.1-Flash" }, { model: "zai-org/GLM-5.3-Flash" },
    ]);
    expect(STATIC_MODELS.fireworks).toEqual([
      { model: "accounts/fireworks/models/gpt-oss-120b" },
      { model: "accounts/fireworks/models/glm-5p3-flash" },
    ]);
  });

  it("M2 새 2개의 목록은 이름·순서가 같고 contextWindow 칸이 없다", () => {
    expect(names("minimax")).toEqual(["MiniMax-M3.1-Flash", "MiniMax-M3"]);
    expect(names("kimi-coding")).toEqual(["k3.1-pro", "k3.1-pro-highspeed"]);
    for (const id of ANTHROPIC_VENDORS) {
      for (const m of STATIC_MODELS[id as ProviderId]) expect("contextWindow" in m, `${id}/${m.model}`).toBe(false);
    }
  });
});
