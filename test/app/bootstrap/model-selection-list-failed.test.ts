/**
 * T-157 — `modelsOf` logs one `models.list_failed` warn per failed listing (provider, reason, status, fallback
 * kind; never the key) and nothing when the listing succeeds.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import type { ListModelsInput } from "../../../src/adapters/providers/_common/list-models.js";

const mode = vi.hoisted(() => ({ fail: true }));

const fakeList = async (input: ListModelsInput): Promise<ModelProfileEntry[]> => {
  if (mode.fail) {
    input.onFailure?.({ reason: "auth", status: 401 });
    return input.fallback;
  }
  return [{ profileId: "m", provider: input.providerId, model: "m", isDefault: false }];
};

vi.mock("../../../src/adapters/providers/anthropic/models.js", () => ({ listAnthropicModels: fakeList }));
vi.mock("../../../src/adapters/providers/openai/models.js", () => ({ listOpenAIModels: fakeList }));
vi.mock("../../../src/adapters/providers/gemini/models.js", () => ({ listGeminiModels: fakeList }));

const { createProfileFetcher } = await import("../../../src/app/bootstrap/model-selection.js");

function setup(configPath = "/nonexistent/sponge.config.json") {
  const warn = vi.fn();
  const logger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => logger };
  const fetcher = createProfileFetcher({
    env: { providers: { anthropic: "sk-secret-key" }, providerModels: {}, providerSettings: {} } as never,
    configPath,
    logger: logger as never,
  });
  return { warn, fetcher };
}

describe("T-157 models.list_failed", () => {
  it("logs one warn with provider/reason/status/fallback and no key", async () => {
    mode.fail = true;
    const { warn, fetcher } = setup();
    await fetcher({});
    const calls = warn.mock.calls.filter((c) => c[0] === "models.list_failed");
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toEqual({ provider: "anthropic", reason: "auth", status: 401, fallback: "static" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("sk-secret-key");
  });
  it("logs previous when a re-list falls back to the earlier list", async () => {
    mode.fail = true;
    const { warn, fetcher } = setup();
    const previous: ModelProfileEntry[] = [{ profileId: "old", provider: "anthropic", model: "old", isDefault: false }];
    await fetcher({ previous });
    const call = warn.mock.calls.find((c) => c[0] === "models.list_failed");
    expect(call![1]).toMatchObject({ fallback: "previous" });
  });
  it("logs nothing on success", async () => {
    mode.fail = false;
    const { warn, fetcher } = setup();
    await fetcher({});
    expect(warn.mock.calls.filter((c) => c[0] === "models.list_failed")).toHaveLength(0);
  });
});

describe("T-2042 onListFailed", () => {
  it("reports the provider whose listing failed, and nothing on success", async () => {
    for (const [fail, reported] of [[true, ["anthropic"]], [false, []]] as const) {
      mode.fail = fail;
      const failed: string[] = [];
      await setup().fetcher({}, (id) => failed.push(id));
      expect(failed).toEqual(reported);
    }
  });
});

describe("T-2042 saved-default-not-found", () => {
  it("is not logged for a model of a provider that never listed", async () => {
    mode.fail = true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saved-default-"));
    const configPath = path.join(dir, "sponge.config.json");
    fs.writeFileSync(configPath, JSON.stringify({ defaultModel: "claude-haiku-9" }));
    try {
      const { warn, fetcher } = setup(configPath);
      await fetcher({});
      expect(warn.mock.calls.map((c) => c[0])).toEqual(["models.list_failed"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
