import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { OpenAIAttemptExecutor } from "../../../../src/adapters/providers/openai/executor.js";
import { makeTextStream } from "../../../fixtures/mock-openai-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

const mockCreate = vi.fn();

vi.mock("openai", () => ({
  default: vi.fn().mockImplementation(function () { return {
    chat: { completions: { create: mockCreate } },
  }; }),
}));

function baseInput(): AttemptInput {
  return {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "openai",
    model: "gpt-4o",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
  };
}

function makeExecutor() {
  return new OpenAIAttemptExecutor({ apiKey: "sk-test", model: "gpt-4o", toolPolicy: allowAllPolicy() });
}

// T-1429 — prompt_tokens_details.cached_tokens is the cache read; prompt_tokens includes it, the contract does not.
describe("OpenAIAttemptExecutor — 캐시 토큰 (T-1429)", () => {
  beforeEach(() => mockCreate.mockReset());

  it("C1: cached_tokens 가 cacheReadTokens 로 실리고 inputTokens 에서 빠진다", async () => {
    mockCreate.mockResolvedValueOnce(
      makeTextStream(["hi"], { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 800 } }),
    );
    const result = await makeExecutor().execute(baseInput());
    expect(result.usage).toMatchObject({ inputTokens: 200, outputTokens: 20, cacheReadTokens: 800, contextOccupiedTokens: 1000 });
  });

  it("C2: prompt_tokens_details 가 없으면 캐시 읽기는 0", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["hi"], { prompt_tokens: 50, completion_tokens: 5 }));
    const result = await makeExecutor().execute(baseInput());
    expect(result.usage).toMatchObject({ inputTokens: 50, outputTokens: 5, cacheReadTokens: 0 });
  });

  it("C3: cached_tokens 가 prompt_tokens 보다 크게 와도 inputTokens 는 음수가 되지 않는다", async () => {
    mockCreate.mockResolvedValueOnce(
      makeTextStream(["hi"], { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 30 } }),
    );
    const result = await makeExecutor().execute(baseInput());
    expect(result.usage).toMatchObject({ inputTokens: 0, cacheReadTokens: 10 });
  });
});
