import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

const mockGenerateContentStream = vi.fn();

vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: vi.fn().mockImplementation(function () { return {
    getGenerativeModel: vi.fn(() => ({ generateContentStream: mockGenerateContentStream })),
  }; }),
}));

function baseInput(): AttemptInput {
  return {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "gemini",
    model: "gemini-2.0-flash",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
  };
}

function streamWith(usageMetadata: Record<string, number>) {
  return {
    stream: (async function* () {
      yield { text: () => "hi", functionCalls: () => undefined };
    })(),
    response: Promise.resolve({ usageMetadata, candidates: [{ finishReason: "STOP" }] }),
  };
}

function makeExecutor() {
  return new GeminiAttemptExecutor({ apiKey: "k", model: "gemini-2.0-flash", toolPolicy: allowAllPolicy() });
}

// T-1429 — usageMetadata.cachedContentTokenCount is the cache read; promptTokenCount includes it, the contract does not.
describe("GeminiAttemptExecutor — 캐시 토큰 (T-1429)", () => {
  beforeEach(() => mockGenerateContentStream.mockReset());

  it("C1: cachedContentTokenCount 가 cacheReadTokens 로 실리고 inputTokens 에서 빠진다", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(
      streamWith({ promptTokenCount: 1000, candidatesTokenCount: 20, cachedContentTokenCount: 800 }),
    );
    const result = await makeExecutor().execute(baseInput());
    expect(result.usage).toMatchObject({ inputTokens: 200, outputTokens: 20, cacheReadTokens: 800, contextOccupiedTokens: 1000 });
  });

  it("C2: cachedContentTokenCount 가 없으면 캐시 읽기는 0", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(streamWith({ promptTokenCount: 50, candidatesTokenCount: 5 }));
    const result = await makeExecutor().execute(baseInput());
    expect(result.usage).toMatchObject({ inputTokens: 50, outputTokens: 5, cacheReadTokens: 0 });
  });
});
