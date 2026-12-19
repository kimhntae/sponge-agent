import { describe, expect, it } from "vitest";
import { prefillFromRaw } from "../../helpers/wizard-prefill.js";
import { buildWizardConfig } from "../../../src/core/setup/wizard-config-build.js";
import { createInitialState, isKeyKept, reduce, type WizardState } from "../../../src/core/setup/wizard-machine.js";
import { telegramSetupDescriptor } from "../../../src/adapters/channels/telegram/setup-descriptor.js";

const FULL = {
  version: 1,
  providers: {
    anthropic: { apiKey: "sk-ant-canary-1111" },
    openai: { apiKey: "sk-oai-canary-2222" },
    claudecode: { enabled: true },
  },
  defaultModel: "claude-sonnet-5-5",
  channels: {
    cli: { enabled: true },
    telegram: { enabled: true, botToken: "123:canary-tg-3333", ownerId: 4242 },
  },
  tools: { web: { search: { enabled: false, brave: { apiKey: "brave-canary-4444" } } } },
};

const fromConfig = (config: unknown): WizardState => createInitialState(telegramSetupDescriptor.displayName, undefined, prefillFromRaw(config, telegramSetupDescriptor));

describe("위자드 미리 채움 — 저장된 설정에서 시작 상태를 만든다 (5번)", () => {
  it("전체 설정: 프로바이더·모델·도구·Telegram이 선택돼 있다", () => {
    const state = fromConfig(FULL);
    expect([...state.selectedProviders].sort()).toEqual(["anthropic", "claudecode", "openai"]);
    expect(state.defaultModel).toBe("claude-sonnet-5-5");
    expect(state.channel).toEqual({ enabled: true, token: "123:canary-tg-3333", ownerId: 4242 });
    expect(state.tools.webSearch).toEqual({ enabled: false, apiKeys: { brave: "brave-canary-4444" } });
    expect(state.step).toBe("language");
  });

  it("키·토큰·검색 키는 원본 유지 표시와 함께 상태에 있다", () => {
    const state = fromConfig(FULL);
    expect(state.apiKeys).toEqual({ anthropic: "sk-ant-canary-1111", openai: "sk-oai-canary-2222" });
    expect(isKeyKept(state, "anthropic")).toBe(true);
    expect(isKeyKept(state, "openai")).toBe(true);
    expect(isKeyKept(state, "claudecode")).toBe(false);
    expect(state.keptSecrets.channelToken).toBe(true);
    expect([...state.keptSecrets.searchApiKeys]).toEqual(["brave"]);
  });

  it.each([undefined, null, 42, "text", [], {}, { providers: "x", channels: [], tools: 3, defaultModel: 7 }])(
    "쓰레기·빈 설정(%j)은 빈 시작 상태와 같다",
    (garbage) => {
      const state = fromConfig(garbage);
      const empty = createInitialState(telegramSetupDescriptor.displayName);
      expect(state.selectedProviders.size).toBe(0);
      expect(state.apiKeys).toEqual({});
      expect(state.defaultModel).toBe("");
      expect(state.channel).toEqual(empty.channel);
      expect(state.tools).toEqual(empty.tools);
      expect(state.keptSecrets).toEqual(empty.keptSecrets);
    },
  );

  it("읽을 수 있는 부분만 가져온다 — 빈 키·enabled:false·토큰 없는 Telegram은 건너뛴다", () => {
    const state = fromConfig({
      providers: { anthropic: { apiKey: "  " }, openai: { apiKey: "k", enabled: false }, google: { apiKey: "g-key" } },
      defaultModel: "m",
      channels: { telegram: { enabled: true } },
      tools: { web: { search: { enabled: true } } },
    });
    expect([...state.selectedProviders]).toEqual(["google"]);
    expect(state.apiKeys).toEqual({ google: "g-key" });
    expect(state.channel.enabled).toBe(false);
    expect(state.tools.webSearch).toEqual({ enabled: true, apiKeys: {} });
    expect([...state.keptSecrets.searchApiKeys]).toEqual([]);
  });

  it("도구 설정이 없으면 web_search는 기본 켜짐이다", () => {
    expect(fromConfig({ providers: { claudecode: { enabled: true } } }).tools.webSearch.enabled).toBe(true);
  });

  it("건드리지 않고 저장하면 키·토큰·ownerId·모델·검색 설정이 설정 파일 그대로다", () => {
    const saved = buildWizardConfig(fromConfig(FULL), telegramSetupDescriptor);
    // W-10a 언어 필드가 없던 설정에는 language 한 줄만 더해진다 (OS 기본값 인자 생략 = en).
    expect(saved).toEqual({ ...FULL, language: "en" });
  });

  it("W-10b 언어가 이미 있는 설정은 건드리지 않고 저장하면 글자 그대로다 (OS 기본값이 달라도)", () => {
    const withLanguage = { ...FULL, language: "en" };
    const saved = buildWizardConfig(createInitialState(telegramSetupDescriptor.displayName, undefined, prefillFromRaw(withLanguage, telegramSetupDescriptor), "ko"), telegramSetupDescriptor);
    expect(saved).toEqual(withLanguage);
  });

  it("W-10c 언어 필드가 없으면 OS 기본값이 저장된다 — Enter 만 누른 것은 기본값을 고른 것이다", () => {
    const saved = buildWizardConfig(createInitialState(telegramSetupDescriptor.displayName, undefined, prefillFromRaw(FULL, telegramSetupDescriptor), "ko"), telegramSetupDescriptor);
    expect(saved).toEqual({ ...FULL, language: "ko" });
  });
});

describe("원본 유지 표시의 수명", () => {
  it("키를 새로 입력하면 교체되고 유지 표시가 빠진다 — 다른 provider는 그대로", () => {
    const state = reduce(fromConfig(FULL), { type: "set_api_key", provider: "anthropic", key: "sk-new" });
    expect(state.apiKeys["anthropic"]).toBe("sk-new");
    expect(isKeyKept(state, "anthropic")).toBe(false);
    expect(isKeyKept(state, "openai")).toBe(true);
    expect(buildWizardConfig(state, telegramSetupDescriptor).providers.anthropic).toEqual({ apiKey: "sk-new" });
  });

  it("provider를 껐다 켜면 키와 유지 표시가 비워진다 (옛 키가 되살아나지 않는다)", () => {
    let state = reduce(fromConfig(FULL), { type: "toggle_provider", provider: "openai" });
    expect(state.apiKeys["openai"]).toBeUndefined();
    expect(isKeyKept(state, "openai")).toBe(false);
    expect(buildWizardConfig(state, telegramSetupDescriptor).providers.openai).toBeUndefined();
    state = reduce(state, { type: "toggle_provider", provider: "openai" });
    expect(state.apiKeys["openai"]).toBeUndefined();
    expect(isKeyKept(state, "openai")).toBe(false);
  });

  it("봇 토큰·검색 키를 입력하면 교체되고 유지 표시가 빠진다", () => {
    let state = reduce(fromConfig(FULL), { type: "set_channel_token", token: "999:new" });
    expect(state.keptSecrets.channelToken).toBe(false);
    expect(buildWizardConfig(state, telegramSetupDescriptor).channels.telegram?.botToken).toBe("999:new");
    state = reduce(state, { type: "set_search_api_key", backend: "brave", key: "brave-new" });
    expect([...state.keptSecrets.searchApiKeys]).toEqual([]);
    expect(buildWizardConfig(state, telegramSetupDescriptor).tools?.web?.search?.brave?.apiKey).toBe("brave-new");
  });

  it("Telegram을 껐다 켜면 토큰·owner·유지 표시가 비워진다", () => {
    let state = reduce(fromConfig(FULL), { type: "toggle_channel" });
    state = reduce(state, { type: "toggle_channel" });
    expect(state.channel).toEqual({ enabled: true, token: "", ownerId: undefined });
    expect(state.keptSecrets.channelToken).toBe(false);
  });

  it("유지 중인 키는 검증을 통과한다 — Enter만 쳐도 다음으로 간다", () => {
    let state: WizardState = { ...fromConfig({ providers: { anthropic: { apiKey: "k" } } }), step: "apikey" };
    state = reduce(state, { type: "next" });
    expect(state.step).toBe("model");
  });
});

describe("owner 확인(claim) 스텝", () => {
  const atChannel = (state: WizardState): WizardState => ({ ...state, step: "channel" });

  it("토큰을 안 바꿨고 owner가 이미 있으면 건너뛴다 (채널 → 실행 방식, 뒤로도 채널)", () => {
    const next = reduce(atChannel(fromConfig(FULL)), { type: "next" });
    expect(next.step).toBe("runmode");
    expect(reduce(next, { type: "prev" }).step).toBe("channel");
  });

  it("토큰을 바꾸면 claim을 다시 한다", () => {
    const edited = reduce(fromConfig(FULL), { type: "set_channel_token", token: "999:new" });
    expect(reduce(atChannel(edited), { type: "next" }).step).toBe("owner_claim");
  });

  it("owner가 아직 없으면 claim을 한다", () => {
    const state = fromConfig({
      ...FULL,
      channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: "123:t" } },
    });
    expect(reduce(atChannel(state), { type: "next" }).step).toBe("owner_claim");
  });
});

describe("언어 미리 채움", () => {
  it("W-07 저장된 언어가 OS 기본값을 이긴다", () => {
    const state = createInitialState(telegramSetupDescriptor.displayName, undefined, prefillFromRaw({ ...FULL, language: "en" }, telegramSetupDescriptor), "ko");
    expect(state.language).toBe("en");
  });

  it.each([undefined, "fr", 1])("W-08 저장된 language 가 없거나 틀리면(%j) OS 기본값이다", (language) => {
    const prefill = prefillFromRaw({ ...FULL, ...(language !== undefined ? { language } : {}) }, telegramSetupDescriptor);
    expect(createInitialState(telegramSetupDescriptor.displayName, undefined, prefill, "ko").language).toBe("ko");
    expect(createInitialState(telegramSetupDescriptor.displayName, undefined, prefill).language).toBe("en");
  });
});

describe("꺼진 Telegram 항목 미리 채움 (T-106)", () => {
  it("P1 {enabled:false, botToken} 은 꺼진 상태로 시작하고 토큰을 미리 채우지 않는다", () => {
    const config = { ...FULL, channels: { cli: { enabled: true }, telegram: { enabled: false, botToken: "t" } } };
    expect(fromConfig(config).channel).toEqual({ enabled: false, token: "" });
  });
});

describe("검색 키 칸 미리 채움 (T-222 C17·C18)", () => {
  it("C17 search.brave.apiKey 는 채우고 kept 에 brave, 예전 search.apiKey 만 있으면 아무것도 안 채운다", () => {
    const fresh = fromConfig({ ...FULL, tools: { web: { search: { enabled: true, brave: { apiKey: "k" } } } } });
    expect(fresh.tools.webSearch.apiKeys).toEqual({ brave: "k" });
    expect([...fresh.keptSecrets.searchApiKeys]).toEqual(["brave"]);
    const old = fromConfig({ ...FULL, tools: { web: { search: { enabled: true, apiKey: "k" } } } });
    expect(old.tools.webSearch.apiKeys).toEqual({});
    expect([...old.keptSecrets.searchApiKeys]).toEqual([]);
  });

  it("C18 set_search_api_key 는 그 키와 kept 만 바꾸고 다른 상태는 그대로다", () => {
    const before = fromConfig(FULL);
    const after = reduce(before, { type: "set_search_api_key", backend: "brave", key: "new" });
    expect(after.tools.webSearch).toEqual({ ...before.tools.webSearch, apiKeys: { brave: "new" } });
    expect(after.keptSecrets).toEqual({ ...before.keptSecrets, searchApiKeys: new Set() });
    const { tools: _toolsAfter, keptSecrets: _keptAfter, ...restAfter } = after;
    const { tools: _toolsBefore, keptSecrets: _keptBefore, ...restBefore } = before;
    expect(restAfter).toEqual(restBefore);
  });
});
