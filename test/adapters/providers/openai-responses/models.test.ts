import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfileEntry } from "../../../../src/contracts/gateway/payloads.js";

// T-2107 — OpenAI's own catalog: only what can hold a conversation over the Responses API stays. The names come from
// the model pages, https://developers.openai.com/api/docs/models/all (read 2026-12-19).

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

const { listOpenAIResponsesModels } = await import("../../../../src/adapters/providers/openai-responses/models.js");

const fallback: ModelProfileEntry[] = [
  { profileId: "gpt-6-luna", provider: "openai", model: "gpt-6-luna", isDefault: false, contextWindow: 1 },
];
const list = async (ids: string[], owner = "openai") => {
  state.data = ids.map((id, i) => ({ id, owned_by: owner, created: i }));
  return listOpenAIResponsesModels({
    providerId: "openai", apiKey: "k", baseUrl: null, fallback, defaultContextWindow: 123_456, timeoutMs: 5_000,
  });
};
const names = async (ids: string[]) => (await list(ids)).map((p) => p.model);

describe("listOpenAIResponsesModels (T-2107)", () => {
  beforeEach(() => {
    state.fail = false;
    state.ctor.length = 0;
  });

  it("RS-M1 글 대화를 하는 모델은 남고 최신순, 창은 호출자의 기본값", async () => {
    const keep = [
      "gpt-3.5-turbo", "gpt-4", "gpt-4o-mini", "gpt-4o", "o3-mini", "o3", "o4-mini", "gpt-5.4", "gpt-6-luna",
      "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra",
    ];
    const listed = await list(keep);
    expect(listed.map((p) => p.model)).toEqual([...keep].reverse());
    expect(listed.every((p) => p.contextWindow === 123_456 && p.provider === "openai")).toBe(true);
  });

  it.each([
    "gpt-4o-audio-preview", "gpt-audio-1.5", "gpt-4o-realtime-preview", "gpt-realtime-2.1-mini", "gpt-live-1.1", "gpt-live-1",
    "gpt-4o-mini-tts", "gpt-4o-transcribe", "gpt-4o-transcribe-diarize", "gpt-transcribe", "gpt-image-1", "gpt-image-2.6-flare",
    "gpt-4o-search-preview", "gpt-3.5-turbo-instruct", "o3-deep-research", "o4-mini-deep-research", "o1-mini", "o1-preview",
  ])("RS-M2 %s 는 빠진다", async (id) => {
    expect(await names([id, "gpt-6-luna"])).toEqual(["gpt-6-luna"]);
  });

  it("RS-M3 날짜가 붙은 이름도 같은 규칙", async () => {
    expect(
      await names(["o1-mini-2024-09-12", "o1-preview-2024-09-12", "gpt-4o-audio-preview-2024-12-17", "gpt-4o-2024-08-06"]),
    ).toEqual(["gpt-4o-2024-08-06"]);
  });

  it("RS-M4 남의 모델과 gpt-/o<n> 이 아닌 것은 빠진다", async () => {
    expect(await list(["gpt-x"], "someone-else")).toBe(fallback);
    expect(await names(["text-embedding-3-small", "gpt-6-luna"])).toEqual(["gpt-6-luna"]);
  });

  it("RS-M5 조회 실패·남은 것 0개면 정적 목록, 호출은 5초·재시도 0", async () => {
    expect(await list(["text-embedding-3-small"])).toBe(fallback);
    state.fail = true;
    expect(await list(["gpt-6-luna"])).toBe(fallback);
    expect(state.ctor[0]).toMatchObject({ apiKey: "k", timeout: 5_000, maxRetries: 0 });
  });
});
