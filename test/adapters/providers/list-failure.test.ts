import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import type { ListFailure } from "../../../src/adapters/providers/_common/list-models.js";

// T-157 — every family's live listing reports why it fell back (reason/status only) and still returns `fallback`.

const sdk = vi.hoisted(() => ({ list: async (): Promise<unknown> => ({}) }));

vi.mock("@anthropic-ai/sdk", () => ({ default: class { models = { list: () => sdk.list() }; } }));
vi.mock("openai", () => ({ default: class { models = { list: () => sdk.list() }; } }));

const { listAnthropicModels } = await import("../../../src/adapters/providers/anthropic/models.js");
const { listOpenAIModels } = await import("../../../src/adapters/providers/openai/models.js");
const { listOpenAIResponsesModels } = await import("../../../src/adapters/providers/openai-responses/models.js");
const { listGeminiModels } = await import("../../../src/adapters/providers/gemini/models.js");

const fallback: ModelProfileEntry[] = [
  { profileId: "fb", provider: "p", model: "fb", isDefault: false, contextWindow: 1 },
];
const emptyPage = { data: [], async *[Symbol.asyncIterator]() { /* none */ } };

async function run(fn: typeof listAnthropicModels) {
  const failures: ListFailure[] = [];
  const out = await fn({
    providerId: "p", apiKey: "sk-secret", baseUrl: null, fallback, defaultContextWindow: 1, timeoutMs: 5_000,
    onFailure: (f) => failures.push(f),
  });
  return { out, failures };
}

describe("T-157 sdk families", () => {
  for (const [name, fn] of [
    ["anthropic", listAnthropicModels], ["openai", listOpenAIModels], ["openai-responses", listOpenAIResponsesModels],
  ] as const) {
    it(`${name}: network error -> network`, async () => {
      sdk.list = async () => { throw new Error("ECONNREFUSED sk-secret"); };
      const { out, failures } = await run(fn);
      expect(out).toBe(fallback);
      expect(failures).toEqual([{ reason: "network" }]);
    });
    it(`${name}: timeout -> timeout`, async () => {
      sdk.list = async () => { throw Object.assign(new Error("t"), { name: "APIConnectionTimeoutError" }); };
      expect((await run(fn)).failures).toEqual([{ reason: "timeout" }]);
    });
    it(`${name}: T-2220 C2a cut by the listing's own signal -> timeout`, async () => {
      class APIUserAbortError extends Error {}
      sdk.list = async () => { throw new APIUserAbortError("Request was aborted."); };
      const { out, failures } = await run(fn);
      expect(out).toBe(fallback);
      expect(failures).toEqual([{ reason: "timeout" }]);
    });
    it(`${name}: 401 -> auth`, async () => {
      sdk.list = async () => { throw Object.assign(new Error("401"), { status: 401 }); };
      const { out, failures } = await run(fn);
      expect(out).toBe(fallback);
      expect(failures).toEqual([{ reason: "auth", status: 401 }]);
    });
    it(`${name}: 500 -> http`, async () => {
      sdk.list = async () => { throw Object.assign(new Error("500"), { status: 500 }); };
      expect((await run(fn)).failures).toEqual([{ reason: "http", status: 500 }]);
    });
    it(`${name}: empty list -> empty`, async () => {
      sdk.list = async () => emptyPage;
      const { out, failures } = await run(fn);
      expect(out).toBe(fallback);
      expect(failures).toEqual([{ reason: "empty" }]);
    });
  }
});

describe("T-157 gemini (fetch)", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => { vi.restoreAllMocks(); });
  afterEach(() => { globalThis.fetch = realFetch; });
  const stub = (impl: () => Promise<Response>) => { globalThis.fetch = vi.fn(impl) as unknown as typeof fetch; };

  it("exception -> network", async () => {
    stub(async () => { throw new TypeError("fetch failed"); });
    const { out, failures } = await run(listGeminiModels);
    expect(out).toBe(fallback);
    expect(failures).toEqual([{ reason: "network" }]);
  });
  it("401 -> auth", async () => {
    stub(async () => new Response("denied", { status: 401 }));
    const { out, failures } = await run(listGeminiModels);
    expect(out).toBe(fallback);
    expect(failures).toEqual([{ reason: "auth", status: 401 }]);
  });
  it("200 empty -> empty", async () => {
    stub(async () => new Response(JSON.stringify({ models: [] }), { status: 200 }));
    const { out, failures } = await run(listGeminiModels);
    expect(out).toBe(fallback);
    expect(failures).toEqual([{ reason: "empty" }]);
  });
  it("broken JSON -> parse", async () => {
    stub(async () => new Response("{not json", { status: 200 }));
    const { out, failures } = await run(listGeminiModels);
    expect(out).toBe(fallback);
    expect(failures).toEqual([{ reason: "parse" }]);
  });
  it("T-2119 G3 400 with API_KEY_INVALID -> auth, without the key or the body", async () => {
    const body = { error: { code: 400, message: "API key not valid.", details: [{ reason: "API_KEY_INVALID" }] } };
    stub(async () => new Response(JSON.stringify(body), { status: 400 }));
    const { out, failures } = await run(listGeminiModels);
    expect(out).toBe(fallback);
    expect(failures).toEqual([{ reason: "auth", status: 400 }]);
  });
  it.each([JSON.stringify({ error: { details: [{ reason: "INVALID_ARGUMENT" }] } }), "{not json", ""])(
    "T-2119 G4 another 400 -> http: %j",
    async (body) => {
      stub(async () => new Response(body, { status: 400 }));
      expect((await run(listGeminiModels)).failures).toEqual([{ reason: "http", status: 400 }]);
    },
  );
});
