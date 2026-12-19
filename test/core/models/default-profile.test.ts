/**
 * 기본 프로필 우선순위 (T-321 · T-557) — 저장된 defaultModel > 첫 항목. 시작 시와 매 실행이 같은 함수를 쓴다.
 * models.primary 는 은퇴(T-557) — 순서에 끼지 않는다.
 */
import { describe, expect, it } from "vitest";
import { fallbackProfileIds, findProfileForRef, pickDefaultProfile, unavailableFallbacks } from "../../../src/core/models/default-profile.js";
import * as defaultProfileModule from "../../../src/core/models/default-profile.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";

const entry = (provider: string, model: string): ModelProfileEntry => ({ profileId: model, provider, model, isDefault: false });
const haiku = entry("anthropic", "claude-haiku-4-5-20251001");
const sonnet = entry("anthropic", "claude-sonnet-5-5");
const opus = entry("anthropic", "claude-opus-5-5");
const profiles = [haiku, sonnet, opus];

describe("pickDefaultProfile", () => {
  it("P1 저장된 defaultModel 이 목록에 있으면 그 프로필", () => {
    expect(pickDefaultProfile(profiles, sonnet.profileId)).toBe(sonnet);
  });

  it("P2 저장값이 없으면 첫 항목", () => {
    expect(pickDefaultProfile(profiles, undefined)).toBe(haiku);
    expect(pickDefaultProfile(profiles, null)).toBe(haiku);
  });

  it("P3 저장값이 목록에 없으면 첫 항목", () => {
    expect(pickDefaultProfile(profiles, "claude-gone-0")).toBe(haiku);
  });

  it("P4 빈 목록이면 undefined, 던지지 않는다", () => {
    expect(pickDefaultProfile([], "x")).toBeUndefined();
  });

  it("T-557 primary 후보를 받는 자리가 없다 — unmatchedPrimary 도 없다", () => {
    expect(pickDefaultProfile.length).toBe(2);
    expect("unmatchedPrimary" in defaultProfileModule).toBe(false);
  });
});

describe("findProfileForRef (T-342)", () => {
  it("T-342 C1 provider·model 이 목록과 맞으면 그 프로필", () => {
    expect(findProfileForRef(profiles, { provider: "anthropic", model: sonnet.model })).toBe(sonnet);
  });

  it("T-342 C2 목록에 없는 참조는 undefined", () => {
    expect(findProfileForRef(profiles, { provider: "anthropic", model: "claude-sonet-5" })).toBeUndefined();
    expect(findProfileForRef(profiles, { provider: "openai", model: sonnet.model })).toBeUndefined();
  });

  it("T-342 C3 참조가 없으면 undefined", () => {
    expect(findProfileForRef(profiles, undefined)).toBeUndefined();
  });
});

describe("fallbackProfileIds · unavailableFallbacks (T-341)", () => {
  const gpt = { configured: { provider: "openai", model: "gpt-x" }, resolved: { provider: "openai", model: "gpt-x" } };
  const fast = { configured: { provider: "default", model: "fast" }, resolved: { provider: "anthropic", model: opus.model } };
  const sonnetRef = { configured: { provider: "anthropic", model: sonnet.model }, resolved: { provider: "anthropic", model: sonnet.model } };

  it("T-341 목록에 있는 fallback 의 profileId 를 선언 순으로, 없는 것은 뺀다", () => {
    expect(fallbackProfileIds(profiles, [fast, gpt, sonnetRef])).toEqual([opus.profileId, sonnet.profileId]);
  });

  it("T-341 목록에 없는 fallback 은 적힌 값으로 선언 순, 모두 있거나 fallbacks 가 없으면 빈 배열", () => {
    const typo = { configured: { provider: "default", model: "sonet" }, resolved: { provider: "default", model: "sonet" } };
    expect(unavailableFallbacks(profiles, [gpt, fast, typo])).toEqual(["openai:gpt-x", "sonet"]);
    expect(unavailableFallbacks(profiles, [fast, sonnetRef])).toEqual([]);
    expect(unavailableFallbacks(profiles, [])).toEqual([]);
  });

  it("T-341 빈 목록이면 비교할 것이 없어 빈 배열", () => {
    expect(unavailableFallbacks([], [gpt])).toEqual([]);
    expect(fallbackProfileIds([], [gpt])).toEqual([]);
  });
});
