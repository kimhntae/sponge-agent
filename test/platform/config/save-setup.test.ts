/**
 * T-2433 S — setup 이 키를 옮기는 순서. 임시 폴더의 실제 파일과 `security` 대역으로, 어디서 끊겨도 키가 어딘가에서 읽히는지 본다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramSetupDescriptor } from "../../../src/adapters/channels/telegram/setup-descriptor.js";
import { configSecretValue } from "../../../src/contracts/config/config-secrets.js";
import { readSavedSetup } from "../../../src/contracts/config/saved-setup.js";
import { KNOWN_SECRETS } from "../../../src/contracts/secrets/secret-name.js";
import type { SecretPlace } from "../../../src/contracts/secrets/secret-store.js";
import { dataLayout, type DataLayout } from "../../../src/core/config/data-layout.js";
import { handledSecrets, secretChanges } from "../../../src/core/setup/setup-secrets.js";
import { buildWizardConfig } from "../../../src/core/setup/wizard-config-build.js";
import { createInitialState, reduce, type WizardState } from "../../../src/core/setup/wizard-machine.js";
import { prefillFromConfig } from "../../../src/core/setup/wizard-prefill.js";
import { openSetup, SetupSecretError, type SaveSetup } from "../../../src/platform/config/save-setup.js";
import { openStoredSecrets } from "../../../src/platform/secrets/open-stored-secrets.js";
import type { StoredSecrets } from "../../../src/platform/secrets/stored-secrets.js";
import { FakeSecurity, leaks } from "../../helpers/fake-security.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const VALUES = {
  "provider.anthropic": "FAKE-anthropic",
  "provider.openai": "FAKE-openai",
  "telegram.bot-token": "1:FAKE-telegram",
  "search.brave": "FAKE-brave",
};
const NAMES = Object.keys(VALUES);
const FULL = {
  version: 1,
  language: "ko",
  theme: "dark",
  providers: {
    anthropic: { apiKey: VALUES["provider.anthropic"] },
    openai: { apiKey: VALUES["provider.openai"], enabled: false },
    claudecode: { enabled: true },
  },
  defaultModel: "cc-haiku",
  channels: { cli: { enabled: true }, telegram: { enabled: false, botToken: VALUES["telegram.bot-token"], ownerId: 7 } },
  tools: { web: { search: { enabled: true, brave: { apiKey: VALUES["search.brave"] } } } },
};

let dir: string;
let layout: DataLayout;
let security: FakeSecurity;
let stored: StoredSecrets;
beforeEach(() => {
  dir = makeTempDir("save-setup-");
  layout = dataLayout(dir);
  fs.mkdirSync(path.dirname(layout.configFile), { recursive: true });
  security = new FakeSecurity();
  stored = openStoredSecrets({ layout, runSecurity: security.run });
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(dir);
});

const write = (config: unknown) => fs.writeFileSync(layout.configFile, JSON.stringify(config, null, 2));
const text = () => fs.readFileSync(layout.configFile, "utf-8");
const read = () => JSON.parse(text()) as Record<string, any>;
const save = (name: string, value: string, place: SecretPlace) => stored.save({ name, alias: "default" }, value, place);

type Opened = { state: WizardState; save: SaveSetup };
async function open(): Promise<Opened> {
  const start = await openSetup({ configPath: layout.configFile, stored, platform: "darwin" });
  const prefill = prefillFromConfig(readSavedSetup(start.config), telegramSetupDescriptor, start.secrets);
  return { state: createInitialState(telegramSetupDescriptor.displayName, undefined, prefill), save: start.save };
}
/** 화면이 저장할 때 넘기는 것 그대로. */
const finish = ({ state, save: run }: Opened, place: SecretPlace = "keychain") =>
  run({
    config: buildWizardConfig(state, telegramSetupDescriptor),
    skillSwitches: {},
    changes: secretChanges(state),
    place: handledSecrets(state).length > 0 ? place : undefined,
  });
/** 저장소 → 설정 순서로, 쓰이는 값. */
async function inUse(name: string): Promise<string | undefined> {
  const kept = await stored.read(name);
  const secret = KNOWN_SECRETS.find((known) => known.name === name)!;
  return kept.kind === "found" ? kept.value : configSecretValue(read(), secret);
}
const allInUse = async () => Object.fromEntries(await Promise.all(NAMES.map(async (name) => [name, await inUse(name)])));
const placeOf = (name: string) => {
  const list = stored.entries();
  return list.kind === "ok" ? list.entries.find((entry) => entry.name === name)?.place : undefined;
};
const filesWith = (value: string): string[] =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => leaks(fs.readFileSync(file, "utf-8"), value));

/** S1 의 결과 — 어느 길로 왔든 여기서 끝난다. */
async function expectMoved(place: SecretPlace): Promise<void> {
  for (const name of NAMES) {
    expect(await stored.read(name)).toEqual({ kind: "found", value: VALUES[name as keyof typeof VALUES] });
    expect(placeOf(name)).toBe(place);
  }
  expect(text()).not.toContain("FAKE-");
  expect(read()["secrets"]).toEqual({ store: place });
  expect(read()["providers"].openai).toEqual({ enabled: false });
  expect(read()["channels"].telegram).toMatchObject({ enabled: false });
  expect(read()["theme"]).toBe("dark");
}

describe("setup 이 키를 옮긴다 (T-2433)", () => {
  it.each(["keychain", "file"] as const)("S1·S15 넷 다 %s 로 가고, 값은 그 자리에만 있다. 설정은 한 번 쓴다", async (place) => {
    write(FULL);
    const opened = await open();
    const renames = vi.spyOn(fs.promises, "rename");
    const renamesSync = vi.spyOn(fs, "renameSync");
    expect(await finish(opened, place)).toEqual([]);
    const toConfig = [...renames.mock.calls, ...renamesSync.mock.calls].filter(([, to]) => String(to).endsWith("sponge.config.json"));
    expect(toConfig).toHaveLength(1);
    await expectMoved(place);
    for (const value of Object.values(VALUES)) expect(filesWith(value)).toEqual(place === "file" ? [layout.secretValuesFile] : []);
    if (place === "file") expect(fs.statSync(layout.secretValuesFile).mode & 0o777).toBe(0o600);
  });

  describe.each([1, 2, 4])("S2·S4 %i 번째 값의 보관이 실패하면 설정은 그대로이고, 다시 하면 끝난다", (nth) => {
    it.each(["쓰기 거부", "되읽은 값이 다름", "목록 쓰기 실패"] as const)("%s", async (how) => {
      write(FULL);
      const before = text();
      const opened = await open();
      let writes = 0;
      const real = security.run;
      const failing = openStoredSecrets({
        layout,
        runSecurity: async (args, stdin) => {
          if (args[0] !== "-i") return real(args, stdin);
          writes += 1;
          if (writes !== nth) return real(args, stdin);
          if (how === "쓰기 거부") return { kind: "exited", code: 36, stdout: "" };
          const answer = await real(args, stdin);
          if (how === "되읽은 값이 다름") for (const key of [...security.items.keys()].slice(-1)) security.items.set(key, "FAKE-other");
          else fs.chmodSync(layout.stateDir, 0o500);
          return answer;
        },
      });
      const start = await openSetup({ configPath: layout.configFile, stored: failing, platform: "darwin" });
      try {
        if (how === "목록 쓰기 실패" && nth === 1) fs.mkdirSync(layout.stateDir, { recursive: true });
        await expect(finish({ state: opened.state, save: start.save })).rejects.toBeInstanceOf(SetupSecretError);
      } finally {
        if (fs.existsSync(layout.stateDir)) fs.chmodSync(layout.stateDir, 0o700);
      }
      expect(text()).toBe(before);
      expect(await allInUse()).toEqual(VALUES);
      expect(await finish(await open())).toEqual([]);
      await expectMoved("keychain");
    });
  });

  it("S3·S4 값은 다 보관됐는데 설정을 못 쓰면 성공이라 하지 않고, 다시 하면 끝난다", async () => {
    write(FULL);
    const before = text();
    const opened = await open();
    const configDir = path.dirname(layout.configFile);
    fs.chmodSync(configDir, 0o500);
    try {
      await expect(finish(opened)).rejects.toThrow();
    } finally {
      fs.chmodSync(configDir, 0o700);
    }
    expect(text()).toBe(before);
    expect(await allInUse()).toEqual(VALUES);
    await finish(await open());
    await expectMoved("keychain");
  });

  it.each([["keychain", "file"], ["file", "keychain"]] as const)("S5 %s → %s 로 바꾸면 옛 자리에 값이 없다", async (from, to) => {
    write(FULL);
    await finish(await open(), from);
    expect(await finish(await open(), to)).toEqual([]);
    await expectMoved(to);
    if (to === "file") expect(security.items.size).toBe(0);
    else for (const value of Object.values(VALUES)) expect(filesWith(value)).toEqual([]);
  });

  it("S5 자리를 바꾸다 실패해도 모든 값이 한 자리에서 읽힌다", async () => {
    write(FULL);
    await finish(await open(), "file");
    const opened = await open();
    let writes = 0;
    const real = security.run;
    const failing = openStoredSecrets({
      layout,
      runSecurity: async (args, stdin) => (args[0] === "-i" && ++writes === 2 ? { kind: "exited", code: 36, stdout: "" } : real(args, stdin)),
    });
    const start = await openSetup({ configPath: layout.configFile, stored: failing, platform: "darwin" });
    await expect(finish({ state: opened.state, save: start.save })).rejects.toMatchObject({ problem: "store_failed", saved: [expect.any(String)] });
    expect(await allInUse()).toEqual(VALUES);
  });

  it("S6·S9 연 뒤에 밖에서 바꾼 키는 남기고 알리며, 비밀이 아닌 변경도 남는다", async () => {
    write(FULL);
    const opened = await open();
    write({ ...FULL, theme: "light", providers: { ...FULL.providers, anthropic: { apiKey: "FAKE-edited" } } });
    expect(await finish(opened)).toEqual([{ name: "provider.anthropic", kind: "changed_meanwhile" }]);
    expect(read()["providers"].anthropic).toEqual({ apiKey: "FAKE-edited" });
    expect(read()["theme"]).toBe("light");
    expect(text().match(/FAKE-/g)).toHaveLength(1);
  });

  it("S7 열 때부터 저장소에 져서 쓰이지 않던 설정의 값은 지운다", async () => {
    await save("provider.anthropic", "FAKE-kept", "keychain");
    write(FULL);
    expect(await finish(await open())).toEqual([]);
    expect(text()).not.toContain("FAKE-");
    expect(await inUse("provider.anthropic")).toBe("FAKE-kept");
  });

  it("S8 못 읽는 값은 쓰지도 지우지도 않고 알리며, 나머지는 옮긴다", async () => {
    await save("provider.anthropic", "FAKE-kept", "keychain");
    write(FULL);
    security.locked = true;
    const writesBefore = security.calls.filter((call) => call.args[0] === "-i").length;
    expect(await finish(await open(), "file")).toEqual([{ name: "provider.anthropic", kind: "unreadable" }]);
    expect(security.calls.filter((call) => call.args[0] === "-i")).toHaveLength(writesBefore);
    expect(read()["providers"].anthropic).toEqual({ apiKey: VALUES["provider.anthropic"] });
    expect(text().match(/FAKE-/g)).toHaveLength(1);
    expect(placeOf("provider.anthropic")).toBe("keychain");
    security.locked = false;
    expect(await inUse("provider.anthropic")).toBe("FAKE-kept");
  });

  it("S10 저장소가 받지 못하는 옛 값은 남기고 알리며, 새로 친 값이면 아무것도 바꾸지 않는다", async () => {
    const odd = "FAKE odd\u0001key";
    write({ ...FULL, providers: { ...FULL.providers, anthropic: { apiKey: odd } } });
    expect(await finish(await open())).toEqual([{ name: "provider.anthropic", kind: "not_storable" }]);
    expect(read()["providers"].anthropic).toEqual({ apiKey: odd });
    expect(text().match(/FAKE/g)).toHaveLength(1);

    const before = text();
    const items = new Map(security.items);
    const opened = await open();
    const typed = reduce(opened.state, { type: "set_api_key", provider: "anthropic", key: odd });
    await expect(finish({ ...opened, state: typed })).rejects.toMatchObject({ secretName: "provider.anthropic", problem: "not_storable", saved: [] });
    expect(text()).toBe(before);
    expect(security.items).toEqual(items);
  });

  it("S11 옛 버전도 읽는 모양이다 — version 1, 새 칸은 secrets 뿐, 키 칸은 없다", async () => {
    write(FULL);
    await finish(await open());
    const after = read();
    expect(after["version"]).toBe(1);
    expect(Object.keys(after).filter((key) => !(key in FULL))).toEqual(["secrets"]);
    expect(after["providers"].anthropic).toEqual({});
    expect(after["channels"].telegram).not.toHaveProperty("botToken");
    expect(after["tools"].web.search.brave).toEqual({});
  });

  describe("S16 같은 항목의 다른 칸이 틀려도 키를 잃지 않는다", () => {
    const { providers, channels, tools } = FULL;
    const search = tools.web.search;
    it.each([
      ["업체 models", "provider.openai", { ...FULL, providers: { ...providers, openai: { ...providers.openai, enabled: true, models: "gpt-5" } } }],
      ["업체 enabled", "provider.openai", { ...FULL, providers: { ...providers, openai: { ...providers.openai, enabled: "true" } } }],
      ["Telegram enabled", "telegram.bot-token", { ...FULL, channels: { ...channels, telegram: { ...channels.telegram, enabled: "true" } } }],
      ["검색 maxResults", "search.brave", { ...FULL, tools: { web: { search: { ...search, maxResults: "5" } } } }],
    ])("%s", async (_field, name, config) => {
      write(config);
      expect(await finish(await open())).toEqual([]);
      for (const known of NAMES) expect(await stored.read(known)).toEqual({ kind: "found", value: VALUES[known as keyof typeof VALUES] });
      expect(placeOf(name)).toBe("keychain");
      expect(text()).not.toContain("FAKE-");
    });

    it("옮길 키가 그 Telegram 토큰뿐이어도 옮긴다", async () => {
      write({ version: 1, language: "ko", providers: { claudecode: { enabled: true } }, defaultModel: "cc-haiku", channels: { telegram: { ...channels.telegram, enabled: "true" } } });
      expect(await finish(await open())).toEqual([]);
      expect(await stored.read("telegram.bot-token")).toEqual({ kind: "found", value: VALUES["telegram.bot-token"] });
      expect(text()).not.toContain("FAKE-");
    });

    it("연 뒤에 밖에서 넣은 키는 남기고 알린다", async () => {
      write(FULL);
      const opened = await open();
      write({ ...FULL, providers: { ...providers, anthropic: { apiKey: "FAKE-edited", models: "x" } } });
      expect(await finish(opened)).toEqual([{ name: "provider.anthropic", kind: "changed_meanwhile" }]);
      expect(read()["providers"].anthropic.apiKey).toBe("FAKE-edited");
    });
  });

  it.each([["깨진 설정", "{ broken"], ["더 새 설정", JSON.stringify({ ...FULL, version: 2 })]])("S13 %s이면 저장소도 부르지 않는다", async (_name, broken) => {
    write(FULL);
    const opened = await open();
    fs.writeFileSync(layout.configFile, broken);
    await expect(finish(opened)).rejects.toThrow();
    expect(text()).toBe(broken);
    expect(security.calls).toEqual([]);
    expect(fs.existsSync(layout.secretListFile)).toBe(false);
  });

  it("S14 검색 키를 비우면 저장소에서도 지우고, 못 지우면 이름을 댄다", async () => {
    write(FULL);
    await finish(await open());
    const emptied = async (): Promise<Opened> => {
      const opened = await open();
      return { ...opened, state: reduce(opened.state, { type: "set_search_api_key", backend: "brave", key: "" }) };
    };
    const configDir = path.dirname(layout.configFile);
    const first = await emptied();
    fs.chmodSync(configDir, 0o500);
    await expect(finish(first)).rejects.toThrow();
    fs.chmodSync(configDir, 0o700);
    expect(await inUse("search.brave")).toBe(VALUES["search.brave"]);

    const second = await emptied();
    const remove = vi.spyOn(stored, "remove").mockResolvedValue({ ok: false, reason: "locked" });
    expect(await finish(second)).toEqual([{ name: "search.brave", kind: "not_removed" }]);
    expect(await inUse("search.brave")).toBe(VALUES["search.brave"]);
    remove.mockRestore();

    expect(await finish(await emptied())).toEqual([]);
    expect(await stored.read("search.brave")).toEqual({ kind: "none" });
  });

  it("B11 보관한 업체를 빼면 enabled: false 로 적고 값은 둔다. 다시 고르면 그 표시가 없다 (D7)", async () => {
    write(FULL);
    await finish(await open());
    const toggled = async (): Promise<Opened> => {
      const opened = await open();
      return { ...opened, state: reduce(opened.state, { type: "toggle_provider", provider: "anthropic" }) };
    };
    await finish(await toggled());
    expect(read()["providers"].anthropic).toEqual({ enabled: false });
    expect(await inUse("provider.anthropic")).toBe(VALUES["provider.anthropic"]);
    await finish(await toggled());
    expect(read()["providers"].anthropic).not.toHaveProperty("enabled", false);
    expect(await inUse("provider.anthropic")).toBe(VALUES["provider.anthropic"]);
  });

  it("E1·E3 비밀 값이 없거나 옮기지 않고 나가면 키체인을 부르지 않고 secrets 칸도 생기지 않는다", async () => {
    write(FULL);
    await open();
    expect(security.calls).toEqual([]);
    const { anthropic: _a, openai: _o, ...providers } = FULL.providers;
    write({ version: 1, language: "ko", providers, defaultModel: "cc-haiku", channels: { cli: { enabled: true } } });
    expect(await finish(await open())).toEqual([]);
    expect(read()).not.toHaveProperty("secrets");
    expect(security.calls).toEqual([]);
    expect(fs.existsSync(layout.secretListFile)).toBe(false);
  });
});
