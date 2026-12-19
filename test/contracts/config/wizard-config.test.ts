import { describe, it, expect } from "vitest";
import { isCompleteSetup, newerConfigFormat, parseAllowedChatIds, parseInlineButtons, ProvidersConfigSchema, unknownProviderIds, WizardConfigSchema } from "../../../src/contracts/config/wizard-config.js";
import { knownVersionOf } from "../../../src/contracts/persisted-format.js";
import { Value } from "@sinclair/typebox/value";
import { telegramTokenSwitchedOn } from "../../../src/contracts/config/provider-channel-config.js";
import { isProviderId } from "../../../src/contracts/providers/descriptor.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const VALID: unknown = {
  version: 1,
  providers: { anthropic: { apiKey: "sk-ant-test" } },
  defaultModel: "claude-sonnet-5",
  channels: { cli: { enabled: true } },
};

describe("wizard-config schema", () => {
  it("validates a complete config", () => {
    expect(isCompleteSetup(VALID)).toBe(true);
  });

  it("rejects missing version", () => {
    const { version: _, ...rest } = VALID as Record<string, unknown>;
    expect(isCompleteSetup(rest)).toBe(false);
  });

  it("rejects missing defaultModel", () => {
    expect(isCompleteSetup({ ...VALID as object, defaultModel: "" })).toBe(false);
  });

  it("rejects missing providers", () => {
    expect(isCompleteSetup({ ...VALID as object, providers: {} })).toBe(false);
  });

  it("accepts additional properties (backwards compat)", () => {
    expect(isCompleteSetup({ ...VALID as object, someOtherKey: "keep" })).toBe(true);
  });

  it("accepts providers.<name>.enabled:false alongside apiKey (opt-out)", () => {
    const cfg = {
      ...(VALID as object),
      providers: {
        anthropic: { apiKey: "sk-ant-test" },
        google: { enabled: false },
      },
    };
    expect(isCompleteSetup(cfg)).toBe(true);
  });

  it("validates with telegram channel", () => {
    const cfg = {
      ...VALID as object,
      channels: {
        cli: { enabled: true },
        telegram: { enabled: true, botToken: "bot123:abc" },
      },
    };
    expect(isCompleteSetup(cfg)).toBe(true);
  });

  it("schema rejects an invalid config", () => {
    expect(Value.Check(WizardConfigSchema, { version: 2 })).toBe(false);
  });

  it("schema accepts a valid config", () => {
    expect(Value.Check(WizardConfigSchema, VALID)).toBe(true);
  });
});

describe("inlineButtons — on·off 두 값, 옛 dm·all 은 on 으로 (T-279)", () => {
  const withButtons = (inlineButtons: unknown): unknown => ({
    ...(VALID as object),
    channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: "t", inlineButtons } },
  });

  it.each(["on", "off", "dm", "all"])("IB-01 %s 는 스키마를 통과한다 (기존 설정이 설치 완료로 남는다)", (value) => {
    expect(isCompleteSetup(withButtons(value))).toBe(true);
  });

  it("IB-02 미설정은 on", () => {
    expect(parseInlineButtons(undefined)).toEqual({ ok: true, policy: "on" });
  });

  it.each([
    ["on", "on"],
    ["dm", "on"],
    ["all", "on"],
    ["off", "off"],
  ])("IB-03 %s → %s", (raw, policy) => {
    expect(parseInlineButtons(raw)).toEqual({ ok: true, policy });
  });

  it.each(["yes", "ON", "", 1, null, true])("IB-04 알 수 없는 값(%j)은 off 로 닫고 실패로 알린다 — 설정은 완료로 남는다 (T-1630)", (raw) => {
    const parsed = parseInlineButtons(raw);
    expect(parsed.ok).toBe(false);
    expect(parsed.policy).toBe("off");
    expect(Value.Check(WizardConfigSchema, withButtons(raw))).toBe(false);
    expect(isCompleteSetup(withButtons(raw))).toBe(true);
  });
});

describe("parseAllowedChatIds", () => {
  it("B1: 미설정(undefined)은 빈 목록이고 오류가 아니다", () => {
    expect(parseAllowedChatIds(undefined)).toEqual({ ok: true, ids: [] });
  });

  it("B2: 빈 배열은 빈 목록이고 오류가 아니다", () => {
    expect(parseAllowedChatIds([])).toEqual({ ok: true, ids: [] });
  });

  it("B3: 정수 배열은 음수·큰 ID·순서를 보존해 그대로 통과한다", () => {
    expect(parseAllowedChatIds([123, -1001234567890])).toEqual({
      ok: true,
      ids: [123, -1001234567890],
    });
  });

  it("B4: 문자열 원소는 오류다", () => {
    expect(parseAllowedChatIds(["123"])).toMatchObject({ ok: false, ids: [] });
  });

  it("B5: 일부만 틀려도 목록 전체를 버린다 (부분 필터 금지)", () => {
    expect(parseAllowedChatIds([123, "456"])).toMatchObject({ ok: false, ids: [] });
  });

  it("B6: 소수 원소는 오류다", () => {
    expect(parseAllowedChatIds([1.5])).toMatchObject({ ok: false, ids: [] });
  });

  it("B7: 배열이 아닌 문자열은 오류다", () => {
    expect(parseAllowedChatIds("123")).toMatchObject({ ok: false, ids: [] });
  });

  it("B8: 객체·숫자·불리언은 오류다", () => {
    for (const raw of [{}, 123, true]) {
      expect(parseAllowedChatIds(raw)).toMatchObject({ ok: false, ids: [] });
    }
  });

  it("B9: null은 미설정과 다르다 — 오류다", () => {
    expect(parseAllowedChatIds(null)).toMatchObject({ ok: false, ids: [] });
  });

  it("B10: null·NaN·Infinity 원소는 오류다", () => {
    for (const raw of [[null], [NaN], [Infinity]]) {
      expect(parseAllowedChatIds(raw)).toMatchObject({ ok: false, ids: [] });
    }
  });

  it("B11: 안전 정수 범위를 넘는 원소는 오류다", () => {
    expect(parseAllowedChatIds([Number.MAX_SAFE_INTEGER + 1])).toMatchObject({ ok: false, ids: [] });
  });

  it("B12: 중복 원소는 오류가 아니다", () => {
    const parsed = parseAllowedChatIds([123, 123]);
    expect(parsed.ok).toBe(true);
    expect(new Set(parsed.ids)).toEqual(new Set([123]));
  });

  it("오류에는 사유가 붙는다", () => {
    const parsed = parseAllowedChatIds(["123"]);
    expect(parsed.ok === false && parsed.reason.length > 0).toBe(true);
  });

  it("반환한 목록은 입력 배열과 별개다", () => {
    const raw = [1, 2];
    const parsed = parseAllowedChatIds(raw);
    raw.push(3);
    expect(parsed.ids).toEqual([1, 2]);
  });

  it("B13: 스키마는 정수 배열 allowedChatIds를 받고 문자열 원소는 거부한다", () => {
    const withIds = (allowedChatIds: unknown) => ({
      ...(VALID as object),
      channels: {
        cli: { enabled: true },
        telegram: { enabled: true, botToken: "bot123:abc", allowedChatIds },
      },
    });
    expect(isCompleteSetup(withIds([-100123]))).toBe(true);
    expect(Value.Check(WizardConfigSchema, withIds(["-100123"]))).toBe(false);
    // T-1630: the Gateway closes a wrong list and reports it, so the setup still counts as finished.
    expect(isCompleteSetup(withIds(["-100123"]))).toBe(true);
  });
});

describe("language 필드", () => {
  it("C-05 language 가 없는 기존 설정은 그대로 완전한 설정이다", () => {
    expect(isCompleteSetup(VALID)).toBe(true);
  });

  it.each(["en", "ko"])("C-06 language: %s 는 통과한다", (language) => {
    expect(isCompleteSetup({ ...(VALID as object), language })).toBe(true);
  });

  it.each(["fr", 1])("C-07 틀린 language(%j)는 쓰기 스키마를 통과하지 못하지만 완료다 — Gateway 는 OS 언어로 뜬다 (T-1630)", (language) => {
    expect(Value.Check(WizardConfigSchema, { ...(VALID as object), language })).toBe(false);
    expect(isCompleteSetup({ ...(VALID as object), language })).toBe(true);
  });
});

describe("telegram 항목 — enabled 로 갈리는 스키마 (T-106)", () => {
  const withTelegram = (telegram: unknown): unknown => ({
    ...(VALID as object),
    channels: { cli: { enabled: true }, telegram },
  });

  it.each([
    ["S1 켜진 항목 + 토큰", { enabled: true, botToken: "t" }],
    [
      "S2 꺼진 항목 + 토큰·하위 키 (기존 파일)",
      { enabled: false, botToken: "t", ownerId: 1, allowedChatIds: [-100], inlineButtons: "all" },
    ],
    ["S3 꺼진 항목만 (setup 이 끈 기록)", { enabled: false }],
  ])("%s 는 통과한다", (_name, telegram) => {
    expect(isCompleteSetup(withTelegram(telegram))).toBe(true);
  });

  it.each([
    ["S4 켜졌는데 토큰 없음", { enabled: true }],
    ["S5 켜졌는데 빈 토큰", { enabled: true, botToken: "" }],
  ])("%s 는 거부한다", (_name, telegram) => {
    expect(isCompleteSetup(withTelegram(telegram))).toBe(false);
    expect(Value.Check(WizardConfigSchema, withTelegram(telegram))).toBe(false);
  });

  it.each([
    ["S6 꺼진 항목에도 공유 필드 검증", { enabled: false, allowedChatIds: ["x"] }],
    ["S7 enabled 없음", { botToken: "t" }],
  ])("%s 는 쓰기 스키마가 거부하지만 완료다 — Gateway 가 받아들인다 (T-1630)", (_name, telegram) => {
    expect(isCompleteSetup(withTelegram(telegram))).toBe(true);
    expect(Value.Check(WizardConfigSchema, withTelegram(telegram))).toBe(false);
  });

  it("W1 T-1631 enabled 생략 + 토큰은 완료다 — Gateway 도 이 토큰으로 봇을 띄운다", () => {
    expect(isCompleteSetup(withTelegram({ botToken: "t" }))).toBe(true);
    expect(telegramTokenSwitchedOn({ botToken: "t" })).toBe("t");
  });

  it("W2 T-1631 enabled·토큰을 다 생략한 항목은 완료다 — 꺼짐이라 물을 것이 없다", () => {
    expect(isCompleteSetup(withTelegram({}))).toBe(true);
    expect(telegramTokenSwitchedOn({})).toBeUndefined();
  });
});

describe("T-130 기술자에서 만든 스키마", () => {
  const baseline = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../../fixtures/provider-layer-baseline.json"), "utf8"),
  ) as { isCompleteSetup: Record<string, boolean> };
  const wrap = (providers: unknown): unknown => ({
    version: 1,
    providers,
    defaultModel: "m",
    channels: { cli: { enabled: true } },
  });

  it("C-07 isProviderId: 4개 id 통과, foo·빈 문자열 거부", () => {
    for (const id of ["claudecode", "anthropic", "openai", "google"]) expect(isProviderId(id)).toBe(true);
    expect(isProviderId("foo")).toBe(false);
    expect(isProviderId("")).toBe(false);
  });

  it("C-08 ProvidersConfigSchema 기존 모양 통과", () => {
    expect(Value.Check(ProvidersConfigSchema, { claudecode: { enabled: true } })).toBe(true);
    expect(Value.Check(ProvidersConfigSchema, { anthropic: { apiKey: "k" } })).toBe(true);
    expect(Value.Check(ProvidersConfigSchema, { openai: { apiKey: "k", enabled: false } })).toBe(true);
  });

  it("C-09 모르는 id 는 스키마를 통과한다", () => {
    expect(Value.Check(ProvidersConfigSchema, { foo: { apiKey: "x" } })).toBe(true);
    expect(Value.Check(ProvidersConfigSchema, { anthropic: { apiKey: "k" }, bar: {} })).toBe(true);
  });

  it("C-10 isCompleteSetup 6입력 = 기준값", () => {
    const inputs: Record<string, unknown> = {
      empty: {},
      anthropicEmptyKey: { anthropic: { apiKey: "" } },
      anthropicKey: { anthropic: { apiKey: "k" } },
      googleKey: { google: { apiKey: "k" } },
      claudecodeOn: { claudecode: { enabled: true } },
      unknownOnly: { foo: { apiKey: "k" } },
    };
    expect(Object.keys(inputs).sort()).toEqual(Object.keys(baseline.isCompleteSetup).sort());
    for (const [name, providers] of Object.entries(inputs)) {
      expect(isCompleteSetup(wrap(providers)), name).toBe(baseline.isCompleteSetup[name]);
    }
  });

  it("C-11 unknownProviderIds", () => {
    expect(new Set(unknownProviderIds({ providers: { anthropic: {}, foo: {}, bar: {} } }))).toEqual(new Set(["foo", "bar"]));
    expect(unknownProviderIds({ providers: { anthropic: {} } })).toEqual([]);
    expect(unknownProviderIds({})).toEqual([]);
  });
});

describe("T-137 providers.<id>.models (C1–C5)", () => {
  const wrapProviders = (providers: unknown) => ({
    version: 1,
    providers,
    defaultModel: "x",
    channels: { cli: { enabled: true } },
  });

  it("C1 models 가 없는 옛 설정이 통과한다", () => {
    expect(Value.Check(ProvidersConfigSchema, { openrouter: { apiKey: "k" }, claudecode: { enabled: true } })).toBe(true);
    expect(isCompleteSetup(wrapProviders({ anthropic: { apiKey: "k" } }))).toBe(true);
  });

  it("C2 접두사 표기든 아니든 models 는 통과한다", () => {
    expect(Value.Check(ProvidersConfigSchema, { openrouter: { apiKey: "k", models: ["x-ai/grok-4"] } })).toBe(true);
    expect(Value.Check(ProvidersConfigSchema, { openrouter: { apiKey: "k", models: ["openrouter:x-ai/grok-4"] } })).toBe(true);
  });

  it("C3 빈 문자열 항목·배열이 아닌 값은 거부한다", () => {
    expect(Value.Check(ProvidersConfigSchema, { openrouter: { apiKey: "k", models: [""] } })).toBe(false);
    expect(Value.Check(ProvidersConfigSchema, { openrouter: { apiKey: "k", models: "x" } })).toBe(false);
  });

  it("C4 키 없는 provider(claudecode) 항목도 models 를 받는다 (조용히 무시되는 칸을 두지 않는다)", () => {
    expect(Value.Check(ProvidersConfigSchema, { claudecode: { enabled: true, models: ["cc-x"] } })).toBe(true);
    expect(Value.Check(ProvidersConfigSchema, { claudecode: { enabled: true, models: [""] } })).toBe(false);
  });
});

describe("T-138 로컬 서버 항목 스키마 (L4–L7)", () => {
  const withProviders = (providers: unknown): unknown => ({ ...(VALID as object), providers });
  const entryProps = (id: string) =>
    (ProvidersConfigSchema as unknown as { properties: Record<string, { properties: Record<string, unknown> }> }).properties[id]!
      .properties;

  it("T-138 L4 claudecode 항목은 {enabled, models?} 그대로 — baseUrl·contextWindow 칸이 정의에 없다", () => {
    expect(Object.keys(entryProps("claudecode")).sort()).toEqual(["enabled", "models"]);
    expect(Value.Check(ProvidersConfigSchema, { claudecode: { enabled: true } })).toBe(true);
    expect(Value.Check(ProvidersConfigSchema, { claudecode: { enabled: true, models: ["cc-x"] } })).toBe(true);
    expect(Value.Check(ProvidersConfigSchema, { claudecode: { enabled: false } })).toBe(false);
  });

  it("T-138 L5 키 있는 항목은 {apiKey?, enabled?, models?} 그대로 — 새 칸이 정의에 없다", () => {
    for (const id of ["anthropic", "openai", "google", "openrouter", "deepseek", "groq", "together", "fireworks", "minimax", "kimi-coding"]) {
      expect(Object.keys(entryProps(id)).sort(), id).toEqual(["apiKey", "enabled", "models"]);
    }
    expect(Value.Check(ProvidersConfigSchema, { openai: { apiKey: "k", enabled: false, models: ["x"] } })).toBe(true);
    expect(Value.Check(ProvidersConfigSchema, { openai: { apiKey: "" } })).toBe(false);
  });

  it("T-138 L6 로컬 서버 항목: baseUrl·contextWindow 를 받고 잘못된 칸 타입은 거부한다", () => {
    for (const id of ["ollama", "lmstudio", "vllm"]) {
      expect(Value.Check(ProvidersConfigSchema, { [id]: { enabled: true } }), id).toBe(true);
      expect(Value.Check(ProvidersConfigSchema, { [id]: { enabled: true, models: ["m"] } }), id).toBe(true);
    }
    const ok = { ollama: { enabled: true, baseUrl: "http://x:1/v1", contextWindow: 32768 } };
    expect(Value.Check(ProvidersConfigSchema, ok)).toBe(true);
    expect(isCompleteSetup(withProviders(ok))).toBe(true);
    for (const bad of [{ contextWindow: 0 }, { contextWindow: 1.5 }, { contextWindow: "8k" }, { baseUrl: "" }, { baseUrl: 5 }]) {
      expect(Value.Check(ProvidersConfigSchema, { ollama: { enabled: true, ...bad } }), JSON.stringify(bad)).toBe(false);
    }
    // keyless entries only exist to switch the server on
    expect(Value.Check(ProvidersConfigSchema, { ollama: { enabled: false } })).toBe(false);
  });

  it("T-138 L6 URL 모양은 스키마가 검사하지 않는다 — 오타 하나로 설정 전체가 미완료가 되지 않는다", () => {
    const typo = withProviders({ anthropic: { apiKey: "k" }, ollama: { enabled: true, baseUrl: "192.168.0.5:11434" } });
    expect(isCompleteSetup(typo)).toBe(true);
  });

  it("T-138 L7 main 시점의 옛 설정 모양이 그대로 통과한다", () => {
    const old = withProviders({
      claudecode: { enabled: true },
      anthropic: { apiKey: "sk-ant-x", models: ["claude-x"] },
      openai: { enabled: false },
      google: { apiKey: "AIza-x" },
      openrouter: { apiKey: "sk-or-x", models: ["a/b"] },
      "kimi-coding": { apiKey: "k" },
    });
    expect(Value.Check(ProvidersConfigSchema, (old as { providers: unknown }).providers)).toBe(true);
    expect(isCompleteSetup(old)).toBe(true);
  });
});

describe("tools.web.search 의 backend 키 칸 (T-222 C4)", () => {
  const withSearch = (search: Record<string, unknown>) => ({
    ...(VALID as Record<string, unknown>),
    tools: { web: { search } },
  });

  it("C4 { enabled, brave: { apiKey } } 는 통과, apiKey 가 숫자면 거절", () => {
    expect(Value.Check(WizardConfigSchema, withSearch({ enabled: true, brave: { apiKey: "k" } }))).toBe(true);
    expect(Value.Check(WizardConfigSchema, withSearch({ enabled: true, brave: { apiKey: 1 } }))).toBe(false);
  });
});

describe("T-1523 isCompleteSetup 은 Gateway 와 같은 해석으로 provider 를 센다", () => {
  const withProviders = (providers: unknown): unknown => ({ ...(VALID as object), providers });

  it("W1 형이 틀린 provider 옆에 정상 provider 가 있으면 완료", () => {
    expect(isCompleteSetup(withProviders({ openai: { apiKey: 1 }, anthropic: { apiKey: "k" } }))).toBe(true);
  });

  it("W2 켜질 provider 가 형이 틀린 것뿐이면 미완료", () => {
    expect(isCompleteSetup(withProviders({ openai: { apiKey: 1 } }))).toBe(false);
  });

  it("W3 claudecode{enabled:false} 는 꺼진 것일 뿐 — 정상 provider 와 함께면 완료", () => {
    expect(isCompleteSetup(withProviders({ claudecode: { enabled: false }, anthropic: { apiKey: "k" } }))).toBe(true);
  });

  it("W4 범위만 틀린 contextWindow:0 인 로컬 서버만 있어도 완료 (Gateway 가 그 provider 로 뜬다)", () => {
    expect(isCompleteSetup(withProviders({ ollama: { enabled: true, contextWindow: 0 } }))).toBe(true);
  });

  it("W5 providers 밖 절은 여전히 스키마로 본다", () => {
    const { version: _v, ...noVersion } = VALID as Record<string, unknown>;
    const { defaultModel: _d, ...noModel } = VALID as Record<string, unknown>;
    expect(isCompleteSetup(noVersion)).toBe(false);
    expect(isCompleteSetup(noModel)).toBe(false);
  });

  it("W6 providers:[] 는 미완료", () => {
    expect(isCompleteSetup(withProviders([]))).toBe(false);
  });
});

describe("T-1630 isCompleteSetup 은 providers 밖도 Gateway 가 받아들이면 완료로 본다", () => {
  const base = VALID as Record<string, unknown>;
  const withField = (key: string, value: unknown): Record<string, unknown> => ({ ...base, [key]: value });
  const withTelegram = (telegram: unknown): Record<string, unknown> => ({
    ...base,
    channels: { cli: { enabled: true }, telegram },
  });

  it.each(["fr", "ja", 1, null])("N1 language %j 는 완료 (쓰기 스키마는 거부)", (language) => {
    expect(isCompleteSetup(withField("language", language))).toBe(true);
    expect(Value.Check(WizardConfigSchema, withField("language", language))).toBe(false);
  });

  it.each([
    ["allowedChatIds 문자열 원소", { allowedChatIds: ["-100123"] }],
    ["ownerId 문자열", { ownerId: "x" }],
  ])("N3 켠 Telegram 의 %s 는 완료", (_name, extra) => {
    const cfg = withTelegram({ enabled: true, botToken: "t", ...extra });
    expect(isCompleteSetup(cfg)).toBe(true);
    expect(Value.Check(WizardConfigSchema, cfg)).toBe(false);
  });

  it("N6a 문서 예시대로 enabled 없이 backend 키만 쓴 검색 설정은 완료", () => {
    const cfg = withField("tools", { web: { search: { brave: { apiKey: "BSA-x" } } } });
    expect(isCompleteSetup(cfg)).toBe(true);
    expect(Value.Check(WizardConfigSchema, cfg)).toBe(false);
  });

  it("N6b provider·maxResults 만 쓴 검색 설정은 완료", () => {
    expect(isCompleteSetup(withField("tools", { web: { search: { provider: "brave", maxResults: 5 } } }))).toBe(true);
  });

  it.each([
    ["search.enabled 문자열", { web: { search: { enabled: "yes" } } }],
    ["search 숫자", { web: { search: 1 } }],
    ["tools 문자열", "x"],
  ])("N7 tools 형 불일치(%s)는 완료", (_name, tools) => {
    expect(isCompleteSetup(withField("tools", tools))).toBe(true);
    expect(Value.Check(WizardConfigSchema, withField("tools", tools))).toBe(false);
  });

  it.each(["x", { maintenanceModel: 1 }])("N8 projects %j 는 완료", (projects) => {
    expect(isCompleteSetup(withField("projects", projects))).toBe(true);
  });

  it.each([{ injectionScan: { enabled: "no" } }, 1])("N9 security %j 는 완료", (security) => {
    expect(isCompleteSetup(withField("security", security))).toBe(true);
  });

  it.each(["20", -1, 0])("N10 historyLimit %j 는 완료", (historyLimit) => {
    expect(isCompleteSetup(withField("historyLimit", historyLimit))).toBe(true);
  });

  it("N11 틀린 칸을 한꺼번에 담아도 완료", () => {
    const cfg = {
      ...base,
      language: "ja",
      channels: {
        cli: { enabled: true },
        telegram: { enabled: true, botToken: "t", inlineButtons: "owner", allowedChatIds: "x", ownerId: "x" },
      },
      tools: { web: { search: { provider: "brave" } } },
      projects: { maintenanceModel: 1 },
      security: { injectionScan: { enabled: "no" } },
      historyLimit: "20",
    };
    expect(isCompleteSetup(cfg)).toBe(true);
  });

  it.each([
    ["version 없음", undefined],
    // `version 2` left this table with T-1615: a newer build's config is not unfinished (NF1 below).
    ['version "1"', "1"],
    ["version 0", 0],
  ])("M1 %s 는 미완료", (_name, version) => {
    const { version: _v, ...rest } = base;
    expect(isCompleteSetup(version === undefined ? rest : { ...rest, version })).toBe(false);
  });

  it.each([
    ["없음", undefined],
    ["빈 문자열", ""],
    ["숫자", 1],
    ["null", null],
  ])("M2 defaultModel %s 은 미완료", (_name, defaultModel) => {
    const { defaultModel: _d, ...rest } = base;
    expect(isCompleteSetup(defaultModel === undefined ? rest : { ...rest, defaultModel })).toBe(false);
  });

  it.each([
    ["channels 없음", undefined],
    ["channels {}", {}],
    ["cli 없이 telegram 만", { telegram: { enabled: false } }],
    ["cli.enabled false", { cli: { enabled: false } }],
    ['cli.enabled "true"', { cli: { enabled: "true" } }],
    ["channels 문자열", "x"],
  ])("M3 %s 는 미완료", (_name, channels) => {
    const { channels: _c, ...rest } = base;
    expect(isCompleteSetup(channels === undefined ? rest : { ...rest, channels })).toBe(false);
  });

  it.each([{}, null, undefined, [], "x", 1])("M4 객체가 아닌 최상위(%j)는 예외 없이 미완료", (raw) => {
    expect(isCompleteSetup(raw)).toBe(false);
  });

  it("M5 표지만 있고 provider 가 없으면 미완료", () => {
    const { providers: _p, ...rest } = base;
    expect(isCompleteSetup({ ...rest, providers: {} })).toBe(false);
    expect(isCompleteSetup(rest)).toBe(false);
  });

  it.each([
    ["T1 토큰 없음", { enabled: true }],
    ["T2 빈 토큰", { enabled: true, botToken: "" }],
    ["T3 토큰 숫자", { enabled: true, botToken: 123 }],
    ["T4 토큰 null", { enabled: true, botToken: null }],
    ["B19 T-1670 T5 공백 토큰", { enabled: true, botToken: "  " }],
    ["B19 T-1670 W1b 탭·개행 공백 토큰", { enabled: true, botToken: "\t\n " }],
  ])("켠 Telegram 의 %s 는 미완료", (_name, telegram) => {
    expect(isCompleteSetup(withTelegram(telegram))).toBe(false);
  });

  it.each([
    ["B19 T-1670 W2 앞뒤 공백 + 내용 있는 토큰", { enabled: true, botToken: " abc " }],
    ["B19 T-1670 W3 내용 있는 토큰", { enabled: true, botToken: "123:ABC" }],
    ['T6 enabled "true"', { enabled: "true" }],
    ["T6 enabled 1", { enabled: 1 }],
    ["T6 enabled false", { enabled: false }],
    ["T7 telegram 문자열", "x"],
    ["T7 telegram null", null],
    ["T7 telegram 숫자", 1],
    ["T8 켠 항목 + 토큰 + 공유 칸 전부 틀림", { enabled: true, botToken: "t", ownerId: "x", allowedChatIds: "x", inlineButtons: 1 }],
  ])("%s 는 완료", (_name, telegram) => {
    expect(isCompleteSetup(withTelegram(telegram))).toBe(true);
  });

  it.each([
    ["T1", {}],
    ["T2", { botToken: "" }],
    ["T5", { botToken: "  " }],
    ["W1b", { botToken: "\t\n " }],
    ["W2", { botToken: " abc " }],
    ["W3", { botToken: "123:ABC" }],
  ])("B19 T-1670 W4 켠 항목 %s 의 완료 판정은 Gateway 판정(telegramTokenSwitchedOn)과 같다", (_name, token) => {
    const gatewayOn = telegramTokenSwitchedOn({ enabled: true, ...token }) !== undefined;
    expect(isCompleteSetup(withTelegram({ enabled: true, ...token }))).toBe(gatewayOn);
  });

  it("X1 모르는 칸은 완료를 가르지 않는다", () => {
    expect(isCompleteSetup(withField("someOtherKey", "keep"))).toBe(true);
  });
});

describe("T-1615 더 새 빌드가 쓴 설정 — newerConfigFormat·isCompleteSetup", () => {
  it("T-1615 NF1 { version: 2 } 만 있어도 더 새 판이고 미완료로 보지 않는다", () => {
    expect(newerConfigFormat({ version: 2 })).toEqual({ kind: "version", found: 2, known: 1 });
    expect(isCompleteSetup({ version: 2 })).toBe(true);
  });

  it("T-1615 NF2 높은 판에 표지가 있어도 같다", () => {
    const raw = { version: 99, defaultModel: "m", channels: { cli: { enabled: true } } };
    expect(newerConfigFormat(raw)).toEqual({ kind: "version", found: 99, known: 1 });
    expect(isCompleteSetup(raw)).toBe(true);
  });

  it("T-1615 NF3 완전한 version 1 설정은 더 새 판이 아니고 완료다", () => {
    expect(newerConfigFormat(VALID)).toBeUndefined();
    expect(isCompleteSetup(VALID)).toBe(true);
  });

  it("T-1615 NF4 version·defaultModel 없는 설정은 지금처럼 미완료", () => {
    const { version: _v, defaultModel: _d, ...rest } = VALID as Record<string, unknown>;
    expect(newerConfigFormat(rest)).toBeUndefined();
    expect(isCompleteSetup(rest)).toBe(false);
  });

  it.each([["2"], [1.5], [0], [-1], [null]])("T-1615 NF5 version %j 은 더 새 판이 아니다", (version) => {
    const raw = { ...(VALID as Record<string, unknown>), version };
    expect(newerConfigFormat(raw)).toBeUndefined();
    expect(isCompleteSetup(raw)).toBe(false);
  });

  it("T-1615 NF6 version 1 에 모르는 칸(하위 객체 안 포함)이 있어도 더 새 판이 아니다", () => {
    const raw = {
      ...(VALID as Record<string, unknown>),
      channels: { cli: { enabled: true, futureKnob: 1 } },
      futureSection: { a: 1 },
    };
    expect(newerConfigFormat(raw)).toBeUndefined();
    expect(isCompleteSetup(raw)).toBe(isCompleteSetup(VALID));
  });

  it("T-1615 NF7 한계는 스키마의 version literal 에서 읽는다", () => {
    const known = knownVersionOf(WizardConfigSchema);
    expect(known).toBe(1);
    expect(newerConfigFormat({ version: (known ?? 0) + 1 })?.kind).toBe("version");
    expect(newerConfigFormat({ version: known })).toBeUndefined();
  });
});
