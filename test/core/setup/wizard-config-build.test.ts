import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { WizardConfigSchema } from "../../../src/contracts/config/wizard-config.js";
import { buildWizardConfig } from "../../../src/core/setup/wizard-config-build.js";
import { createInitialState, reduce } from "../../../src/core/setup/wizard-machine.js";
import { telegramSetupDescriptor } from "../../../src/adapters/channels/telegram/setup-descriptor.js";
import { parseWebSearchConfig } from "../../../src/contracts/tools/web-config.js";

describe("buildWizardConfig — 고른 언어를 저장한다", () => {
  it("W-09 상태의 language 가 결과 최상위에 있고 스키마를 통과한다", () => {
    let state = createInitialState(telegramSetupDescriptor.displayName, undefined, undefined, "ko");
    state = reduce(state, { type: "toggle_provider", provider: "claudecode" });
    state = reduce(state, { type: "set_model", model: "m" });
    const config = buildWizardConfig(state, telegramSetupDescriptor);
    expect(config.language).toBe("ko");
    expect(Value.Check(WizardConfigSchema, config)).toBe(true);
  });
});

describe("buildWizardConfig — Telegram 끄기를 기록한다 (T-106)", () => {
  const baseState = () => {
    let state = createInitialState(telegramSetupDescriptor.displayName, undefined, undefined, "ko");
    state = reduce(state, { type: "toggle_provider", provider: "claudecode" });
    return reduce(state, { type: "set_model", model: "m" });
  };

  it("B1 Telegram 이 꺼져 있으면 {enabled:false} 를 쓰고 스키마를 통과한다", () => {
    const state = baseState();
    expect(state.channel.enabled).toBe(false);
    const config = buildWizardConfig(state, telegramSetupDescriptor);
    expect(config.channels.telegram).toEqual({ enabled: false });
    expect(Value.Check(WizardConfigSchema, config)).toBe(true);
  });

  it("B2 Telegram 이 켜져 있으면 enabled:true 와 그 토큰 (기존 모양)", () => {
    let state = reduce(baseState(), { type: "toggle_channel" });
    state = reduce(state, { type: "set_channel_token", token: "123:abc" });
    const config = buildWizardConfig(state, telegramSetupDescriptor);
    expect(config.channels.telegram).toEqual({ enabled: true, botToken: "123:abc" });
  });
});

describe("buildWizardConfig — 검색 키는 backend 칸에 쓴다 (T-222 C12)", () => {
  const build = (braveKey: string | undefined) => {
    let state = createInitialState(telegramSetupDescriptor.displayName, undefined, undefined, "ko");
    state = reduce(state, { type: "toggle_provider", provider: "claudecode" });
    state = reduce(state, { type: "set_model", model: "m" });
    if (braveKey !== undefined) state = reduce(state, { type: "set_search_api_key", backend: "brave", key: braveKey });
    return buildWizardConfig(state, telegramSetupDescriptor);
  };

  it("C12 apiKeys.brave=k → search.brave.apiKey=k, search.apiKey 없음, 저장 스키마·웹 검색 설정 검사 통과", () => {
    const config = build("k");
    expect(config.tools?.web?.search?.brave).toEqual({ apiKey: "k" });
    expect(config.tools?.web?.search).not.toHaveProperty("apiKey");
    expect(Value.Check(WizardConfigSchema, config)).toBe(true);
    expect(parseWebSearchConfig(config).ok).toBe(true);
  });

  it("C12 키가 없으면 brave 칸이 없다", () => {
    const config = build(undefined);
    expect(config.tools?.web?.search).not.toHaveProperty("brave");
    expect(config.tools?.web?.search).not.toHaveProperty("apiKey");
  });
});

describe("telegramSetupDescriptor.buildDisabledEntries (T-106)", () => {
  it("D1 {telegram:{enabled:false}} 만 돌려준다 — 토큰·다른 키 없음", () => {
    expect(telegramSetupDescriptor.buildDisabledEntries()).toEqual({ telegram: { enabled: false } });
  });

  it("D2 그 결과를 완전한 설정에 넣으면 스키마를 통과한다", () => {
    const config = {
      version: 1,
      providers: { claudecode: { enabled: true } },
      defaultModel: "m",
      channels: { cli: { enabled: true }, ...telegramSetupDescriptor.buildDisabledEntries() },
    };
    expect(Value.Check(WizardConfigSchema, config)).toBe(true);
  });
});
