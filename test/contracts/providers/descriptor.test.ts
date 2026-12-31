import { describe, expect, expectTypeOf, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToString } from "ink";
import { ApiKeyStep } from "../../../src/adapters/channels/cli/components/setup/ApiKeyStep.js";
import { setupText } from "../../../src/adapters/channels/cli/components/setup/setup-text.js";
import {
  providerDescriptor,
  type ProviderApi,
  type ProviderId,
  MCP_BRIDGE_PROVIDER_ID,
  PROVIDER_DESCRIPTORS,
  PROVIDER_IDS,
  isProviderId,
  findProviderDescriptor,
  providerKeyEnvNames,
  stripProviderModelPrefix,
} from "../../../src/contracts/providers/descriptor.js";
import { STATIC_MODELS, modelListOrder } from "../../../src/contracts/providers/static-models.js";

const ids = PROVIDER_DESCRIPTORS.map((descriptor) => descriptor.id);

describe("provider 기술자 (T-115)", () => {
  it("D1 순서는 claudecode → anthropic → openai → google (default 라우팅이 이 순서를 따른다)", () => {
    expect(ids.slice(0, 4)).toEqual(["claudecode", "anthropic", "openai", "google"]);
    expect(ids.slice(4, 9)).toEqual(["openrouter", "deepseek", "groq", "together", "fireworks"]);
    expect(ids.slice(9, 11)).toEqual(["minimax", "kimi-coding"]);
    // T-138: the local model servers are appended last, so no existing default destination moves.
    expect(ids.slice(11)).toEqual(["ollama", "lmstudio", "vllm"]);
  });

  it("D2 기술자 id 집합 = PROVIDER_IDS = isProviderId 가 받는 집합, 중복 없음", () => {
    expect([...PROVIDER_IDS]).toEqual(ids);
    expect(ids.every((id) => isProviderId(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("D3 기술자 id 집합 = 모델 목록 순서(옛 PROVIDER_REGISTRY)의 provider 집합", () => {
    expect(new Set(ids)).toEqual(new Set(modelListOrder()));
  });

  it("D4 키 env 이름", () => {
    expect(Object.fromEntries(PROVIDER_DESCRIPTORS.slice(0, 4).map((d) => [d.id, d.keyEnvName]))).toEqual({
      claudecode: null,
      anthropic: "ANTHROPIC_API_KEY",
      openai: "OPENAI_API_KEY",
      google: "GOOGLE_API_KEY",
    });
    expect(Object.fromEntries(PROVIDER_DESCRIPTORS.slice(4, 9).map((d) => [d.id, d.keyEnvName]))).toEqual({
      openrouter: "OPENROUTER_API_KEY",
      deepseek: "DEEPSEEK_API_KEY",
      groq: "GROQ_API_KEY",
      together: "TOGETHER_API_KEY",
      fireworks: "FIREWORKS_API_KEY",
    });
    expect(Object.fromEntries(PROVIDER_DESCRIPTORS.slice(9, 11).map((d) => [d.id, d.keyEnvName]))).toEqual({
      minimax: "MINIMAX_API_KEY",
      "kimi-coding": "KIMI_API_KEY",
    });
    expect(Object.fromEntries(PROVIDER_DESCRIPTORS.slice(11).map((d) => [d.id, d.keyEnvName]))).toEqual({
      ollama: null,
      lmstudio: null,
      vllm: null,
    });
    expect(providerKeyEnvNames().slice(0, 3)).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY"]);
    expect(providerKeyEnvNames().slice(3, 8)).toEqual([
      "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "GROQ_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY",
    ]);
    expect(providerKeyEnvNames().slice(8)).toEqual(["MINIMAX_API_KEY", "KIMI_API_KEY"]);
  });

  it("D5 모델 접두사 = 옛 추론 표", () => {
    const prefixes = Object.fromEntries(PROVIDER_DESCRIPTORS.slice(0, 4).map((d) => [d.id, new Set(d.modelPrefixes)]));
    expect(prefixes).toEqual({
      claudecode: new Set(["cc-"]),
      anthropic: new Set(["claude"]),
      openai: new Set(["gpt-", "o1", "o3"]),
      google: new Set(["gemini"]),
    });
    // T-137: gateways and hosts claim no prefix; only deepseek does.
    expect(Object.fromEntries(PROVIDER_DESCRIPTORS.slice(4, 9).map((d) => [d.id, new Set(d.modelPrefixes)]))).toEqual({
      openrouter: new Set(),
      deepseek: new Set(["deepseek-"]),
      groq: new Set(),
      together: new Set(),
      fireworks: new Set(),
    });
    // T-149: minimax claims MiniMax-; kimi-coding claims none (Moonshot's own API uses kimi- names too).
    expect(Object.fromEntries(PROVIDER_DESCRIPTORS.slice(9, 11).map((d) => [d.id, new Set(d.modelPrefixes)]))).toEqual({
      minimax: new Set(["MiniMax-"]),
      "kimi-coding": new Set(),
    });
    // T-138: local servers serve whatever the user loaded, so they claim no prefix.
    expect(Object.fromEntries(PROVIDER_DESCRIPTORS.slice(11).map((d) => [d.id, new Set(d.modelPrefixes)]))).toEqual({
      ollama: new Set(),
      lmstudio: new Set(),
      vllm: new Set(),
    });
  });

  it("D6 표시 이름은 비어 있지 않다", () => {
    for (const descriptor of PROVIDER_DESCRIPTORS) expect(descriptor.displayName.trim()).not.toBe("");
  });
});

describe("T-120 claudecode 전용 지식의 기술자 필드", () => {
  it("CK-10 tierBeforeVersion — claude 계열만 true", () => {
    expect(Object.fromEntries(PROVIDER_DESCRIPTORS.slice(0, 4).map((d) => [d.id, d.tierBeforeVersion]))).toEqual({
      claudecode: true,
      anthropic: true,
      openai: false,
      google: false,
    });
    for (const d of PROVIDER_DESCRIPTORS.slice(4)) expect(d.tierBeforeVersion, d.id).toBe(false);
  });

  it("CK-11 modelIdPrefix — claudecode 만 cc-", () => {
    expect(Object.fromEntries(PROVIDER_DESCRIPTORS.slice(0, 4).map((d) => [d.id, d.modelIdPrefix]))).toEqual({
      claudecode: "cc-",
      anthropic: null,
      openai: null,
      google: null,
    });
    for (const d of PROVIDER_DESCRIPTORS.slice(4)) expect(d.modelIdPrefix, d.id).toBeNull();
  });

  it("CK-12 findProviderDescriptor 는 아는 id 의 기술자를 준다", () => {
    expect(findProviderDescriptor("claudecode")?.id).toBe("claudecode");
    expect(findProviderDescriptor("google")?.id).toBe("google");
  });

  it("CK-13 findProviderDescriptor 는 모르는 값에 undefined (throw 없음)", () => {
    for (const label of ["default", "gemini", "", "foo"]) expect(findProviderDescriptor(label)).toBeUndefined();
  });

  it.each([
    ["cc-sonnet", "sonnet"],
    ["cc-claude-sonnet-5", "claude-sonnet-5"],
    ["claude-sonnet-5", "claude-sonnet-5"],
    ["gpt-5", "gpt-5"],
    ["gemini-2.5-pro", "gemini-2.5-pro"],
    ["xcc-foo", "xcc-foo"],
  ])("CK-14 stripProviderModelPrefix(%s) → %s", (input, expected) => {
    expect(stripProviderModelPrefix(input)).toBe(expected);
  });

  it("CK-15 MCP_BRIDGE_PROVIDER_ID 는 claudecode 이고 기술자 id 다", () => {
    expect(MCP_BRIDGE_PROVIDER_ID).toBe("claudecode");
    expect(ids).toContain(MCP_BRIDGE_PROVIDER_ID);
  });
});

const t130 = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "../../fixtures/provider-layer-baseline.json"), "utf8"),
) as {
  credentialPatterns: { name: string; source: string; flags: string }[];
  contextDefaults: Record<string, number>;
  wizardLabels: {
    providerStep: { id: string; label: string; hint: string | null }[];
    apiKeyStep: { id: string; label: string }[];
  };
};
const byId = (id: string) => providerDescriptor(id as ProviderId);

describe("T-130 기술자 칸", () => {
  it("T-2160 anthropic 의 fallbackModel 은 정적 목록의 첫 항목이다", () => {
    expect(byId("anthropic").fallbackModel).toBe(STATIC_MODELS.anthropic[0]!.model);
  });

  it("C-01 새 칸의 값이 설계표와 같다", () => {
    expect(PROVIDER_DESCRIPTORS.slice(0, 4).map((d) => [d.id, d.api])).toEqual([
      ["claudecode", "claude-cli"],
      ["anthropic", "anthropic-messages"],
      ["openai", "openai-responses"],
      ["google", "gemini"],
    ]);
    for (const d of PROVIDER_DESCRIPTORS.slice(0, 4)) {
      expect(d.defaultBaseUrl).toBeNull();
      expect(d.setupGroup).toBe("primary");
      expect(d.modelListing).toBe(d.id === "claudecode" ? "static" : "live");
    }
    expect(byId("anthropic").fallbackModel).toBe("claude-sonnet-5-6");
    expect(byId("openai").fallbackModel).toBe("gpt-6-luna");
    expect(byId("google").fallbackModel).toBe("gemini-3.5-flash-lite");
    expect(byId("claudecode").fallbackModel).toBeNull();
    for (const id of ["anthropic", "openai", "google"]) {
      expect(byId(id).defaultContextWindow).toBe(t130.contextDefaults[id]);
    }
    expect(byId("claudecode").defaultContextWindow).toBe(200000);
    expect(byId("claudecode").keyPattern).toBeNull();
    const keyShape = (id: string) => {
      const { name, pattern } = byId(id).keyPattern!;
      return { name, source: pattern.source, flags: pattern.flags };
    };
    expect(keyShape("anthropic")).toEqual(t130.credentialPatterns.find((c) => c.name === "anthropic_api_key")!);
    // openai·google 은 T-130 뒤에 새 키 형식을 더했다 — 기준 파일은 그때의 기록이라 두고 여기 적는다.
    expect(keyShape("google")).toEqual({
      name: "google_api_key",
      source: String.raw`AIza[0-9A-Za-z_-]{30,}|(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))AQ\.[A-Za-z0-9_-]{30,}`,
      flags: "",
    });
    // SK-5: 키 모양은 그대로이고 앞에 왼쪽 경계만 붙었다(T-2264).
    const openaiKey =
      "sk-(?:[A-Za-z0-9]{20,}|(?:proj|svcacct|admin)-(?=[A-Za-z0-9_-]{0,200}[A-Z])(?=[A-Za-z0-9_-]{0,200}[0-9])[A-Za-z0-9_-]{40,})";
    const leftBoundary = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrt]|\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2}|%[0-9A-Fa-f]{2}|\[(?:[0-9;?]{1,20}[A-Za-z]|[HJKm])))`;
    expect(keyShape("openai")).toEqual({ name: "openai_api_key", source: leftBoundary + openaiKey, flags: "" });
  });

  it("C-02 setupLabel·keyHint·keyLabel 이 기준값 화면 라벨과 같다", () => {
    for (const base of t130.wizardLabels.providerStep) {
      expect(byId(base.id).setupLabel).toBe(base.label);
      expect(byId(base.id).keyHint).toBe(base.hint);
    }
    expect(byId("anthropic").keyLabel).toBe("Anthropic");
    expect(byId("openai").keyLabel).toBe("OpenAI");
    expect(byId("google").keyLabel).toBe("Google");
    const text = setupText("en");
    for (const base of t130.wizardLabels.apiKeyStep) {
      const frame = renderToString(
        React.createElement(ApiKeyStep as React.FC<Record<string, unknown>>, {
          provider: base.id, currentValue: "", kept: false, index: 0, total: 1, error: null, attempted: false,
          onKeep: () => {}, onSubmit: () => {}, onPrev: () => {}, text,
        }),
        { columns: 100 },
      );
      expect(frame, `ApiKeyStep ${base.id}`).toContain(base.label);
    }
  });

  it("C-03 ProviderId·ProviderApi 타입", () => {
    expectTypeOf<ProviderId>().toEqualTypeOf<
      "claudecode" | "anthropic" | "openai" | "google" | "openrouter" | "deepseek" | "groq" | "together" | "fireworks"
      | "minimax" | "kimi-coding" | "ollama" | "lmstudio" | "vllm"
    >();
    expectTypeOf<ProviderApi>().toEqualTypeOf<"anthropic-messages" | "openai-responses" | "openai-chat" | "gemini" | "claude-cli">();
  });
});

describe("T-2107 OpenAI 의 두 계열", () => {
  it("RS-D1 openai-responses 는 openai 하나, openai-chat 은 모두 자기 주소가 있다", () => {
    expect(PROVIDER_DESCRIPTORS.filter((d) => d.api === "openai-responses").map((d) => d.id)).toEqual(["openai"]);
    for (const d of PROVIDER_DESCRIPTORS.filter((d) => d.api === "openai-chat")) expect(d.defaultBaseUrl, d.id).not.toBeNull();
  });
});

describe("T-137 openai-chat 업체 기술자 (S1–S4)", () => {
  const vendors = {
    openrouter: { url: "https://openrouter.ai/api/v1", env: "OPENROUTER_API_KEY", group: "gateway", fallback: "~openai/gpt-mini-latest" },
    deepseek: { url: "https://api.deepseek.com", env: "DEEPSEEK_API_KEY", group: "primary", fallback: "deepseek-flash" },
    groq: { url: "https://api.groq.com/openai/v1", env: "GROQ_API_KEY", group: "gateway", fallback: "openai/gpt-oss-120b" },
    together: { url: "https://api.together.xyz/v1", env: "TOGETHER_API_KEY", group: "gateway", fallback: "deepseek-ai/DeepSeek-V4.1-Flash" },
    fireworks: { url: "https://api.fireworks.ai/inference/v1", env: "FIREWORKS_API_KEY", group: "gateway", fallback: "accounts/fireworks/models/gpt-oss-120b" },
  } as const;

  it("S2 새 5개의 칸 값", () => {
    for (const [id, v] of Object.entries(vendors)) {
      const d = byId(id);
      expect(d.api, id).toBe("openai-chat");
      expect(d.defaultBaseUrl, id).toBe(v.url);
      expect(d.modelListing, id).toBe("static");
      expect(d.tierBeforeVersion, id).toBe(false);
      expect(d.defaultContextWindow, id).toBe(131072);
    }
  });

  it("S3 setupGroup: deepseek 만 primary, 나머지는 gateway", () => {
    for (const [id, v] of Object.entries(vendors)) {
      expect(byId(id).setupGroup, id).toBe(v.group);
    }
  });

  it("S4 fallbackModel 은 각자 정적 목록의 첫 항목", () => {
    for (const [id, v] of Object.entries(vendors)) {
      expect(byId(id).fallbackModel, id).toBe(v.fallback);
      expect(STATIC_MODELS[id as ProviderId][0]!.model, id).toBe(v.fallback);
    }
  });
});

describe("T-149 anthropic-messages 업체 기술자", () => {
  const byIdOf = (id: string) => PROVIDER_DESCRIPTORS.find((d) => d.id === id)!;
  const vendors = {
    minimax: { url: "https://api.minimax.io/anthropic", env: "MINIMAX_API_KEY", label: "MiniMax", window: 200000, fallback: "MiniMax-M3.1-Flash" },
    "kimi-coding": { url: "https://api.kimi.com/coding", env: "KIMI_API_KEY", label: "Kimi Coding", window: 262144, fallback: "k3.1-pro" },
  } as const;

  it("V2 두 줄의 칸 값", () => {
    for (const [id, v] of Object.entries(vendors)) {
      const d = byIdOf(id);
      expect(d.api, id).toBe("anthropic-messages");
      expect(d.defaultBaseUrl, id).toBe(v.url);
      expect(d.modelListing, id).toBe("static");
      expect(d.tierBeforeVersion, id).toBe(false);
      expect(d.modelIdPrefix, id).toBeNull();
      expect(d.setupGroup, id).toBe("primary");
      expect(d.displayName, id).toBe(v.label);
      expect(d.keyLabel, id).toBe(v.label);
      expect(d.setupLabel, id).toBe(v.label);
      expect(d.keyHint, id).toBeNull();
      expect(d.keyPattern, id).toBeNull();
      expect(d.defaultContextWindow, id).toBe(v.window);
    }
  });

  it("V4 fallbackModel 은 각자 정적 목록의 첫 항목", () => {
    for (const [id, v] of Object.entries(vendors)) {
      expect(byIdOf(id).fallbackModel, id).toBe(v.fallback);
      expect(STATIC_MODELS[id as ProviderId][0]!.model, id).toBe(v.fallback);
    }
  });
});

describe("T-138 로컬 모델 서버 기술자", () => {
  const local = {
    ollama: "http://127.0.0.1:11434/v1",
    lmstudio: "http://127.0.0.1:1234/v1",
    vllm: "http://127.0.0.1:8000/v1",
  } as const;

  it("T-138 L1 기술자 id 순서: main 의 11개 뒤에 ollama·lmstudio·vllm 이 끝에 온다", () => {
    expect(ids).toEqual([
      "claudecode", "anthropic", "openai", "google", "openrouter", "deepseek", "groq", "together", "fireworks",
      "minimax", "kimi-coding",
      "ollama", "lmstudio", "vllm",
    ]);
  });

  it("T-138 L1 setupGroup \"local\" 묶음은 정확히 세 id 이고 다른 묶음에는 들어가지 않는다", () => {
    const grouped = (group: string) => PROVIDER_DESCRIPTORS.filter((d) => d.setupGroup === group).map((d) => d.id);
    expect(grouped("local")).toEqual(["ollama", "lmstudio", "vllm"]);
    expect(grouped("primary")).toEqual(["claudecode", "anthropic", "openai", "google", "deepseek", "minimax", "kimi-coding"]);
    expect(grouped("gateway")).toEqual(["openrouter", "groq", "together", "fireworks"]);
  });

  it("T-138 L3 세 기술자의 값", () => {
    for (const [id, url] of Object.entries(local)) {
      const d = byId(id);
      expect(d.defaultBaseUrl, id).toBe(url);
      expect(d.defaultBaseUrl, id).not.toContain("localhost");
      expect(d.api, id).toBe("openai-chat");
      expect(d.modelListing, id).toBe("live");
      expect(d.defaultContextWindow, id).toBe(8192);
      expect(d.fallbackModel, id).toBeNull();
      expect(d.keyPattern, id).toBeNull();
      expect(d.keyHint, id).toBeNull();
      expect([...d.modelPrefixes], id).toEqual([]);
      expect(STATIC_MODELS[id as ProviderId], id).toEqual([]);
    }
  });

  it("T-138 L3 키 env 이름 집합에 새 원소가 없다", () => {
    expect(providerKeyEnvNames()).toEqual([
      "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY",
      "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "GROQ_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY",
      "MINIMAX_API_KEY", "KIMI_API_KEY",
    ]);
  });
});

describe("T-2057 출력 한도를 빼도 되는 업체", () => {
  it("T-2057 C22 공식 문서로 확인한 ollama 하나뿐이다", () => {
    expect(PROVIDER_DESCRIPTORS.filter((d) => d.outputLimitOmittable === true).map((d) => d.id)).toEqual(["ollama"]);
  });
});

describe("T-2229 U5 사용자 사진을 받는 provider", () => {
  it("T-2410 T1 사용자의 PDF 는 원본을 읽는 것이 실측된 업체에만, 그 한도까지 간다", () => {
    expect(PROVIDER_DESCRIPTORS.flatMap((d) => (d.turnPdf ? [[d.id, d.turnPdf.maxBytes]] : []))).toEqual(
      expect.arrayContaining([["claudecode", 18_000_000], ["anthropic", 20_971_520], ["google", 20_971_520]]),
    );
    expect(PROVIDER_DESCRIPTORS.filter((d) => d.turnPdf)).toHaveLength(3);
  });

  it("anthropic wire 의 다른 서버(minimax·kimi-coding)를 뺀 모두다 (T-2230)", () => {
    expect(PROVIDER_DESCRIPTORS.filter((d) => d.takesTurnPictures).map((d) => d.id)).toEqual([
      "claudecode", "anthropic", "openai", "google",
      "openrouter", "deepseek", "groq", "together", "fireworks", "ollama", "lmstudio", "vllm",
    ]);
  });
});

describe("T-2330 여러 업체가 쓰는 키 모양", () => {
  it("WG-20 sharedShape 는 openai 만이고, 키 모양의 이름은 키 env 이름과 짝이 맞는다", () => {
    expect(PROVIDER_DESCRIPTORS.filter((d) => d.keyPattern?.sharedShape === true).map((d) => d.id)).toEqual(["openai"]);
    // The security audit names a key in a provider's field from the env name, so the two must agree.
    for (const d of PROVIDER_DESCRIPTORS) {
      if (d.keyPattern) expect(d.keyPattern.name, d.id).toBe(d.keyEnvName?.toLowerCase());
    }
  });
});
