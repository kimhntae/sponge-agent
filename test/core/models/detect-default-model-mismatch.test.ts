import { describe, expect, it } from "vitest";
import {
  blockOnFirstMessage,
  detectDefaultModelMismatch,
} from "../../../src/core/models/detect-default-model-mismatch.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import { staticModelProfiles, withAddedModels } from "../../../src/core/models/static-profiles.js";

const profiles: ModelProfileEntry[] = [
  { profileId: "anthropic/claude-a", provider: "anthropic", model: "claude-a", isDefault: false },
  { profileId: "openai/gpt-b", provider: "openai", model: "gpt-b", isDefault: false },
];

describe("detectDefaultModelMismatch()", () => {
  it("savedDefaultModel 미지정 → matched:true", () => {
    expect(detectDefaultModelMismatch(profiles, undefined)).toEqual({ matched: true });
    expect(detectDefaultModelMismatch(profiles, null)).toEqual({ matched: true });
  });

  it("savedDefaultModel이 profiles 내에 존재 → matched:true", () => {
    expect(detectDefaultModelMismatch(profiles, "openai/gpt-b")).toEqual({ matched: true });
  });

  it("savedDefaultModel이 profiles에 없고 fallback 후보 존재 → matched:false", () => {
    expect(detectDefaultModelMismatch(profiles, "anthropic/claude-sonnet-4-6-renamed")).toEqual({
      matched: false,
      savedProfileId: "anthropic/claude-sonnet-4-6-renamed",
      fallbackProfileId: "anthropic/claude-a",
    });
  });

  it("profiles가 빈 배열이면 fallback 불가 → matched:true", () => {
    expect(detectDefaultModelMismatch([], "anthropic/claude-a")).toEqual({ matched: true });
  });
});

describe("T-137 직접 입력 모델·id 변화와 mismatch (M8·M12)", () => {
  const entry = (profileId: string, provider: string, model: string): ModelProfileEntry => ({
    profileId, provider, model, isDefault: false,
  });

  it("M8 직접 입력한 openrouter:x-ai/grok-4 가 목록에 있으면 mismatch 가 서지 않는다", () => {
    const list = staticModelProfiles({ openrouter: "k" }, { openrouter: ["x-ai/grok-4"] });
    expect(detectDefaultModelMismatch(list, "openrouter:x-ai/grok-4")).toEqual({ matched: true });
  });

  it("M12 main 에서 저장한 defaultModel o4-mini 는 openai:o4-mini 로 바뀐 실시간 목록과 mismatch 가 된다", () => {
    const live = ["gpt-4o", "o3-mini", "o4-mini"].map((model) => entry(model, "openai", model));
    const list = withAddedModels("openai", live);
    expect(detectDefaultModelMismatch(list, "o4-mini")).toEqual({
      matched: false,
      savedProfileId: "o4-mini",
      fallbackProfileId: "gpt-4o",
    });
    expect(detectDefaultModelMismatch(list, "openai:o4-mini")).toEqual({ matched: true });
    expect(detectDefaultModelMismatch(list, "o3-mini")).toEqual({ matched: true });
  });
});

describe("T-336 대체 모델은 실행과 같은 선택(pickDefaultProfile)", () => {
  const list: ModelProfileEntry[] = [
    { profileId: "anthropic/a", provider: "anthropic", model: "a", isDefault: false },
    { profileId: "openai/b", provider: "openai", model: "b", isDefault: false },
    { profileId: "google/c", provider: "google", model: "c", isDefault: false },
  ];
  it("M1 T-557 저장된 선택이 목록에 없으면 대체 모델은 첫 항목", () => {
    expect(detectDefaultModelMismatch(list, "gone/x")).toEqual({
      matched: false,
      savedProfileId: "gone/x",
      fallbackProfileId: "anthropic/a",
    });
  });

  it("M2 저장된 선택이 목록에 있으면 matched", () => {
    expect(detectDefaultModelMismatch(list, "google/c")).toEqual({ matched: true });
  });
});

describe("blockOnFirstMessage (T-346)", () => {
  const mismatch = { matched: false as const, savedProfileId: "gone/x", fallbackProfileId: "anthropic/claude-a" };

  it("T-346 불일치 + 첫 메시지면 그 불일치 그대로 막는다", () => {
    expect(blockOnFirstMessage(mismatch, true)).toEqual({ blocked: true, mismatch });
  });

  it("T-346 불일치여도 둘째 메시지부터는 막지 않는다", () => {
    expect(blockOnFirstMessage(mismatch, false)).toEqual({ blocked: false });
  });

  it("T-346 일치면 첫 메시지도 막지 않는다", () => {
    expect(blockOnFirstMessage({ matched: true }, true)).toEqual({ blocked: false });
    expect(blockOnFirstMessage({ matched: true }, false)).toEqual({ blocked: false });
  });
});

describe("내장 목록의 haiku (T-2042)", () => {
  const builtIn = staticModelProfiles({ anthropic: "key" }, {});

  it.each(["claude-haiku-4-5-20251001", "claude-haiku-5-5"])("저장한 %s 는 막지 않는다", (saved) => {
    const mismatch = detectDefaultModelMismatch(builtIn, saved);
    expect(mismatch).toEqual({ matched: true });
    expect(blockOnFirstMessage(mismatch, true)).toEqual({ blocked: false });
  });
});

describe("내장 목록의 opus·sonnet (T-2160)", () => {
  const builtIn = staticModelProfiles({ anthropic: "key" }, {});

  it.each(["claude-sonnet-5-5", "claude-opus-5-5", "claude-sonnet-5-6", "claude-opus-5-6"])("저장한 %s 는 막지 않는다", (saved) => {
    const mismatch = detectDefaultModelMismatch(builtIn, saved);
    expect(mismatch).toEqual({ matched: true });
    expect(blockOnFirstMessage(mismatch, true)).toEqual({ blocked: false });
  });
});
