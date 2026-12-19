/**
 * T-155 F06 (D3a) — pins the accepted behavior: when a server answers with an empty list, the real OpenAI-wire
 * listing treats it like a failure and returns the fallback, so `previous` stays. Uses the real listing with a
 * stubbed `fetch` (no sockets).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProfileFetcher } from "../../../src/app/bootstrap/model-selection.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createProfileFetcher — 빈 목록 응답", () => {
  it("T-155 F06 서버가 빈 목록을 응답하면 previous 의 [m1] 이 그대로 남는다", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ object: "list", data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })),
    );
    const fetcher = createProfileFetcher({
      env: { providers: { ollama: true }, providerModels: {}, providerSettings: {} } as never,
      configPath: "/nonexistent/sponge.config.json",
    });
    const profiles = await fetcher({
      only: "local",
      previous: [{ profileId: "m1", provider: "ollama", model: "m1", isDefault: false }],
    });
    expect(profiles.map((p) => p.model)).toEqual(["m1"]);
  });
});
