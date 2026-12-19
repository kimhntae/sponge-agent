/**
 * T-341·T-342 — 프로필 접근자가 처음 돌려주는 비지 않은 목록으로 설정 모델(models.fallbacks) 불일치를 한 번만 경고한다.
 * models.primary 는 은퇴(T-557)해 primary-not-found 경고는 어디서도 나오지 않는다.
 */
import { describe, expect, it } from "vitest";
import { createProfilesAccessor } from "../../../src/platform/models/profiles-accessor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";

const entry = (provider: string, model: string): ModelProfileEntry => ({ profileId: model, provider, model, isDefault: false });
const haiku = entry("anthropic", "claude-haiku-4-5-20251001");
const sonnet = entry("anthropic", "claude-sonnet-5-5");

const warnsOf = (logger: InMemoryStructuredLogger) =>
  (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "model-selection.primary-not-found");

describe("createProfilesAccessor — models.fallbacks (T-341)", () => {
  const pair = (provider: string, model: string) => ({ configured: { provider, model }, resolved: { provider, model } });
  const fallbackWarns = (logger: InMemoryStructuredLogger) =>
    (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "model-selection.fallback-unavailable");

  it("T-341 목록에 없는 fallback 은 첫 비지 않은 목록에서 한 번만, 적힌 값으로 경고한다", async () => {
    const logger = new InMemoryStructuredLogger();
    let now = 0;
    let call = 0;
    const accessor = createProfilesAccessor({
      modelProfiles: [],
      fetchProfiles: async () => (call++ === 0 ? [] : [haiku, sonnet]),
      logger,
      nowMs: () => now,
      fallbacks: [pair("openai", "gpt-x"), pair("anthropic", sonnet.model), { configured: { provider: "default", model: "fst" }, resolved: { provider: "default", model: "fst" } }],
    });
    await accessor.getProfiles();
    expect(fallbackWarns(logger)).toEqual([]);
    now += 25 * 60 * 60 * 1000;
    await accessor.getProfiles();
    await accessor.getProfiles();
    const warns = fallbackWarns(logger);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ level: "warn", fallbacks: ["openai:gpt-x", "fst"] });
    expect(typeof warns[0]!["message"]).toBe("string");
    expect(warnsOf(logger)).toEqual([]);
  });

  it("T-341 fallback 이 모두 목록에 있거나 없으면 경고하지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    await createProfilesAccessor({ modelProfiles: [haiku, sonnet], logger, fallbacks: [pair("anthropic", sonnet.model)] }).getProfiles();
    await createProfilesAccessor({ modelProfiles: [haiku], logger }).getProfiles();
    expect(fallbackWarns(logger)).toEqual([]);
  });

  it("H2 T-557 fallback 이 안 맞으면 fallback 경고만 한 번, primary-not-found 는 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const accessor = createProfilesAccessor({
      modelProfiles: [haiku],
      logger,
      fallbacks: [pair("openai", "gpt-x")],
    });
    await accessor.getProfiles();
    await accessor.getProfiles();
    expect(warnsOf(logger)).toHaveLength(0);
    expect(fallbackWarns(logger)).toHaveLength(1);
  });

  it("T-341 fallbackProfileIds — 해석된 ref 가 맞는 profileId 를 선언 순으로, 안 맞는 것은 뺀다", async () => {
    const logger = new InMemoryStructuredLogger();
    const accessor = createProfilesAccessor({
      modelProfiles: [haiku, sonnet],
      logger,
      fallbacks: [
        { configured: { provider: "default", model: "fast" }, resolved: { provider: "anthropic", model: sonnet.model } },
        pair("openai", "gpt-x"),
        pair("anthropic", haiku.model),
      ],
    });
    const { profiles } = await accessor.getProfiles();
    expect(accessor.fallbackProfileIds(profiles)).toEqual([sonnet.profileId, haiku.profileId]);
    expect(createProfilesAccessor({ modelProfiles: [haiku], logger }).fallbackProfileIds(profiles)).toEqual([]);
  });
});
