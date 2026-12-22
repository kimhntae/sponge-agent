/**
 * T-155 F01–F05 — the live profile fetcher's re-list request: `only: "local"` lists just the local model
 * servers, and `previous` is what a failed listing falls back to (instead of the built-in list).
 * The family listings are faked the way the real ones behave: a failed or empty listing gives back `fallback`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import type { ListModelsInput } from "../../../src/adapters/providers/_common/list-models.js";

const listing = vi.hoisted(() => ({
  /** provider id -> models the "server" returns; undefined = the listing fails. */
  answers: new Map<string, string[] | undefined>(),
  calls: [] as Array<{ providerId: string; fallback: ModelProfileEntry[] }>,
}));

const fakeList = async (input: ListModelsInput): Promise<ModelProfileEntry[]> => {
  listing.calls.push({ providerId: input.providerId, fallback: input.fallback });
  const answer = listing.answers.get(input.providerId);
  if (!answer || answer.length === 0) return input.fallback;
  return answer.map((m) => ({ profileId: m, provider: input.providerId, model: m, isDefault: false }));
};

vi.mock("../../../src/adapters/providers/anthropic/models.js", () => ({ listAnthropicModels: fakeList }));
vi.mock("../../../src/adapters/providers/openai/models.js", () => ({ listOpenAIModels: fakeList }));
vi.mock("../../../src/adapters/providers/gemini/models.js", () => ({ listGeminiModels: fakeList }));

const { createProfileFetcher } = await import("../../../src/app/bootstrap/model-selection.js");

const entry = (provider: string, model: string): ModelProfileEntry => ({
  profileId: model,
  provider,
  model,
  isDefault: false,
});

const fetcher = () =>
  createProfileFetcher({
    env: {
      providers: { anthropic: "sk-a", openai: "sk-o", ollama: true },
      providerModels: {},
      providerSettings: {},
    } as never,
    configPath: "/nonexistent/sponge.config.json",
  });

const idsOf = (profiles: ModelProfileEntry[], provider: string) =>
  profiles.filter((p) => p.provider === provider).map((p) => p.model);

beforeEach(() => {
  listing.answers.clear();
  listing.calls.length = 0;
});

describe("createProfileFetcher — 다시 받기 요청", () => {
  it("T-155 F01 인자 없이: 실패한 원격 provider 는 정적 목록, 실패한 로컬 서버는 빈 목록", async () => {
    listing.answers.set("openai", ["gpt-live"]);
    const profiles = await fetcher()();
    expect(idsOf(profiles, "openai")).toEqual(["gpt-live"]);
    const anthropic = idsOf(profiles, "anthropic");
    expect(anthropic.length).toBeGreaterThan(0);
    expect(listing.calls.find((c) => c.providerId === "anthropic")?.fallback.map((p) => p.model)).toEqual(anthropic);
    expect(idsOf(profiles, "ollama")).toEqual([]);
  });

  it("T-155 F02 only:'local' 은 원격 listModels 를 부르지 않고 로컬 provider 항목만 돌려준다", async () => {
    listing.answers.set("ollama", ["llama3"]);
    listing.answers.set("openai", ["gpt-live"]);
    const profiles = await fetcher()({ only: "local" });
    expect(listing.calls.map((c) => c.providerId)).toEqual(["ollama"]);
    expect(profiles.map((p) => `${p.provider}/${p.model}`)).toEqual(["ollama/llama3"]);
  });

  it("T-155 F03 previous 에 그 로컬 서버의 [m1] 이 있고 목록 호출이 실패하면 [m1] 이 남는다", async () => {
    const profiles = await fetcher()({ only: "local", previous: [entry("ollama", "m1")] });
    expect(idsOf(profiles, "ollama")).toEqual(["m1"]);
  });

  it("T-155 F04 previous 에 그 provider 항목이 없고 호출이 실패하면 정적 목록(로컬은 빈 목록)", async () => {
    const local = await fetcher()({ only: "local", previous: [entry("openai", "gpt-old")] });
    expect(idsOf(local, "ollama")).toEqual([]);
    const all = await fetcher()({ previous: [entry("ollama", "m1")] });
    expect(idsOf(all, "openai")).not.toContain("gpt-old");
    expect(idsOf(all, "openai")).toEqual(
      listing.calls.filter((c) => c.providerId === "openai").at(-1)?.fallback.map((p) => p.model),
    );
  });

  it("T-155 F05 previous 에 [m1] 이 있어도 호출이 성공해 [m2] 면 [m2] 만 — 직전 항목이 섞이지 않는다", async () => {
    listing.answers.set("ollama", ["m2"]);
    const profiles = await fetcher()({ only: "local", previous: [entry("ollama", "m1")] });
    expect(idsOf(profiles, "ollama")).toEqual(["m2"]);
  });

  it("T-2159 F07 전체를 다시 받을 때 실패한 업체는 직전 항목, 성공한 업체는 새 항목만", async () => {
    listing.answers.set("openai", ["gpt-new"]);
    const previous = [entry("anthropic", "old"), entry("openai", "old"), entry("ollama", "m1")];
    const profiles = await fetcher()({ previous });
    expect(idsOf(profiles, "anthropic")).toEqual(["old"]);
    expect(idsOf(profiles, "openai")).toEqual(["gpt-new"]);
    expect(idsOf(profiles, "ollama")).toEqual(["m1"]);
  });
});
