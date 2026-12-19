import { describe, expect, it, vi } from "vitest";
import type { ModelProfileEntry } from "../../../../src/contracts/gateway/payloads.js";

// T-130 C-20 — a failing listing returns the caller's fallback unchanged; a listed model with no window of its
// own and no family default takes the caller's `defaultContextWindow`.

const state = vi.hoisted(() => ({ fail: true }));

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    models = {
      list: async () => {
        if (state.fail) throw new Error("401");
        return { async *[Symbol.asyncIterator]() { yield { id: "claude-future-x", max_input_tokens: null }; } };
      },
    };
  },
}));

const { listAnthropicModels } = await import("../../../../src/adapters/providers/anthropic/models.js");

const fallback: ModelProfileEntry[] = [
  { profileId: "claude-sonnet-5-5", provider: "anthropic", model: "claude-sonnet-5-5", isDefault: false, contextWindow: 1_000_000 },
];

describe("listAnthropicModels — 실패·기본 창 (C-20)", () => {
  it("조회가 실패하면 fallback 을 그대로 반환", async () => {
    state.fail = true;
    const result = await listAnthropicModels({ providerId: "anthropic", apiKey: "k", baseUrl: null, fallback, defaultContextWindow: 200_000, timeoutMs: 5_000 });
    expect(result).toBe(fallback);
  });

  it("창 크기 정보가 없는 모델은 호출자의 defaultContextWindow, 라벨은 providerId", async () => {
    state.fail = false;
    const result = await listAnthropicModels({ providerId: "acme", apiKey: "k", baseUrl: null, fallback, defaultContextWindow: 77_000, timeoutMs: 5_000 });
    expect(result).toEqual([
      { profileId: "claude-future-x", provider: "acme", model: "claude-future-x", isDefault: false, contextWindow: 77_000 },
    ]);
  });
});
