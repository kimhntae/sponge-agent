// T-2433 B — 보관한 값에서 시작하는 위자드. "못 읽음"은 어디서도 "없음"이 되지 않는다.
import { describe, expect, it } from "vitest";
import { telegramSetupDescriptor } from "../../../src/adapters/channels/telegram/setup-descriptor.js";
import { readSavedSetup } from "../../../src/contracts/config/saved-setup.js";
import { parseSecretStoreSetting } from "../../../src/contracts/config/secrets-config.js";
import type { StoredSecret } from "../../../src/contracts/secrets/secret-store.js";
import { handledSecrets, keptUnreadable, secretChanges, startingConfig } from "../../../src/core/setup/setup-secrets.js";
import type { SetupEnvironment } from "../../../src/core/setup/run-mode.js";
import { buildWizardConfig } from "../../../src/core/setup/wizard-config-build.js";
import { createInitialState, isKeyKept, reduce, type WizardState } from "../../../src/core/setup/wizard-machine.js";
import { prefillFromConfig } from "../../../src/core/setup/wizard-prefill.js";

const found = (value: string): StoredSecret => ({ kind: "found", value });
const LOCKED: StoredSecret = { kind: "unreadable", reason: "locked" };
const MISSING: StoredSecret = { kind: "missing" };
const KEY = "provider.anthropic";
const TOKEN = "telegram.bot-token";
const SEARCH = "search.brave";

function open(
  config: Record<string, unknown>,
  reads: Record<string, StoredSecret> = {},
  { platform = "darwin", environment }: { platform?: NodeJS.Platform; environment?: SetupEnvironment } = {},
): WizardState {
  const start = startingConfig({
    config,
    reads: new Map(Object.entries(reads)),
    place: parseSecretStoreSetting(config, platform).place,
    keychainAvailable: platform === "darwin",
  });
  const prefill = prefillFromConfig(readSavedSetup(start.config), telegramSetupDescriptor, start.secrets);
  return createInitialState(telegramSetupDescriptor.displayName, environment, prefill);
}
const at = (state: WizardState, step: WizardState["step"]): WizardState => ({ ...state, step });
const next = (state: WizardState) => reduce(state, { type: "next" });
const prev = (state: WizardState) => reduce(state, { type: "prev" });
const names = (state: WizardState) => handledSecrets(state).map((secret) => secret.name);
const plain = (apiKey = "C") => ({ providers: { anthropic: { apiKey } } });

describe("위자드의 시작값 (T-2433)", () => {
  it("B1 저장소의 값이 설정의 다른 값을 이기고 유지 표시가 붙는다", () => {
    const state = open(plain(), { [KEY]: found("S") });
    expect(state.apiKeys.anthropic).toBe("S");
    expect(isKeyKept(state, "anthropic")).toBe(true);
  });

  it("B2 저장소에 없으면 설정의 값이고, 거기도 없으면 빈칸이라 지나가지 못한다", () => {
    for (const read of [{ kind: "none" } as const, MISSING]) expect(open(plain(), { [KEY]: read }).apiKeys.anthropic).toBe("C");
    const gone = at(open({}, { [KEY]: MISSING }), "apikey");
    expect(gone.selectedProviders.has("anthropic")).toBe(true);
    expect(isKeyKept(gone, "anthropic")).toBe(false);
    expect(next(gone).step).toBe("apikey");
  });

  it("B3 못 읽는 값은 켜진 채 유지로 남고, 빈칸으로 지나가며, 저장할 새 값이 되지 않는다", () => {
    const state = open({ channels: { telegram: { enabled: true, ownerId: 7 } } }, { [KEY]: LOCKED, [TOKEN]: LOCKED, [SEARCH]: LOCKED });
    expect(keptUnreadable(state).sort()).toEqual([KEY, SEARCH, TOKEN]);
    expect(state.apiKeys.anthropic ?? "").toBe("");
    expect(state.channel).toMatchObject({ enabled: true, token: "", ownerId: 7 });
    expect(next(at(state, "apikey")).step).toBe("model");
    expect(next(at(state, "channel")).step).toBe("runmode");
    const { entered, cleared } = secretChanges(state);
    expect([...entered, ...cleared]).toEqual([]);
  });

  it("B4 못 읽던 칸에 새 값을 치면 그 값이 저장 대상이고 표시가 빠진다", () => {
    const state = reduce(open({}, { [KEY]: LOCKED }), { type: "set_api_key", provider: "anthropic", key: "NEW" });
    expect(keptUnreadable(state)).toEqual([]);
    expect([...secretChanges(state).entered]).toEqual([[KEY, "NEW"]]);
  });

  it("B5 환경 변수에만 있는 키는 상태에도 저장 대상에도 없다", () => {
    const before = process.env["ANTHROPIC_API_KEY"];
    process.env["ANTHROPIC_API_KEY"] = "FAKE-ENV";
    try {
      const state = open({ providers: { claudecode: { enabled: true } } });
      expect(JSON.stringify([state.apiKeys, state.channel, state.tools])).not.toContain("FAKE-ENV");
      expect(names(state)).toEqual([]);
    } finally {
      if (before === undefined) delete process.env["ANTHROPIC_API_KEY"];
      else process.env["ANTHROPIC_API_KEY"] = before;
    }
  });

  it("B6 enabled 없이 키만 있는 검색 설정도 채워지고 저장 대상이다. 켜짐은 기본값이다", () => {
    const state = open({ tools: { web: { search: { brave: { apiKey: "B" } } } } });
    expect(state.tools.webSearch).toEqual({ enabled: true, apiKeys: { brave: "B" } });
    expect(names(state)).toEqual([SEARCH]);
    expect(secretChanges(state).cleared.has(SEARCH)).toBe(false);
  });
});

describe("보관 자리 단계 (T-2433 D1)", () => {
  const asking: SetupEnvironment = { installed: true, gatewayRunning: true, service: { available: true } };
  const quiet: SetupEnvironment = { installed: false, gatewayRunning: false, service: { available: true } };

  it("B7 다룰 비밀 값이 없으면 앞으로도 뒤로도 지나지 않는다", () => {
    const state = open({ providers: { claudecode: { enabled: true } }, defaultModel: "cc-haiku" }, {}, { environment: quiet });
    expect(next(at(state, "runmode")).step).toBe("review");
    expect(prev(at(state, "review")).step).toBe("runmode");
  });

  it.each([
    ["업체 키만", plain(), {}, KEY],
    ["Telegram 만", { channels: { telegram: { enabled: true, botToken: "1:T", ownerId: 7 } } }, {}, TOKEN],
    ["검색 키만", { tools: { web: { search: { enabled: false, brave: { apiKey: "B" } } } } }, {}, SEARCH],
    ["꺼 둔 업체의 키만", { providers: { anthropic: { apiKey: "C", enabled: false } } }, {}, KEY],
    ["보관만 한 키", {}, { [KEY]: found("S") }, KEY],
  ] as const)("B8 %s 있어도 단계가 나온다", (_name, config, reads, name) => {
    const state = open(config, reads, { environment: quiet });
    expect(names(state)).toEqual([name]);
    expect(next(at(state, "runmode")).step).toBe("secretplace");
  });

  it("B9 재시작 단계가 있으면 그 뒤, 없으면 실행 방식 뒤이고 뒤로는 그 역순이다", () => {
    const withRestart = open(plain(), {}, { environment: asking });
    expect(next(at(withRestart, "runmode")).step).toBe("restart");
    expect(next(at(withRestart, "restart")).step).toBe("secretplace");
    expect(prev(at(withRestart, "secretplace")).step).toBe("restart");
    const without = open(plain(), {}, { environment: quiet });
    expect(next(at(without, "secretplace")).step).toBe("review");
    expect(prev(at(without, "review")).step).toBe("secretplace");
    expect(prev(at(without, "secretplace")).step).toBe("runmode");
  });

  it("B10 기본 자리는 설정을 따르고 없으면 키체인이다. macOS 가 아니면 파일뿐이다", () => {
    const place = (store: string | undefined, platform: NodeJS.Platform) =>
      open(store === undefined ? plain() : { ...plain(), secrets: { store } }, {}, { platform });
    expect([undefined, "keychain", "file"].map((store) => place(store, "darwin").secretPlace)).toEqual(["keychain", "keychain", "file"]);
    const linux = place(undefined, "linux");
    expect(linux.secretPlace).toBe("file");
    expect(reduce(linux, { type: "set_secret_place", place: "keychain" }).secretPlace).toBe("file");
  });
});

describe("보관한 업체를 빼고 다시 고르기 (T-2433 D7)", () => {
  const toggle = (state: WizardState) => reduce(state, { type: "toggle_provider", provider: "anthropic" });

  it("B11 빼도 저장소에서 지우라고 하지 않는다", () => {
    const state = toggle(open({}, { [KEY]: found("S") }));
    expect(buildWizardConfig(state, telegramSetupDescriptor).providers.anthropic).toBeUndefined();
    expect(secretChanges(state).cleared.has(KEY)).toBe(false);
    expect(names(state)).toEqual([KEY]);
  });

  it("B12 꺼 둔 뒤 다시 연 위자드에서 고르면 보관한 값이 돌아온다", () => {
    const off = open({ providers: { anthropic: { enabled: false } } }, { [KEY]: found("S") });
    expect(off.selectedProviders.has("anthropic")).toBe(false);
    const on = toggle(off);
    expect(on.apiKeys.anthropic).toBe("S");
    expect(isKeyKept(on, "anthropic")).toBe(true);
    expect(buildWizardConfig(on, telegramSetupDescriptor).providers.anthropic).not.toHaveProperty("enabled", false);
  });
});
