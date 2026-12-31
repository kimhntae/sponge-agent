// T-2430 B·E1·F — 저장소·설정·환경을 합친 값이 `loadEnv`·`needsSetup` 에 닿는 길.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KEY_UNREADABLE } from "../../../src/contracts/providers/key-unreadable.js";
import { providerKeyEnvNames } from "../../../src/contracts/providers/descriptor.js";
import type { StoredSecret } from "../../../src/contracts/secrets/secret-store.js";
import { loadEnv } from "../../../src/platform/config/env.js";
import { SecretSources } from "../../../src/platform/config/secret-sources.js";
import { needsSetup, saveWizardConfig } from "../../../src/platform/config/wizard-config-store.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const LOCKED: StoredSecret = { kind: "unreadable", reason: "locked" };
const LIST_BROKEN: StoredSecret = { kind: "unreadable", reason: "list", listUnreadable: true };
const found = (value: string): StoredSecret => ({ kind: "found", value });

/** 이름마다 정한 답을 주는 저장소. 정하지 않은 이름은 `rest`. */
function stored(answers: Record<string, StoredSecret>, rest: StoredSecret = { kind: "none" }) {
  return { read: vi.fn(async (name: string) => answers[name] ?? rest) };
}

let dir: string;
let configPath: string;
beforeEach(() => {
  dir = makeTempDir("secret-sources-");
  configPath = path.join(dir, "sponge.config.json");
  for (const name of [...providerKeyEnvNames(), "TELEGRAM_BOT_TOKEN", "CLAUDE_CODE_PROVIDER"]) vi.stubEnv(name, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupDir(dir);
});

describe("업체 키와 Telegram 토큰 (T-2430 B)", () => {
  const CONFIG = { providers: { anthropic: { apiKey: "C" } }, channels: { telegram: { enabled: true, botToken: "C" } } };

  it("B1~B3 저장소 → 설정 → 환경", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "E");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "E");
    const both = async (config: Record<string, unknown>, store: ReturnType<typeof stored>) => {
      const env = await loadEnv(config, store);
      return [env.providers.anthropic, env.telegramBotToken];
    };
    const inStore = stored({ "provider.anthropic": found("S"), "telegram.bot-token": found("S") });
    expect(await both(CONFIG, inStore)).toEqual(["S", "S"]);
    expect(await both(CONFIG, stored({}))).toEqual(["C", "C"]);
    expect(await both({}, stored({}))).toEqual(["E", "E"]);
  });

  it("B4·B5 못 읽으면 다음 자리, 아무 데도 없으면 '못 읽음'이 남는다", async () => {
    const locked = stored({ "provider.anthropic": LOCKED, "telegram.bot-token": LOCKED });
    expect((await loadEnv(CONFIG, locked)).providers.anthropic).toBe("C");
    const env = await loadEnv({}, locked);
    expect(env.providers.anthropic).toBe(KEY_UNREADABLE);
    expect(env.providers.openai).toBeUndefined();
    expect(env.telegramBotToken).toBeNull();
    expect(await new SecretSources({}, locked).telegramToken()).toEqual({ kind: "unreadable" });
    expect(await new SecretSources({}, stored({})).telegramToken()).toEqual({ kind: "off" });
  });

  it("환경 변수는 설정처럼 시작할 때의 값이고, 저장소만 물을 때마다 다시 읽는다", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "E");
    const store = stored({});
    const sources = new SecretSources({}, store);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(await sources.provider("anthropic")).toBe("E");
    store.read.mockResolvedValue(found("S"));
    expect(await sources.provider("anthropic")).toBe("S");
  });

  it("Q6 목록을 못 읽으면 설정에 적힌 업체만 못 읽음으로 켜진다", async () => {
    const env = await loadEnv({ providers: { anthropic: { enabled: true } } }, stored({}, LIST_BROKEN));
    expect(env.providers.anthropic).toBe(KEY_UNREADABLE);
    expect(env.providers.openai).toBeUndefined();
  });

  it("B7 enabled: false 면 저장소에 값이 있어도 꺼져 있다", async () => {
    const off = { providers: { anthropic: { enabled: false } }, channels: { telegram: { enabled: false } } };
    const env = await loadEnv(off, stored({}, found("S")));
    expect([env.providers.anthropic, env.telegramBotToken]).toEqual([undefined, null]);
  });
});

describe("설정이 끝났나 (T-2430 F)", () => {
  const write = (config: unknown) => fs.writeFileSync(configPath, JSON.stringify(config));
  const KEYLESS = { version: 1, defaultModel: "claude-sonnet-5-6", channels: { cli: { enabled: true } }, providers: { anthropic: { enabled: true } } };

  it.each([
    ["F1 있음", { "provider.anthropic": found("S") }, false],
    ["F2 못 읽음", { "provider.anthropic": LOCKED }, false],
    ["F3 비어 있음", { "provider.anthropic": { kind: "missing" } as StoredSecret }, true],
    ["F3 넣은 적 없음", {}, true],
  ])("%s → needsSetup %s", async (_label, answers, expected) => {
    write(KEYLESS);
    expect(await needsSetup(configPath, stored(answers))).toBe(expected);
  });

  it("F4 목록이 깨졌으면 설치 화면을 열지 않는다", async () => {
    write(KEYLESS);
    expect(await needsSetup(configPath, stored({}, LIST_BROKEN))).toBe(false);
  });

  it("F5 Telegram 토큰이 저장소에만 있음 / 못 읽음 / 없음", async () => {
    write({ ...KEYLESS, providers: { anthropic: { apiKey: "C" } }, channels: { cli: { enabled: true }, telegram: { enabled: true } } });
    const token = (answer: StoredSecret) => needsSetup(configPath, stored({ "telegram.bot-token": answer }));
    expect([await token(found("S")), await token(LOCKED), await token({ kind: "none" })]).toEqual([false, false, true]);
  });

  it("F6 설정만으로 끝났으면 저장소를 읽지 않는다", async () => {
    write({ ...KEYLESS, providers: { anthropic: { apiKey: "C" } } });
    const store = stored({});
    expect(await needsSetup(configPath, store)).toBe(false);
    expect(store.read).not.toHaveBeenCalled();
  });

  it("F7 위자드가 저장해도 secrets 구역과 version 이 남고 키 칸은 문자열이다", async () => {
    write({ version: 1, secrets: { store: "file" } });
    await saveWizardConfig(configPath, {
      version: 1,
      providers: { anthropic: { apiKey: "FAKE-SECRET-w" } },
      defaultModel: "claude-sonnet-5",
      channels: { cli: { enabled: true } },
    });
    const saved = JSON.parse(fs.readFileSync(configPath, "utf-8")) as { version: number; secrets: unknown; providers: { anthropic: { apiKey: unknown } } };
    expect([saved.version, saved.secrets, saved.providers.anthropic.apiKey]).toEqual([1, { store: "file" }, "FAKE-SECRET-w"]);
  });
});
