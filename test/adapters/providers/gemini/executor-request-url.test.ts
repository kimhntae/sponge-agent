import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import { listGeminiModels } from "../../../../src/adapters/providers/gemini/models.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-1553 — the real SDK (no module mock): only `fetch` is stubbed, so the URL the SDK builds from the executor's
// options is what these cases see. A gemini-family `baseUrl` is the root without the API version.

const MODEL = "gemini-2.0-flash";

function baseInput(): AttemptInput {
  return {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "google",
    model: MODEL,
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
  };
}

/** Runs one attempt against a fetch that fails, and returns the URL the SDK requested. */
async function requestedUrl(baseUrl?: string): Promise<string> {
  const fetchMock = vi.fn().mockResolvedValue(new Response("nope", { status: 500, statusText: "err" }));
  vi.stubGlobal("fetch", fetchMock);
  const executor = new GeminiAttemptExecutor({
    apiKey: "k", model: MODEL, toolPolicy: allowAllPolicy(),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
  });
  await expect(executor.execute(baseInput())).rejects.toThrow();
  expect(fetchMock).toHaveBeenCalled();
  return String(fetchMock.mock.calls[0]![0]);
}

async function listedUrl(baseUrl: string): Promise<string> {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ models: [] }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  await listGeminiModels({ providerId: "google", apiKey: "k", baseUrl, fallback: [], defaultContextWindow: 1, timeoutMs: 5_000 });
  return String(fetchMock.mock.calls[0]![0]);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GeminiAttemptExecutor — SDK 요청 URL (T-1553)", () => {
  it("T-1553 G-U1 baseUrl 이 없으면 Google 기본 루트 + v1beta 로 요청한다 (지금과 같은 URL)", async () => {
    expect((await requestedUrl()).startsWith(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:`)).toBe(true);
  });

  it("T-1553 G-U2 baseUrl 은 버전을 뺀 루트 — SDK 가 v1beta 를 한 번만 붙인다", async () => {
    const url = await requestedUrl("http://127.0.0.1:9/gw");
    expect(url.startsWith(`http://127.0.0.1:9/gw/v1beta/models/${MODEL}:`)).toBe(true);
    expect(url).not.toContain("v1beta/v1beta");
  });

  it("T-1553 X-1 같은 baseUrl 이 executor 요청과 모델 목록에 같은 접두로 쓰인다", async () => {
    const baseUrl = "http://127.0.0.1:9/gw";
    const prefix = `${baseUrl}/v1beta/`;
    expect((await requestedUrl(baseUrl)).startsWith(prefix)).toBe(true);
    expect((await listedUrl(baseUrl)).startsWith(prefix)).toBe(true);
  });
});
