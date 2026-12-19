import { describe, expect, it } from "vitest";
import { providerDescriptor } from "../../../src/contracts/providers/descriptor.js";
import { providerEndpoint, type ProviderSettings } from "../../../src/contracts/providers/endpoint.js";

describe("providerEndpoint (T-138 D3)", () => {
  it("T-138 L9 설정의 contextWindow 가 기술자 값을 이긴다", () => {
    expect(providerEndpoint("ollama", { ollama: { contextWindow: 32768 } })).toEqual({
      baseUrl: "http://127.0.0.1:11434/v1",
      contextWindow: 32768,
    });
  });

  it("T-138 L9 설정의 baseUrl 이 기술자 값을 이긴다", () => {
    expect(providerEndpoint("vllm", { vllm: { baseUrl: "http://10.0.0.9:8000/v1" } })).toEqual({
      baseUrl: "http://10.0.0.9:8000/v1",
      contextWindow: 8192,
    });
  });

  it("T-138 L9 설정이 없으면 기술자 값(8192·기본 URL)", () => {
    expect(providerEndpoint("ollama")).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", contextWindow: 8192 });
    expect(providerEndpoint("lmstudio", {})).toEqual({ baseUrl: "http://127.0.0.1:1234/v1", contextWindow: 8192 });
    expect(providerEndpoint("vllm", {})).toEqual({ baseUrl: "http://127.0.0.1:8000/v1", contextWindow: 8192 });
  });

  it("T-138 L9 다른 id 의 설정은 이 provider 에 새지 않는다", () => {
    const settings: ProviderSettings = { lmstudio: { baseUrl: "http://other/v1", contextWindow: 99 } };
    expect(providerEndpoint("ollama", settings)).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", contextWindow: 8192 });
  });

  it("T-138 L9 입력 객체를 바꾸지 않는다", () => {
    const settings: ProviderSettings = { ollama: { contextWindow: 4096 } };
    const snapshot = JSON.stringify(settings);
    providerEndpoint("ollama", settings);
    providerEndpoint("vllm", settings);
    expect(JSON.stringify(settings)).toBe(snapshot);
  });

  it("T-138 L9 기본 URL 이 없는 기존 provider 는 baseUrl null(SDK 기본)·기술자 창을 돌려준다", () => {
    expect(providerEndpoint("openai")).toEqual({ baseUrl: null, contextWindow: providerDescriptor("openai").defaultContextWindow });
  });
});
