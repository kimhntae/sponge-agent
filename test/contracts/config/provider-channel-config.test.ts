/**
 * T-1523 — 설정의 providers·channels.telegram 절 해석: 그 provider 가 읽는 칸의 "형"만 본다.
 * 형이 틀린 칸이 있으면 그 엔트리는 통째로 건너뛰고(skipped) 무엇이 틀렸는지 issues 에 남긴다.
 */
import { describe, expect, it } from "vitest";
import {
  configIssuePath,
  parseProviderSections,
  parseTelegramSection,
  providerSwitchedOnByConfig,
  telegramTokenSwitchedOn,
} from "../../../src/contracts/config/provider-channel-config.js";
import { providerDescriptor } from "../../../src/contracts/providers/descriptor.js";

const providers = (section: unknown) => parseProviderSections({ providers: section });
const telegram = (channels: unknown) => parseTelegramSection({ channels });

describe("T-1523 parseProviderSections", () => {
  it("P1 정상 설정은 issues 0건, 네 엔트리 모두 결과에 있다", () => {
    const r = providers({
      anthropic: { apiKey: "k", models: ["m"] },
      openai: { apiKey: "k", enabled: false },
      claudecode: { enabled: true },
      ollama: { enabled: true, baseUrl: "http://x:1/v1", contextWindow: 32768 },
    });
    expect(r.issues).toEqual([]);
    expect(r.skipped.size).toBe(0);
    expect(Object.keys(r.entries).sort()).toEqual(["anthropic", "claudecode", "ollama", "openai"]);
    expect(r.entries.ollama).toEqual({ enabled: true, baseUrl: "http://x:1/v1", contextWindow: 32768 });
  });

  it("P2 keyless enabled:false 는 틀린 것이 아니다 — 남고 꺼져 있다", () => {
    const r = providers({ claudecode: { enabled: false }, ollama: { enabled: false } });
    expect(r.issues).toEqual([]);
    expect(providerSwitchedOnByConfig(providerDescriptor("claudecode"), r.entries.claudecode)).toBe(false);
    expect(providerSwitchedOnByConfig(providerDescriptor("ollama"), r.entries.ollama)).toBe(false);
  });

  it("P3 빈 apiKey 는 형이 맞다 — issues 0건, 켜지지 않음", () => {
    const r = providers({ openai: { apiKey: "" } });
    expect(r.issues).toEqual([]);
    expect(providerSwitchedOnByConfig(providerDescriptor("openai"), r.entries.openai)).toBe(false);
  });

  it.each([{ contextWindow: 0 }, { baseUrl: "192.168.0.5:11434" }, { contextWindow: 1.5 }])(
    "P4 범위·모양만 틀린 로컬 서버 값 %j 은 issues 0건",
    (bad) => {
      const r = providers({ ollama: { enabled: true, ...bad } });
      expect(r.issues).toEqual([]);
      expect(r.entries.ollama).toBeDefined();
    },
  );

  it("P5 apiKey 가 숫자면 그 provider 가 빠지고 칸이 보고된다", () => {
    const r = providers({ openai: { apiKey: 12345 } });
    expect(r.entries.openai).toBeUndefined();
    expect(r.skipped.has("openai")).toBe(true);
    expect(r.issues).toEqual([{ section: "providers", id: "openai", field: "apiKey" }]);
  });

  it("P6 enabled 가 문자열이면 빠진다", () => {
    expect(providers({ anthropic: { apiKey: "k", enabled: "yes" } }).issues).toEqual([
      { section: "providers", id: "anthropic", field: "enabled" },
    ]);
  });

  it.each([["m"], [[1]]])("P7 models 가 %j 면 빠진다", (models) => {
    const r = providers({ anthropic: { apiKey: "k", models } });
    expect(r.entries.anthropic).toBeUndefined();
    expect(r.issues).toEqual([{ section: "providers", id: "anthropic", field: "models" }]);
  });

  it.each([
    [{ contextWindow: "8k" }, "contextWindow"],
    [{ baseUrl: 5 }, "baseUrl"],
  ])("P8 로컬 서버 %j 는 빠진다", (bad, field) => {
    const r = providers({ ollama: { enabled: true, ...bad } });
    expect(r.entries.ollama).toBeUndefined();
    expect(r.issues).toEqual([{ section: "providers", id: "ollama", field }]);
  });

  it.each(["sk-x", null, []])("P9 엔트리가 객체가 아니면(%j) 엔트리 자체를 보고한다", (entry) => {
    const r = providers({ openai: entry });
    expect(r.entries.openai).toBeUndefined();
    expect(r.issues).toEqual([{ section: "providers", id: "openai", field: null }]);
  });

  it("P10 모르는 id 는 여기서 보고하지 않는다", () => {
    expect(providers({ foo: { apiKey: 1 } }).issues).toEqual([]);
  });

  it("P11 틀린 칸만 보고한다", () => {
    const r = providers({ anthropic: { apiKey: 1, enabled: "x", models: ["ok"] } });
    expect(new Set(r.issues.map((i) => i.field))).toEqual(new Set(["apiKey", "enabled"]));
  });

  it("P12 그 provider 가 읽지 않는 칸의 형은 보지 않는다", () => {
    const r = providers({ openai: { apiKey: "k", baseUrl: 5 }, claudecode: { enabled: true, apiKey: 1 } });
    expect(r.issues).toEqual([]);
    expect(r.entries.openai).toEqual({ apiKey: "k" });
    expect(r.entries.claudecode).toEqual({ enabled: true });
  });

  it("P13 틀린 provider 하나가 다른 provider 를 막지 않는다", () => {
    const r = providers({ openai: { apiKey: 1 }, anthropic: { apiKey: "k" } });
    expect(r.entries.anthropic).toEqual({ apiKey: "k" });
  });

  it.each([[[]], ["x"], [5]])("P14 providers 절이 %j 면 절 단위 1건, 알려진 provider 전부 skipped", (section) => {
    const r = providers(section);
    expect(r.issues).toEqual([{ section: "providers", id: null, field: null }]);
    expect(r.entries).toEqual({});
    expect(r.skipped.has("anthropic")).toBe(true);
    expect(r.skipped.has("claudecode")).toBe(true);
  });

  it("P15 providers 절이 없거나 비면 issues 0건", () => {
    expect(parseProviderSections({}).issues).toEqual([]);
    expect(providers({}).issues).toEqual([]);
  });
});

describe("T-1523 parseTelegramSection", () => {
  it("T1 정상", () => {
    const r = telegram({ telegram: { enabled: true, botToken: "t" } });
    expect(r).toEqual({ entry: { enabled: true, botToken: "t" }, skipped: false, issues: [] });
  });

  it("T2 botToken 이 숫자면 건너뛴다", () => {
    const r = telegram({ telegram: { botToken: 123 } });
    expect(r.entry).toBeUndefined();
    expect(r.skipped).toBe(true);
    expect(r.issues).toEqual([{ section: "channels", id: "telegram", field: "botToken" }]);
  });

  it("T3 enabled 가 문자열이면 건너뛴다", () => {
    expect(telegram({ telegram: { enabled: "true", botToken: "t" } }).issues).toEqual([
      { section: "channels", id: "telegram", field: "enabled" },
    ]);
  });

  it("T4 다른 칸(ownerId·allowedChatIds)은 여기서 보지 않는다", () => {
    expect(telegram({ telegram: { botToken: "t", ownerId: {}, allowedChatIds: 5 } }).issues).toEqual([]);
  });

  it("T5 channels 가 객체가 아니거나 telegram 이 객체가 아니면", () => {
    expect(telegram("x").issues).toEqual([{ section: "channels", id: null, field: null }]);
    expect(telegram({ telegram: "t" }).issues).toEqual([{ section: "channels", id: "telegram", field: null }]);
    expect(telegram("x").skipped).toBe(true);
  });

  it("T6 channels·telegram 이 없으면 issues 0건", () => {
    expect(parseTelegramSection({}).issues).toEqual([]);
    expect(telegram({ cli: { enabled: true } })).toEqual({ skipped: false, issues: [] });
  });
});

describe("T-1523 providerSwitchedOnByConfig·configIssuePath", () => {
  it("S1 키 있는 provider", () => {
    const d = providerDescriptor("openai");
    expect(providerSwitchedOnByConfig(d, { apiKey: "k" })).toBe(true);
    expect(providerSwitchedOnByConfig(d, { apiKey: "k", enabled: true })).toBe(true);
    expect(providerSwitchedOnByConfig(d, { apiKey: "k", enabled: false })).toBe(false);
    expect(providerSwitchedOnByConfig(d, { apiKey: "" })).toBe(false);
    expect(providerSwitchedOnByConfig(d, {})).toBe(false);
    expect(providerSwitchedOnByConfig(d, undefined)).toBe(false);
  });

  it("S2 keyless provider", () => {
    const d = providerDescriptor("claudecode");
    expect(providerSwitchedOnByConfig(d, { enabled: true })).toBe(true);
    expect(providerSwitchedOnByConfig(d, { enabled: false })).toBe(false);
    expect(providerSwitchedOnByConfig(d, {})).toBe(false);
  });

  it("경로 표기", () => {
    expect(configIssuePath({ section: "providers", id: "openai", field: "apiKey" })).toBe("providers.openai.apiKey");
    expect(configIssuePath({ section: "channels", id: "telegram", field: null })).toBe("channels.telegram");
    expect(configIssuePath({ section: "providers", id: null, field: null })).toBe("providers");
  });
});

describe("T-1631 telegramTokenSwitchedOn — 설정이 Telegram 을 켜는 토큰 (enabled 생략은 켜짐)", () => {
  it.each([
    ["K1 항목 없음", undefined, undefined],
    ["K2 켜진 항목 + 토큰", { enabled: true, botToken: "t" }, "t"],
    ["K3 enabled 생략 + 토큰은 켜짐", { botToken: "t" }, "t"],
    ["K4 enabled:false 면 토큰이 있어도 꺼짐", { enabled: false, botToken: "t" }, undefined],
    ["K5 켜졌는데 공백 토큰", { enabled: true, botToken: "   " }, undefined],
    ["K6 enabled 생략 + 빈 토큰", { botToken: "" }, undefined],
    ["K6 enabled 생략 + 공백 토큰", { botToken: "  " }, undefined],
    ["K7 enabled 생략 토큰도 trim", { botToken: "  t  " }, "t"],
    ["K7 켜진 항목 토큰의 탭·줄바꿈도 trim", { enabled: true, botToken: "\tt\n" }, "t"],
    ["K8 켜졌는데 토큰 칸 없음", { enabled: true }, undefined],
    ["K8 빈 항목", {}, undefined],
    ["K9 enabled:false 만", { enabled: false }, undefined],
  ] as const)("%s", (_name, entry, expected) => {
    expect(telegramTokenSwitchedOn(entry)).toBe(expected);
  });

  it("K10 같은 입력이면 같은 답이고 동결한 입력도 바꾸지 않는다", () => {
    const entry = Object.freeze({ botToken: " t " });
    expect(telegramTokenSwitchedOn(entry)).toBe(telegramTokenSwitchedOn(entry));
    expect(telegramTokenSwitchedOn(entry)).toBe("t");
    expect(entry).toEqual({ botToken: " t " });
  });
});
