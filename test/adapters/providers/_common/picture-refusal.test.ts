import { describe, it, expect } from "vitest";
import { isBadRequest, PictureRefusalMemory } from "../../../../src/adapters/providers/_common/picture-refusal.js";

// T-1870 — 그림 거절의 판정은 숫자 status 400 만 읽는다(문구는 읽지 않는다). 기억은 provider·모델 쌍 단위.

describe("isBadRequest", () => {
  it("R1 숫자 status 400 만 참", () => {
    expect(isBadRequest({ status: 400 })).toBe(true);
    expect(isBadRequest(Object.assign(new Error("Invalid content type. image_url is only supported by certain models."), { status: 400 }))).toBe(true);
  });

  it("R2 그 밖은 모두 거짓 — 다른 status·문자열 status·status 없는 오류·null·문자열", () => {
    for (const status of [401, 413, 422, 429, 500]) expect(isBadRequest({ status })).toBe(false);
    expect(isBadRequest({ status: "400" })).toBe(false);
    expect(isBadRequest(new Error("image input is not supported"))).toBe(false);
    expect(isBadRequest(null)).toBe(false);
    expect(isBadRequest(undefined)).toBe(false);
    expect(isBadRequest("400")).toBe(false);
  });
});

describe("PictureRefusalMemory", () => {
  it("R3 기억한 provider·모델 쌍만 거절로 읽는다", () => {
    const memory = new PictureRefusalMemory();
    expect(memory.refuses("ollama", "llama3")).toBe(false);
    memory.remember("ollama", "llama3");
    expect(memory.refuses("ollama", "llama3")).toBe(true);
    expect(memory.refuses("openai", "llama3")).toBe(false);
    expect(memory.refuses("ollama", "llama3.1")).toBe(false);
  });

  it("R4 두 기억은 서로 갈린다 — 조립마다 하나", () => {
    const a = new PictureRefusalMemory();
    const b = new PictureRefusalMemory();
    a.remember("ollama", "llama3");
    expect(b.refuses("ollama", "llama3")).toBe(false);
  });
});
