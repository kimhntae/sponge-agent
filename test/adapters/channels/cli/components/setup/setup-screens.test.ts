/**
 * 설치 위자드의 화면 — 한국어는 문구를 옮기기 전과 글자 단위로 같고, 영어 화면에는 한글이 없다.
 *
 * `test/fixtures/setup-screens-baseline-ko.json` 은 2026-10-13 에 문구를 옮기기 **전** 코드(`95f9f019`)로 단계 컴포넌트를
 * 그린 프레임이다(뜰 때 37장 — 옛 서비스 정의 안내가 없어지며 그 화면 `restartLegacy` 한 장을 지워 36장, T-237 에서 후보 안의 저장된 모델에도 `(현재 설정)` 을 붙이기로 하며 `model` 한 장의 그 줄을 바꿈, T-337 에서 확인 화면의 영어로 박혀 있던 라벨 넷(Provider·Default model·Channels·Web Search)을 카탈로그로 옮기며 `review`·`reviewWebSearch` 두 장의 그 라벨을 한국어로 바꿈, T-356 에서 도구·채널 단계에 박혀 있던 `[e]dit`·`Token:` 을 카탈로그로 옮기며 `tools*`·`channel*` 일곱 장의 그 라벨을 `[e] 수정`·`토큰:` 으로 바꿈, T-391 에서 API 키 단계 제목에 박혀 있던 `API Key` 를 카탈로그로 옮기며 `apiKey*` 세 장의 제목을 `<이름> API 키` 로 바꿈, 2026-12-18 에 머리줄의 영어 소개를 시작 화면과 같은 소개로 바꾸며 `header:*` 여덟 장을 다시 그림, T-2235 에서 스킬 단계가 늘어 `header:*` 여덟 장의 번호를 다시 그리고 `skills` 한 장을 더해 37장, T-2377 에서 스킬 행에 설명을 붙이고 범례·사유 줄을 두며 `skills` 한 장을 계약대로 다시 씀).단계 컴포넌트에는 전용 테스트가 없었으므로 "한국어 화면이 그대로다"의 비교 대상이 이것뿐이다 —
 * **픽스처의 값은 손으로 고치지 않는다.**
 */
import React from "react";
import { render, renderToString } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { ApiKeyStep } from "../../../../../../src/adapters/channels/cli/components/setup/ApiKeyStep.js";
import { ChannelStep } from "../../../../../../src/adapters/channels/cli/components/setup/ChannelStep.js";
import { ModelStep } from "../../../../../../src/adapters/channels/cli/components/setup/ModelStep.js";
import { ProviderStep } from "../../../../../../src/adapters/channels/cli/components/setup/ProviderStep.js";
import { RestartStep } from "../../../../../../src/adapters/channels/cli/components/setup/RestartStep.js";
import { ReviewStep } from "../../../../../../src/adapters/channels/cli/components/setup/ReviewStep.js";
import { RunModeStep } from "../../../../../../src/adapters/channels/cli/components/setup/RunModeStep.js";
import { SkillsStep } from "../../../../../../src/adapters/channels/cli/components/setup/SkillsStep.js";
import { SetupResult } from "../../../../../../src/adapters/channels/cli/components/setup/SetupResult.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import { TelegramClaimStep } from "../../../../../../src/adapters/channels/cli/components/setup/TelegramClaimStep.js";
import { ToolsStep } from "../../../../../../src/adapters/channels/cli/components/setup/ToolsStep.js";
import { WizardStepHeader } from "../../../../../../src/adapters/channels/cli/components/setup/WizardStepHeader.js";
import { WizardApp } from "../../../../../../src/adapters/channels/cli/setup-wizard.js";
import type { Locale } from "../../../../../../src/contracts/config/locale.js";
import type { SetupEnvironment } from "../../../../../../src/core/setup/run-mode.js";
import { createInitialState, reduce, type WizardState } from "../../../../../../src/core/setup/wizard-machine.js";
import { SecretPlaceStep } from "../../../../../../src/adapters/channels/cli/components/setup/SecretPlaceStep.js";
import { saveNotExpected } from "../../../../../helpers/open-setup.js";
import { prefillFromRaw } from "../../../../../helpers/wizard-prefill.js";
import { HANGUL } from "../../../../../helpers/copy-leaves.js";
import { telegramSetupDescriptor } from "../../../../../../src/adapters/channels/telegram/setup-descriptor.js";
import { IDLE_CLAIM_PAUSE } from "../../../../../helpers/setup-gateway-port.js";
import { lastScreen } from "../../../../../helpers/ink-screen.js";

const baseline = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "../../../../../fixtures/setup-screens-baseline-ko.json"), "utf8"),
) as Record<string, string>;

const noop = () => {};
const frame = (component: unknown, props: Record<string, unknown>): string =>
  renderToString(React.createElement(component as React.FC, props), { columns: 100 });

const env = (installed: boolean, available: boolean): SetupEnvironment => ({
  installed,
  gatewayRunning: installed,
  service: available ? { available: true } : { available: false, reason: "unsupported-platform" },
});

/** 확인 화면용으로 채운 상태 — anthropic, Telegram(owner 있음), 웹 검색 켬. */
function filledState(locale: Locale): { state: WizardState; toggled: WizardState } {
  let state = createInitialState(telegramSetupDescriptor.displayName, env(false, true), undefined, locale);
  const actions: Parameters<typeof reduce>[1][] = [
    { type: "toggle_provider", provider: "anthropic" },
    { type: "set_api_key", provider: "anthropic", key: "sk-ant-zzz" },
    { type: "set_model", model: "claude-x" },
    { type: "toggle_channel" },
    { type: "set_channel_token", token: "123:abc" },
  ];
  for (const action of actions) state = reduce(state, action);
  state = reduce({ ...state, step: "owner_claim" }, { type: "confirm_channel_owner", ownerId: 77 });
  return { state, toggled: reduce(state, { type: "toggle_web_search" }) };
}

/** 기준 프레임을 뜰 때와 같은 입력으로 37장을 그린다 — 달라진 것은 문구 prop 뿐이다. */
function frames(locale: Locale): Record<string, string> {
  const text = setupText(locale);
  const { state, toggled } = filledState(locale);
  const models = [{ profileId: "p1", model: "claude-x", provider: "anthropic", isDefault: true }];
  const nav = { onNext: noop, onPrev: noop };
  const provider = { cursor: 0, onMoveCursor: noop, onToggle: noop, ...nav, text: text.provider };
  const apiKey = { onKeep: noop, onSubmit: noop, onPrev: noop, text };
  const model = { models, onSelect: noop, ...nav, text: text.model };
  const tools = { onToggleWebSearch: noop, onSetApiKey: noop, ...nav, text };
  const channel = { onToggleTelegram: noop, onSetToken: noop, ...nav, text };
  const claim = { round: "first", gatewayRunning: false, onContinue: noop, onPrev: noop, text };
  const review = { onConfirm: noop, onPrev: noop, text };
  const runMode = { onSelect: noop, ...nav, text: text.runMode };
  const restart = { onSelect: noop, ...nav, text: text.restart };
  const result = { onDone: noop, text };
  const quiet = { error: null, attempted: false };
  const failed = { error: "ERR", attempted: true };

  const out: Record<string, string> = {
    providerEmpty: frame(ProviderStep, { ...provider, selected: new Set(), ...failed }),
    providerPicked: frame(ProviderStep, { ...provider, selected: new Set(["claudecode"]), cursor: 0, ...quiet }),
    apiKeyEmpty: frame(ApiKeyStep, { ...apiKey, provider: "anthropic", currentValue: "", kept: false, index: 0, total: 2, error: "ERR", attempted: false }),
    apiKeyKept: frame(ApiKeyStep, { ...apiKey, provider: "openai", currentValue: "", kept: true, index: 1, total: 2, ...quiet }),
    apiKeyTyped: frame(ApiKeyStep, { ...apiKey, provider: "google", currentValue: "AIzaSECRET", kept: false, index: 0, total: 1, ...quiet }),
    model: frame(ModelStep, { ...model, currentModel: "p1", ...quiet }),
    modelLoadingWithSaved: frame(ModelStep, { ...model, currentModel: "old-model", ...failed, loading: true }),
    toolsOff: frame(ToolsStep, { ...tools, webSearchEnabled: false, keyedBackends: [{ id: "brave", displayName: "Brave", envVar: "BRAVE_API_KEY", key: "", kept: false }], claudeCodeSelected: false, ...quiet }),
    toolsClaude: frame(ToolsStep, { ...tools, webSearchEnabled: true, keyedBackends: [{ id: "brave", displayName: "Brave", envVar: "BRAVE_API_KEY", key: "", kept: false }], claudeCodeSelected: true, ...quiet }),
    toolsBrave: frame(ToolsStep, { ...tools, webSearchEnabled: true, keyedBackends: [{ id: "brave", displayName: "Brave", envVar: "BRAVE_API_KEY", key: "BSA-1234567890", kept: false }], claudeCodeSelected: false, ...quiet }),
    toolsBraveKept: frame(ToolsStep, { ...tools, webSearchEnabled: true, keyedBackends: [{ id: "brave", displayName: "Brave", envVar: "BRAVE_API_KEY", key: "", kept: true }], claudeCodeSelected: false, ...quiet }),
    toolsNoBackend: frame(ToolsStep, { ...tools, webSearchEnabled: true, keyedBackends: [{ id: "brave", displayName: "Brave", envVar: "BRAVE_API_KEY", key: "", kept: false }], claudeCodeSelected: false, ...failed }),
    channelOff: frame(ChannelStep, { ...channel, telegramEnabled: false, telegramToken: "", tokenKept: false, ...quiet }),
    channelToken: frame(ChannelStep, { ...channel, telegramEnabled: true, telegramToken: "1234567890:abcdef", tokenKept: false, ...quiet }),
    channelKept: frame(ChannelStep, { ...channel, telegramEnabled: true, telegramToken: "", tokenKept: true, ...quiet }),
    channelUnset: frame(ChannelStep, { ...channel, telegramEnabled: true, telegramToken: "", tokenKept: false, ...failed }),
    skills: frame(SkillsStep, {
      listing: {
        kind: "ready",
        skills: [
          { name: "weather", enabled: true, missingBins: [], missingEnvs: [] },
          { name: "github", enabled: true, missingBins: ["gh"], missingEnvs: [] },
          { name: "web-access", enabled: false, missingBins: [], missingEnvs: [], shadowedBy: "user" },
        ],
      },
      switches: {},
      onToggle: noop,
      ...nav,
      text: text.skills,
      columns: 96,
    }),
    claimChecking: frame(TelegramClaimStep, { ...claim, view: { kind: "checking" } }),
    claimWaiting: frame(TelegramClaimStep, { ...claim, view: { kind: "waiting", username: "sponge_bot", code: "K7QF2MSX" } }),
    claimError: frame(TelegramClaimStep, { ...claim, view: { kind: "failed", message: "401 Unauthorized" } }),
    review: frame(ReviewStep, { ...review, state, configPath: "/home/u/.sponge/config/sponge.config.json" }),
    reviewWebSearch: frame(ReviewStep, { ...review, state: toggled, configPath: "/elsewhere/sponge.config.json" }),
    runMode: frame(RunModeStep, { ...runMode, environment: env(false, true), selected: "session" }),
    runModeInstalled: frame(RunModeStep, { ...runMode, environment: env(true, true), selected: "service" }),
    runModeUnavailable: frame(RunModeStep, { ...runMode, environment: env(false, false), selected: "session" }),
    restart: frame(RestartStep, { ...restart, environment: env(true, true), selected: "restart" }),
    resultOk: frame(SetupResult, { ...result, outcome: { mode: "session", gateway: { state: "verified", pid: 41 }, gatewayLogPath: "/home/u/.sponge/logs/gateway.log" } }),
    resultService: frame(SetupResult, { ...result, outcome: { mode: "service", gateway: { state: "kept", pid: 41 }, gatewayLogPath: "/l", daemonLogPath: "/d" } }),
    resultFailed: frame(SetupResult, { ...result, outcome: { mode: "session", gateway: { state: "failed" }, failure: { kind: "no-response", detail: "DETAIL" }, gatewayLogPath: "/l" } }),
  };
  for (const step of ["provider", "apikey", "model", "tools", "channel", "runmode", "restart", "review"]) {
    out[`header:${step}`] = frame(WizardStepHeader, { step, text: text.stepTitle, tagline: text.tagline });
  }
  return out;
}

describe("설치 위자드 화면", () => {
  let savedHome: string | undefined;
  beforeEach(() => {
    savedHome = process.env["HOME"];
    process.env["HOME"] = "/home/u";
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = savedHome;
  });

  it("G-0·T-38 한국어 화면 37장이 문구를 옮기기 전과 글자 단위로 같다", () => {
    const ko = frames("ko");
    expect(Object.keys(ko).sort()).toEqual(Object.keys(baseline).sort());
    expect(Object.keys(baseline)).toHaveLength(37);
    for (const [name, expected] of Object.entries(baseline)) expect(ko[name], name).toBe(expected);
  });

  it("영어 화면 37장에 한글이 없고, 한국어 화면보다 줄이 늘지 않는다", () => {
    const ko = frames("ko");
    const en = frames("en");
    for (const [name, out] of Object.entries(en)) {
      expect(out.trim(), name).not.toBe("");
      expect(HANGUL.test(out), name).toBe(false);
      // 100칸 터미널에서 긴 설명은 한국어도 줄이 넘어간다 — 영어가 그보다 더 넘어가지 않는지만 본다.
      expect(out.split("\n").length, name).toBeLessThanOrEqual(ko[name]!.split("\n").length);
    }
    // 값과 식별자는 그대로 보인다.
    expect(en["review"]).toContain("~/.sponge/config/sponge.config.json");
    expect(en["review"]).toContain("Provider:      anthropic");
    // T-337 V-1: the Korean review screen no longer carries the English labels.
    for (const label of ["Provider:", "Default model:", "Channels:", "Web Search:"]) expect(ko["review"]).not.toContain(label);
    expect(en["claimWaiting"]).toContain("t.me/sponge_bot");
    expect(en["resultOk"]).toContain("`sponge chat`");
    expect(en["resultOk"]).not.toContain("http://localhost:3000");
    expect(en["apiKeyTyped"]).toContain("AIza******");
    expect(en["header:model"]).toMatch(/\[3\/8\] \S/);
  });

  it("T-356 도구·채널 단계의 편집 안내와 토큰 라벨은 카탈로그 문구다 — 한국어 화면에 영어 라벨이 없고 영어 화면은 그대로다", () => {
    // K1·K2: catalog values per language.
    expect(setupText("en").editHint).toBe("[e]dit");
    expect(setupText("en").channel.tokenLabel).toBe("Token:");
    expect(setupText("ko").editHint).toBe("[e] 수정");
    expect(setupText("ko").channel.tokenLabel).toBe("토큰:");

    const ko = frames("ko");
    const en = frames("en");
    const edited = ["toolsClaude", "toolsBrave", "toolsBraveKept", "toolsNoBackend", "channelToken", "channelKept", "channelUnset"];
    const channels = ["channelToken", "channelKept", "channelUnset"];
    // S1: Korean screens carry the Korean labels only.
    for (const name of edited) {
      expect(ko[name], name).toContain("[e] 수정");
      expect(ko[name], name).not.toContain("[e]dit");
    }
    for (const name of channels) {
      expect(ko[name], name).toContain("토큰:");
      expect(ko[name], name).not.toContain("Token:");
    }
    // S2: English screens keep the old wording (there is no English baseline file).
    for (const name of edited) expect(en[name], name).toContain("[e]dit");
    for (const name of channels) expect(en[name], name).toContain("Token:");
  });

  it("라벨 열은 두 언어에서 값이 같은 칸에서 시작한다", () => {
    for (const locale of ["ko", "en"] as const) {
      const all = frames(locale);
      // 확인 화면: 라벨 열은 15칸, 결과 화면: 13칸 — 값이 줄마다 같은 자리에서 시작한다.
      const width = (s: string) => [...s].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x7f ? 2 : 1), 0);
      const starts = (out: string, values: string[]) =>
        values.map((value) => {
          const line = out.split("\n").find((l) => l.includes(value)) ?? "";
          return width(line.slice(0, line.indexOf(value)));
        });
      expect(new Set(starts(all["review"]!, ["anthropic", "claude-x", "CLI,", "~/.sponge/config"])).size, locale).toBe(1);
      // T-337 V-1·V-2: the four labels moved into the catalog line up with the rest, Web Search included.
      expect(
        new Set(starts(all["reviewWebSearch"]!, ["anthropic", "claude-x", "CLI,", setupText(locale).review.disabled, "/elsewhere"])).size,
        locale,
      ).toBe(1);
      expect(new Set(starts(all["resultOk"]!, [locale === "ko" ? "실행 중 (pid 41)" : "running (pid 41)", "sponge gateway stop", "~/.sponge/logs"])).size, locale).toBe(1);
    }
  });
});

// ── 위자드 전체: 언어를 고르면 다음 화면부터 그 언어다 (D3) ─────────────────────────────

/** ink 가 쓰는 만큼만 흉내 낸 터미널. 키는 `press` 로 넣고 마지막 프레임을 읽는다. */
function fakeTerminal() {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 100;
  stdout.rows = 40;
  stdout.isTTY = true;
  const last = lastScreen(stdout);
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: (on: boolean) => void;
    ref: () => void;
    unref: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
  return { stdout, stdin, frame: last, press: (keys: string) => stdin.write(keys) };
}

const DOWN = "\u001B[B";
const ENTER = "\r";

describe("보관 자리 화면 (T-2433)", () => {
  it.each(["ko", "en"] as const)("B10 macOS 가 아니면 파일이 골라져 있고 키체인은 고를 수 없다고 말한다 (%s)", (locale) => {
    const text = setupText(locale).secretPlace;
    const shown = frame(SecretPlaceStep, {
      selected: "file", keychainAvailable: false, names: ["provider.anthropic"], onSelect: noop, onNext: noop, onPrev: noop, text,
    });
    expect(shown).toContain(`(●) ${text.place.file}`);
    expect(shown).toContain(text.keychainUnavailable);
    expect(shown).toContain(text.fileWarning);
    expect(shown).not.toContain(text.description.keychain);
  });
});

describe("단계 머리줄", () => {
  it.each([[80, true], [60, false], [40, false]] as const)("폭 %i — 이름과 단계가 한 줄이고, 소개는 자리가 있을 때만 보인다", async (columns, shown) => {
    for (const locale of ["ko", "en"] as const) {
      const text = setupText(locale);
      const t = fakeTerminal();
      t.stdout.columns = columns;
      const app = render(React.createElement(WizardStepHeader, { step: "provider", text: text.stepTitle, tagline: text.tagline }), {
        stdout: t.stdout as never, stdin: t.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false,
      });
      const [head] = stripVTControlCharacters(t.frame()).split("\n");
      app.unmount();
      expect(head).toContain("🧽 sponge");
      expect(head).toContain(`[1/8] ${text.stepTitle.provider}`);
      expect(head?.includes(text.tagline), `${locale} ${columns}`).toBe(shown);
    }
  });
});

describe("위자드의 화면 언어 (D3)", () => {
  function start(defaultLanguage: Locale) {
    const terminal = fakeTerminal();
    const app = render(
      React.createElement(WizardApp, {
        onDone: noop,
        onAbort: noop,
        configPath: "/tmp/does-not-matter/sponge.config.json",
        environment: env(false, true),
        gateway: { probe: async () => env(false, true), apply: vi.fn(), ...IDLE_CLAIM_PAUSE },
        prefill: prefillFromRaw({}, telegramSetupDescriptor),
        saveSetup: saveNotExpected,
        channelSetup: telegramSetupDescriptor,
        // These cases never reach the owner-claim step; a call would mean the test left its path.
        createClaimBot: () => {
          throw new Error("claim step not expected");
        },
        randomBytes: (size: number) => new Uint8Array(size),
        defaultLanguage,
        // No network in tests: the model step falls back to the static list, as before.
        fetchLiveModels: async () => [],
      }),
      { stdout: terminal.stdout as never, stdin: terminal.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
    );
    return { ...terminal, app };
  }

  it("T-42 언어 단계에서 English 를 고르면 다음 화면부터 한글이 없다", async () => {
    const wizard = start("ko");
    try {
      // 언어 단계: 시작 선택은 한국어, 안내도 한국어다.
      await vi.waitFor(() => expect(wizard.frame()).toContain("한국어"));
      expect(HANGUL.test(wizard.frame().replace("한국어", ""))).toBe(true);

      // 커서를 English 로 옮기면 안내가 미리 영어로 바뀐다(#466 의 동작 — 그대로다).
      wizard.press(DOWN);
      await vi.waitFor(() => expect(wizard.frame()).toContain("(●) English"));
      wizard.press(ENTER);

      // 환영 화면 → 프로바이더 단계. 둘 다 영어다.
      const en = setupText("en");
      await vi.waitFor(() => expect(wizard.frame()).toContain(en.welcomeHint));
      expect(HANGUL.test(wizard.frame())).toBe(false);
      wizard.press(ENTER);
      await vi.waitFor(() => expect(wizard.frame()).toContain(en.provider.title));
      expect(wizard.frame()).toContain(en.footerHint);
      expect(wizard.frame()).toContain(en.stepTitle.provider);
      expect(HANGUL.test(wizard.frame())).toBe(false);

      // 아무것도 고르지 않고 넘어가려 하면 검증 문구도 영어다.
      wizard.press(ENTER);
      await vi.waitFor(() => expect(wizard.frame()).toContain("Select at least one AI provider."));
      expect(HANGUL.test(wizard.frame())).toBe(false);
    } finally {
      wizard.app.unmount();
    }
  });

  it("T-42 한국어를 고르면 다음 화면이 옮기기 전의 한국어다", async () => {
    const wizard = start("en");
    try {
      await vi.waitFor(() => expect(wizard.frame()).toContain("(●) English"));
      wizard.press(DOWN);
      await vi.waitFor(() => expect(wizard.frame()).toContain("(●) 한국어"));
      wizard.press(ENTER);
      await vi.waitFor(() => expect(wizard.frame()).toContain("Enter로 설정 시작  ·  Esc / Ctrl+C로 취소"));
      // T-2120: Space 를 듣지 않는 화면의 하단 안내는 Space 를 말하지 않는다.
      expect(wizard.frame()).not.toContain("Space");
      wizard.press(ENTER);
      await vi.waitFor(() => expect(wizard.frame()).toContain("AI 공급자 선택"));
      expect(wizard.frame()).toContain("↑↓ 이동  ·  Space 선택  ·  Enter 다음  ·  Esc 이전  ·  Ctrl+C 취소");
      expect(wizard.frame()).toContain("공급자 선택");
      wizard.press(ENTER);
      await vi.waitFor(() => expect(wizard.frame()).toContain("최소 하나의 AI 공급자를 선택하세요."));
    } finally {
      wizard.app.unmount();
    }
  });
});
