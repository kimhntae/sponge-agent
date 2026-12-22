import { describe, expect, it, vi } from "vitest";

// Moved from test/platform/models/model-fetcher-anthropic.test.ts (T-130): the listing now lives in the
// anthropic family adapter and takes its fallback window from the descriptor (200k for anthropic).

const listed = [
  { id: "claude-sonnet-5-5", max_input_tokens: 1_000_000, max_tokens: 128_000 },
  { id: "claude-haiku-4-5-20251001", max_input_tokens: 200_000, max_tokens: 64_000 },
  { id: "claude-opus-6", max_input_tokens: null, max_tokens: null },
  { id: "claude-zero", max_input_tokens: null, max_tokens: 0 },
  { id: "claude-future-x", max_input_tokens: null },
  { id: "claude-fable-5-1", max_input_tokens: 1_000_000 },
];

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    models = { list: async () => ({ async *[Symbol.asyncIterator]() { for (const m of listed) yield m; } }) };
  },
}));

const { listAnthropicModels } = await import("../../../../src/adapters/providers/anthropic/models.js");
const { providerDescriptor } = await import("../../../../src/contracts/providers/descriptor.js");

const list = () =>
  listAnthropicModels({
    providerId: "anthropic",
    apiKey: "k",
    baseUrl: null,
    fallback: [],
    defaultContextWindow: providerDescriptor("anthropic").defaultContextWindow,
    timeoutMs: 5_000,
  });

describe("listAnthropicModels — contextWindow", () => {
  it("라이브 max_input_tokens가 있으면 그 값, 없으면 family 기본값, 그것도 없으면 200k", async () => {
    const result = await list();
    const byId = Object.fromEntries(result.map((p) => [p.model, p.contextWindow]));
    expect(byId["claude-sonnet-5-5"]).toBe(1_000_000);
    expect(byId["claude-haiku-4-5-20251001"]).toBe(200_000);
    expect(byId["claude-opus-6"]).toBe(1_000_000);
    expect(byId["claude-future-x"]).toBe(200_000);
  });

  it("fable은 목록에서 제외한다(기존 규칙)", async () => {
    const result = await list();
    expect(result.some((p) => p.model.includes("fable"))).toBe(false);
  });
});

describe("T-2111 호출자가 아는 창", () => {
  it("C7·C9 응답의 max_input_tokens → knownContextWindow → 계열표 → defaultContextWindow 순서", async () => {
    const windows = async (known: Record<string, number>) => {
      const result = await listAnthropicModels({
        providerId: "anthropic", apiKey: "k", baseUrl: null, fallback: [], defaultContextWindow: 77, timeoutMs: 5_000,
        knownContextWindow: (model) => known[model],
      });
      return Object.fromEntries(result.map((p) => [p.model, p.contextWindow]));
    };
    expect(await windows({ "claude-sonnet-5-5": 999, "claude-opus-6": 999 })).toMatchObject({
      "claude-sonnet-5-5": 1_000_000,
      "claude-opus-6": 999,
      "claude-future-x": 77,
    });
    expect((await windows({}))["claude-opus-6"]).toBe(1_000_000);
  });
});

describe("listAnthropicModels — maxOutputTokens (T-2057)", () => {
  it("T-2057 C5 목록이 준 max_tokens 가 모델마다 제 값으로 실린다", async () => {
    const byId = Object.fromEntries((await list()).map((p) => [p.model, p.maxOutputTokens]));
    expect(byId["claude-sonnet-5-5"]).toBe(128_000);
    expect(byId["claude-haiku-4-5-20251001"]).toBe(64_000);
  });

  it("T-2057 C6 null·0·없음이면 칸이 없고 모델은 목록에 남는다", async () => {
    const result = await list();
    for (const model of ["claude-opus-6", "claude-zero", "claude-future-x"]) {
      const entry = result.find((p) => p.model === model);
      expect(entry, model).toBeDefined();
      expect("maxOutputTokens" in entry!, model).toBe(false);
    }
  });
});
