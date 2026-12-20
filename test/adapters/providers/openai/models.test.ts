import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfileEntry } from "../../../../src/contracts/gateway/payloads.js";

// T-130 C-20 — the listing every OpenAI-shaped server answers: sorted newest first, the window comes from the caller's
// default, and any failure returns the caller's fallback. OpenAI's own filter is tested in openai-responses (T-2107).

const state = vi.hoisted(() => ({
  data: [] as Array<{ id: string; owned_by: string; created: number }>,
  fail: false,
  ctor: [] as unknown[],
}));

vi.mock("openai", () => ({
  default: class {
    constructor(options: unknown) {
      state.ctor.push(options);
    }
    models = {
      list: async () => {
        if (state.fail) throw new Error("network down");
        const data = state.data;
        return { data, async *[Symbol.asyncIterator]() { for (const m of data) yield m; } };
      },
    };
  },
}));

const { listOpenAIModels } = await import("../../../../src/adapters/providers/openai/models.js");
const { LIST_MODELS_TIMEOUT_MS } = await import("../../../../src/adapters/providers/_common/list-models.js");

const fallback: ModelProfileEntry[] = [
  { profileId: "gpt-4o", provider: "openai", model: "gpt-4o", isDefault: false, contextWindow: 128_000 },
];
const list = (over: Partial<Parameters<typeof listOpenAIModels>[0]> = {}) =>
  listOpenAIModels({ providerId: "openai", apiKey: "k", baseUrl: null, fallback, defaultContextWindow: 128_000, timeoutMs: LIST_MODELS_TIMEOUT_MS, ...over });

beforeEach(() => {
  state.fail = false;
  state.ctor.length = 0;
  state.data = [
    { id: "gpt-4o", owned_by: "openai", created: 100 },
    { id: "o3", owned_by: "openai", created: 300 },
    { id: "gpt-5", owned_by: "openai", created: 200 },
    { id: "text-embedding-3", owned_by: "openai", created: 400 },
    { id: "gpt-x", owned_by: "someone-else", created: 500 },
  ];
});

describe("listOpenAIModels (C-20)", () => {
  it("서버가 준 모델을 거르지 않고 최신(created)순으로 · 창 크기는 호출자의 defaultContextWindow", async () => {
    const result = await list({ defaultContextWindow: 123_456 });
    expect(result.map((p) => p.model)).toEqual(["gpt-x", "text-embedding-3", "o3", "gpt-5", "gpt-4o"]);
    expect(result.every((p) => p.contextWindow === 123_456)).toBe(true);
  });

  it("providerId 를 라벨로, baseUrl 은 SDK baseURL 로", async () => {
    const result = await list({ providerId: "acme", baseUrl: "https://x.test/v1" });
    expect(result.every((p) => p.provider === "acme")).toBe(true);
    expect(state.ctor[0]).toMatchObject({ apiKey: "k", baseURL: "https://x.test/v1" });
  });

  it("조회가 실패하면 fallback 을 그대로 반환", async () => {
    state.fail = true;
    expect(await list()).toBe(fallback);
  });

  it("모델이 0개면 fallback 을 반환", async () => {
    state.data = [];
    expect(await list()).toBe(fallback);
  });
});

describe("T-138 L17 로컬 서버의 목록은 거르지 않는다", () => {
  const localModels = [
    { id: "llama3.1", owned_by: "library", created: 100 },
    { id: "qwen2.5", owned_by: "library", created: 300 },
    { id: "nomic-embed-text", owned_by: "library", created: 200 },
  ];

  it("T-138 L17 로컬 엔드포인트면 llama3.1·qwen2.5·nomic-embed-text 셋 다 남는다 · 호출은 5초·재시도 0", async () => {
    state.data = localModels;
    const result = await list({ providerId: "ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "sponge-local" });
    expect(result.map((p) => p.model).sort()).toEqual(["llama3.1", "nomic-embed-text", "qwen2.5"]);
    expect(result.every((p) => p.provider === "ollama")).toBe(true);
    expect(state.ctor[0]).toMatchObject({ baseURL: "http://127.0.0.1:11434/v1", timeout: 5_000, maxRetries: 0 });
  });
});

describe("T-2111 호출자가 아는 창", () => {
  it("C5 knownContextWindow 가 아는 모델은 그 값, 모르는 모델은 defaultContextWindow", async () => {
    const result = await list({ knownContextWindow: (model) => (model === "gpt-5" ? 999 : undefined) });
    const byId = Object.fromEntries(result.map((p) => [p.model, p.contextWindow]));
    expect(byId).toMatchObject({ "gpt-5": 999, "gpt-4o": 128_000, o3: 128_000 });
  });
});
