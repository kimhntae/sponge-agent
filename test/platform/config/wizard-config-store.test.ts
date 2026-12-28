import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { loadWizardConfig, mergeWizardConfig, saveWizardConfig, hasEnvProvider, needsSetup, claudeCodeEnabledByEnv, readConfigEntryIssues } from "../../../src/platform/config/wizard-config-store.js";
import { providerKeyEnvNames } from "../../../src/contracts/providers/descriptor.js";
import { KEYED_SEARCH_BACKENDS } from "../../../src/contracts/tools/web-config.js";
import * as wizardStore from "../../../src/platform/config/wizard-config-store.js";
import type { WizardConfig } from "../../../src/contracts/config/wizard-config.js";
import { loadEnv } from "../../../src/platform/config/env.js";
import { buildWizardConfig } from "../../../src/core/setup/wizard-config-build.js";
import { createInitialState, reduce } from "../../../src/core/setup/wizard-machine.js";
import { telegramSetupDescriptor } from "../../../src/adapters/channels/telegram/setup-descriptor.js";

const tmpPath = () => join(tmpdir(), `wizard-test-${Math.random().toString(36).slice(2)}.json`);

describe("wizard-config-store", () => {
  describe("loadWizardConfig", () => {
    it("returns empty object for missing file", async () => {
      const result = await loadWizardConfig(tmpPath());
      expect(result).toEqual({});
    });

    it("returns empty object for invalid JSON", async () => {
      const p = tmpPath();
      const { writeFile } = await import("node:fs/promises");
      await writeFile(p, "not json");
      expect(await loadWizardConfig(p)).toEqual({});
      await rm(p);
    });
  });

  describe("saveWizardConfig", () => {
    let p: string;
    beforeEach(() => { p = tmpPath(); });

    it("saves and can load back", async () => {
      const config: WizardConfig = {
        version: 1,
        providers: { anthropic: { apiKey: "sk-test" } },
        defaultModel: "claude-sonnet-5",
        channels: { cli: { enabled: true } },
      };
      await saveWizardConfig(p, config);
      const loaded = await loadWizardConfig(p);
      expect(loaded["version"]).toBe(1);
      expect((loaded["providers"] as Record<string, unknown>)["anthropic"]).toMatchObject({ apiKey: "sk-test" });
      await rm(p);
    });

    it("W-11 고른 언어가 저장되고 다시 읽힌다 — 모르는 최상위 키는 남는다", async () => {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(p, JSON.stringify({ language: "ko", someOtherKey: "keep" }));
      const config: WizardConfig = {
        version: 1,
        language: "en",
        providers: { anthropic: { apiKey: "sk-test" } },
        defaultModel: "claude-sonnet-5",
        channels: { cli: { enabled: true } },
      };
      await saveWizardConfig(p, config);
      const loaded = await loadWizardConfig(p);
      expect(loaded["language"]).toBe("en");
      expect(loaded["someOtherKey"]).toBe("keep");
      await rm(p);
    });

    it("merges with existing flat keys (backwards compat)", async () => {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(p, JSON.stringify({ defaultModel: "old-model", someOtherKey: "keep" }));

      const config: WizardConfig = {
        version: 1,
        providers: { openai: { apiKey: "sk-openai" } },
        defaultModel: "gpt-4o",
        channels: { cli: { enabled: true } },
      };
      await saveWizardConfig(p, config);
      const loaded = await loadWizardConfig(p);
      expect(loaded["someOtherKey"]).toBe("keep");
      expect(loaded["defaultModel"]).toBe("gpt-4o");
      await rm(p);
    });

    it("creates parent directories", async () => {
      const nested = join(tmpdir(), `wizard-nested-${Math.random().toString(36).slice(2)}`, "sub", "config.json");
      const config: WizardConfig = {
        version: 1,
        providers: { google: { apiKey: "AIza-test" } },
        defaultModel: "gemini-2.5-flash",
        channels: { cli: { enabled: true } },
      };
      await saveWizardConfig(nested, config);
      await expect(stat(nested)).resolves.toBeDefined();
      await rm(join(tmpdir(), nested.split(tmpdir())[1]!.split("/")[1]!), { recursive: true });
    });

    it("saves with mode 0o600", async () => {
      const config: WizardConfig = {
        version: 1,
        providers: { anthropic: { apiKey: "sk-x" } },
        defaultModel: "claude-sonnet-5",
        channels: { cli: { enabled: true } },
      };
      await saveWizardConfig(p, config);
      const s = await stat(p);
      expect(s.mode & 0o777).toBe(0o600);
      await rm(p);
    });
  });

  describe("needsSetup", () => {
    it("returns false if env keys present", async () => {
      vi.stubEnv("ANTHROPIC_API_KEY", "sk-test");
      expect(await needsSetup(tmpPath())).toBe(false);
    });

    it("returns true if no env keys and no config", async () => {
      for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "CLAUDE_CODE_PROVIDER"]) vi.stubEnv(k, undefined);
      expect(await needsSetup(tmpPath())).toBe(true);
    });
  });

  describe("T-282 설정이 끈 공급자의 키 환경변수 — Gateway 와 같은 기준", () => {
    beforeEach(() => {
      for (const k of [...providerKeyEnvNames(), "CLAUDE_CODE_PROVIDER"]) vi.stubEnv(k, undefined);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("T-1523 N1 형이 틀린 엔트리의 공급자 키 환경변수는 세지 않는다 — 위자드가 필요하다", async () => {
      vi.stubEnv("OPENAI_API_KEY", "sk-env");
      const cfg = { providers: { openai: { apiKey: 12345 } } };
      const p = tmpPath();
      await writeFile(p, JSON.stringify(cfg));
      expect(hasEnvProvider(cfg)).toBe(false);
      expect(await needsSetup(p)).toBe(true);
    });

    it("T-1523 N2 설정에 엔트리가 없는 공급자의 키 환경변수는 그대로 센다", () => {
      vi.stubEnv("OPENAI_API_KEY", "sk-env");
      expect(hasEnvProvider({ providers: { anthropic: { apiKey: 1 } } })).toBe(true);
    });

    it("T-282 enabled:false 로 끈 공급자의 키만 있으면 위자드가 필요하다", async () => {
      vi.stubEnv("ANTHROPIC_API_KEY", "k");
      const p = tmpPath();
      await writeFile(p, JSON.stringify({ providers: { anthropic: { enabled: false } } }));
      expect(hasEnvProvider({ providers: { anthropic: { enabled: false } } })).toBe(false);
      expect(await needsSetup(p)).toBe(true);
    });

    it("T-282 끈 공급자와 다른 공급자의 키가 있으면 위자드가 필요 없다", async () => {
      vi.stubEnv("ANTHROPIC_API_KEY", "k");
      vi.stubEnv("OPENAI_API_KEY", "k");
      const p = tmpPath();
      await writeFile(p, JSON.stringify({ providers: { anthropic: { enabled: false } } }));
      expect(await needsSetup(p)).toBe(false);
    });

    it("T-282 CLAUDE_CODE_PROVIDER=1 은 끈 키 공급자와 무관하게 위자드를 건너뛴다", async () => {
      vi.stubEnv("ANTHROPIC_API_KEY", "k");
      vi.stubEnv("CLAUDE_CODE_PROVIDER", "1");
      expect(hasEnvProvider({ providers: { anthropic: { enabled: false } } })).toBe(true);
    });
  });

  describe("T-1630 Gateway 가 받아들이는 설정은 위자드를 다시 띄우지 않는다", () => {
    beforeEach(() => {
      for (const k of [...providerKeyEnvNames(), "CLAUDE_CODE_PROVIDER"]) vi.stubEnv(k, undefined);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });
    const marks = {
      version: 1,
      providers: { anthropic: { apiKey: "sk-ant-test" } },
      defaultModel: "claude-sonnet-5",
    };

    it("P1 language ja·enabled 없는 검색 설정·botToken 만 있는 Telegram 은 위자드가 필요 없다", async () => {
      const p = tmpPath();
      await writeFile(
        p,
        JSON.stringify({
          ...marks,
          language: "ja",
          channels: { cli: { enabled: true }, telegram: { botToken: "t" } },
          tools: { web: { search: { brave: { apiKey: "BSA-x" } } } },
        }),
      );
      expect(await needsSetup(p)).toBe(false);
    });

    it("P2 켠 Telegram 에 토큰이 없으면 위자드가 필요하다", async () => {
      const p = tmpPath();
      await writeFile(p, JSON.stringify({ ...marks, channels: { cli: { enabled: true }, telegram: { enabled: true } } }));
      expect(await needsSetup(p)).toBe(true);
    });
  });

  describe("T-280 CLAUDE_CODE_PROVIDER 만 있을 때 — Gateway 와 같은 기준", () => {
    const PROVIDER_ENV = [...providerKeyEnvNames(), "CLAUDE_CODE_PROVIDER"];
    beforeEach(() => {
      for (const k of PROVIDER_ENV) vi.stubEnv(k, undefined);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("T-280 CLAUDE_CODE_PROVIDER=1 이고 설정 파일이 없으면 위자드가 필요 없다", async () => {
      vi.stubEnv("CLAUDE_CODE_PROVIDER", "1");
      expect(claudeCodeEnabledByEnv()).toBe(true);
      expect(hasEnvProvider()).toBe(true);
      expect(await needsSetup(tmpPath())).toBe(false);
    });

    it.each(["0", "", "true", "yes"])("T-280 CLAUDE_CODE_PROVIDER=%j 는 공급자를 켜지 않아 위자드가 필요하다", async (value) => {
      vi.stubEnv("CLAUDE_CODE_PROVIDER", value);
      expect(claudeCodeEnabledByEnv()).toBe(false);
      expect(hasEnvProvider()).toBe(false);
      expect(await needsSetup(tmpPath())).toBe(true);
    });

    it("T-280 Gateway 도 같은 스위치로 claudecode 를 켠다", async () => {
      vi.stubEnv("CLAUDE_CODE_PROVIDER", "1");
      vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({});
      try {
        expect((await loadEnv()).providers["claudecode"]).toBe(true);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});

describe("mergeWizardConfig — 위자드가 모르는 하위 키를 잃지 않는다", () => {
  const written = (over: Partial<WizardConfig> = {}): WizardConfig => ({
    version: 1,
    providers: { anthropic: { apiKey: "sk-new" } },
    defaultModel: "m",
    channels: { cli: { enabled: true } },
    tools: { web: { search: { enabled: true } } },
    ...over,
  });
  const telegram = (extra: Record<string, unknown> = {}) => ({ enabled: true as const, botToken: "t", ...extra });

  it("기존 telegram의 inlineButtons·allowedChatIds·ownerId가 유지되고 위자드 값이 덮는다", () => {
    const existing = {
      channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: "old", ownerId: 1, inlineButtons: "all", allowedChatIds: [-100123] } },
    };
    const merged = mergeWizardConfig(existing, written({ channels: { cli: { enabled: true }, telegram: telegram({ ownerId: 2 }) } }));
    expect(merged["channels"]).toEqual({
      cli: { enabled: true },
      telegram: { enabled: true, botToken: "t", ownerId: 2, inlineButtons: "all", allowedChatIds: [-100123] },
    });
  });

  const off = () => written({ channels: { cli: { enabled: true }, telegram: { enabled: false } } });
  const telegramOf = (merged: Record<string, unknown>) => (merged["channels"] as Record<string, unknown>)["telegram"];

  it("M1 위자드에서 Telegram을 끄면 enabled:false 로 남고 이전 하위 키는 유지된다 (T-106)", () => {
    const existing = {
      channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: "t", ownerId: 7, allowedChatIds: [-1] } },
    };
    expect(telegramOf(mergeWizardConfig(existing, off()))).toEqual({
      enabled: false,
      botToken: "t",
      ownerId: 7,
      allowedChatIds: [-1],
    });
  });

  it("G4 깊게 동결한 기존 설정도 던지지 않고 결과가 같다 — 기존 설정을 바꾸지 않는다 (T-586)", () => {
    const existing = () => ({
      channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: "old", ownerId: 1, allowedChatIds: [-1] } },
      providers: { openai: { enabled: false } },
      tools: { web: { fetch: { enabled: true } } },
    });
    const frozen = deepFreeze(existing());
    const before = JSON.stringify(frozen);
    const wizard = written({ channels: { cli: { enabled: true }, telegram: telegram({ ownerId: 2 }) } });
    expect(mergeWizardConfig(frozen, wizard)).toEqual(mergeWizardConfig(existing(), wizard));
    expect(JSON.stringify(frozen)).toBe(before);
  });

  it("M2 이전 telegram 항목이 없으면 {enabled:false} 만 남는다 (T-106)", () => {
    expect(telegramOf(mergeWizardConfig({ channels: { cli: { enabled: true } } }, off()))).toEqual({ enabled: false });
  });

  it("M3 꺼진 항목을 다시 켜면 위자드 값이 덮고 하위 키는 유지된다 (T-106)", () => {
    const existing = {
      channels: { cli: { enabled: true }, telegram: { enabled: false, botToken: "t", allowedChatIds: [-1] } },
    };
    const merged = mergeWizardConfig(
      existing,
      written({ channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: "n" } } }),
    );
    expect(telegramOf(merged)).toEqual({ enabled: true, botToken: "n", allowedChatIds: [-1] });
  });

  it("channels의 위자드가 모르는 키는 유지된다", () => {
    const existing = { channels: { cli: { enabled: true }, slack: { token: "x" } } };
    expect((mergeWizardConfig(existing, written())["channels"] as Record<string, unknown>)["slack"]).toEqual({ token: "x" });
  });

  it("고르지 않은 프로바이더의 enabled:false는 유지되고, 해제한(enabled 없는) 프로바이더는 제거된다", () => {
    const existing = {
      providers: { anthropic: { apiKey: "old" }, openai: { apiKey: "k", enabled: false }, google: { apiKey: "g" } },
    };
    const providers = mergeWizardConfig(existing, written())["providers"];
    expect(providers).toEqual({ openai: { apiKey: "k", enabled: false }, anthropic: { apiKey: "sk-new" } });
  });

  it("enabled:false 프로바이더를 위자드에서 고르면 켜진다", () => {
    const existing = { providers: { openai: { apiKey: "old", enabled: false } } };
    const merged = mergeWizardConfig(existing, written({ providers: { openai: { apiKey: "sk-oai" } } }));
    expect(merged["providers"]).toEqual({ openai: { apiKey: "sk-oai" } });
  });

  it("검색 키를 비우면 지워지고, tools·tools.web의 다른 키는 유지된다", () => {
    const existing = { tools: { web: { search: { enabled: true, apiKey: "brave" }, fetch: { maxBytes: 1 } }, other: { x: 1 } } };
    const merged = mergeWizardConfig(existing, written({ tools: { web: { search: { enabled: true } } } }));
    expect(merged["tools"]).toEqual({ web: { search: { enabled: true }, fetch: { maxBytes: 1 } }, other: { x: 1 } });
  });

  describe("T-1629 setup 재실행은 위자드가 다루는 검색 칸만 쓰고 지운다", () => {
    const searchOf = (merged: Record<string, unknown>) =>
      ((merged["tools"] as Record<string, unknown>)["web"] as Record<string, unknown>)["search"];
    const withSearch = (search: Record<string, unknown>) => ({ tools: { web: { search } } });
    const wizardSearch = (search: NonNullable<NonNullable<NonNullable<WizardConfig["tools"]>["web"]>["search"]>) =>
      written({ tools: { web: { search } } });
    const docFields = { provider: "brave", maxResults: 7, timeoutSeconds: 20, cacheTtlMinutes: 5, claudeNative: true };

    it("T-1629 S1 문서의 provider·maxResults·timeoutSeconds 등이 남고 enabled·키는 위자드 값이다", () => {
      const merged = mergeWizardConfig(withSearch({ enabled: false, ...docFields }), wizardSearch({ enabled: true, brave: { apiKey: "K" } }));
      expect(searchOf(merged)).toEqual({ enabled: true, ...docFields, brave: { apiKey: "K" } });
    });

    it("T-1629 S2 이 빌드가 모르는 칸이 남는다", () => {
      const merged = mergeWizardConfig(withSearch({ enabled: true, futureField: { x: 1 } }), wizardSearch({ enabled: true }));
      expect(searchOf(merged)).toEqual({ enabled: true, futureField: { x: 1 } });
    });

    it("T-1629 S3 위자드가 제시하지 않은 backend 섹션은 키까지 그대로 남는다", () => {
      const merged = mergeWizardConfig(withSearch({ enabled: true, zeta: { apiKey: "Z", region: "eu" } }), wizardSearch({ enabled: true }));
      expect(searchOf(merged)).toEqual({ enabled: true, zeta: { apiKey: "Z", region: "eu" } });
    });

    it("T-1629 S4 backend 섹션의 다른 칸은 남고 키만 위자드 값으로 바뀐다", () => {
      const merged = mergeWizardConfig(
        withSearch({ enabled: true, brave: { apiKey: "OLD", endpoint: "https://x" } }),
        wizardSearch({ enabled: true, brave: { apiKey: "NEW" } }),
      );
      expect(searchOf(merged)).toEqual({ enabled: true, brave: { apiKey: "NEW", endpoint: "https://x" } });
    });

    it("T-1629 S5 키를 비우면 키만 지워지고 섹션의 다른 칸은 남는다", () => {
      const merged = mergeWizardConfig(withSearch({ enabled: true, brave: { apiKey: "OLD", endpoint: "https://x" } }), wizardSearch({ enabled: true }));
      expect(searchOf(merged)).toEqual({ enabled: true, brave: { endpoint: "https://x" } });
    });

    it("T-1629 S6 키만 있던 섹션은 섹션째, 옛 평면 apiKey 도 지워진다", () => {
      const merged = mergeWizardConfig(withSearch({ enabled: true, apiKey: "FLAT", brave: { apiKey: "OLD" } }), wizardSearch({ enabled: true }));
      expect(searchOf(merged)).toEqual({ enabled: true });
      expect(searchOf(merged)).not.toHaveProperty("brave");
    });

    it("T-1629 S7 enabled 는 위자드 값이고 다른 칸은 남는다", () => {
      const merged = mergeWizardConfig(withSearch({ enabled: true, maxResults: 3 }), wizardSearch({ enabled: false }));
      expect(searchOf(merged)).toEqual({ enabled: false, maxResults: 3 });
    });

    it.each(KEYED_SEARCH_BACKENDS.map((b) => b.id))("T-1629 S8 keyed backend %s 에 같은 규칙이 든다", (id) => {
      const existing = withSearch({ enabled: true, [id]: { apiKey: "OLD", extra: 1 } });
      expect(searchOf(mergeWizardConfig(existing, wizardSearch({ enabled: true })))).toEqual({ enabled: true, [id]: { extra: 1 } });
      expect(searchOf(mergeWizardConfig(existing, wizardSearch({ enabled: true, [id]: { apiKey: "NEW" } })))).toEqual({
        enabled: true,
        [id]: { apiKey: "NEW", extra: 1 },
      });
    });

    it("T-1629 S9 위자드가 검색 값을 쓰지 않으면 기존 검색 절은 그대로다", () => {
      const search = { enabled: true, apiKey: "FLAT", brave: { apiKey: "K" }, maxResults: 2 };
      expect(searchOf(mergeWizardConfig(withSearch(search), written({ tools: { web: {} } })))).toEqual(search);
    });

    it("T-1629 S10 깊게 동결한 입력도 던지지 않고 바꾸지 않는다", () => {
      const existing = () => withSearch({ enabled: false, ...docFields, brave: { apiKey: "OLD", endpoint: "e" } });
      const wizard = () => wizardSearch({ enabled: true, brave: { apiKey: "K" } });
      const frozenExisting = deepFreeze(existing());
      const frozenWizard = deepFreeze(wizard());
      expect(mergeWizardConfig(frozenExisting, frozenWizard)).toEqual(mergeWizardConfig(existing(), wizard()));
      expect(frozenExisting).toEqual(existing());
      expect(frozenWizard).toEqual(wizard());
    });

    it("T-1629 S11 기존 검색 절이 없으면 위자드 값 그대로다", () => {
      expect(searchOf(mergeWizardConfig({}, wizardSearch({ enabled: true, brave: { apiKey: "K" } })))).toEqual({
        enabled: true,
        brave: { apiKey: "K" },
      });
    });
  });

  it("최상위의 다른 키는 유지되고 version·defaultModel은 위자드 값이다", () => {
    const existing = { defaultModel: "old", projects: { maintenanceModel: "x" }, security: { injectionScan: { enabled: false } }, historyLimit: 50 };
    const merged = mergeWizardConfig(existing, written());
    expect(merged).toMatchObject({ version: 1, defaultModel: "m", projects: { maintenanceModel: "x" }, security: { injectionScan: { enabled: false } }, historyLimit: 50 });
  });

  it("기존 설정이 비어 있으면 위자드 값 그대로다", () => {
    expect(mergeWizardConfig({}, written())).toEqual(written());
  });

  it("입력(기존 설정·위자드 값)을 변조하지 않는다", () => {
    const existing = { channels: { telegram: { enabled: true, botToken: "o", allowedChatIds: [1] } }, providers: { openai: { enabled: false } } };
    const input = written({ channels: { cli: { enabled: true }, telegram: telegram() } });
    const before = JSON.stringify([existing, input]);
    mergeWizardConfig(existing, input);
    expect(JSON.stringify([existing, input])).toBe(before);
  });
});

describe("setup 에서 Telegram 을 끈 기록 — 저장 왕복 (T-106)", () => {
  let p: string;
  beforeEach(() => {
    p = tmpPath();
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY"]) vi.stubEnv(k, "");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(p, { force: true });
  });

  const offState = () => {
    let state = createInitialState(telegramSetupDescriptor.displayName, undefined, undefined, "ko");
    state = reduce(state, { type: "toggle_provider", provider: "claudecode" });
    return reduce(state, { type: "set_model", model: "m" });
  };

  it("N1 끈 기록({enabled:false})만 있는 설정을 저장해도 setup 이 다시 뜨지 않는다", async () => {
    await saveWizardConfig(p, buildWizardConfig(offState(), telegramSetupDescriptor));
    expect((await loadWizardConfig(p))["channels"]).toEqual({ cli: { enabled: true }, telegram: { enabled: false } });
    expect(await needsSetup(p)).toBe(false);
  });

  it("R1 setup 에서 끄고 저장하면 셸의 TELEGRAM_BOT_TOKEN 이 있어도 토큰은 null", async () => {
    await saveWizardConfig(p, buildWizardConfig(offState(), telegramSetupDescriptor));
    const saved = await loadWizardConfig(p);
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue(saved);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "env");
    expect((await loadEnv()).telegramBotToken).toBeNull();
  });
});

describe("T-130 provider 층 — 설정 병합·env 키 (C-29a~c)", () => {
  const written = (providers: WizardConfig["providers"]): WizardConfig => ({
    version: 1,
    providers,
    defaultModel: "m",
    channels: { cli: { enabled: true } },
  });

  it("C-29a 모르는 id 는 위저드가 anthropic 만 써도 그대로 남는다", () => {
    const existing = { providers: { foo: { apiKey: "x" } } };
    const merged = mergeWizardConfig(existing, written({ anthropic: { apiKey: "k" } }));
    expect(merged["providers"]).toEqual({ foo: { apiKey: "x" }, anthropic: { apiKey: "k" } });
  });

  it("C-29b 아는 id 해제 — 위저드가 안 쓰면 사라지고, enabled:false 항목은 남는다", () => {
    const dropped = mergeWizardConfig({ providers: { openai: { apiKey: "k" } } }, written({ anthropic: { apiKey: "a" } }));
    expect(Object.keys(dropped["providers"] as object)).not.toContain("openai");

    const kept = mergeWizardConfig({ providers: { openai: { enabled: false } } }, written({ anthropic: { apiKey: "a" } }));
    expect((kept["providers"] as Record<string, unknown>)["openai"]).toEqual({ enabled: false });
  });

  describe("C-29c hasEnvProvider", () => {
    const KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY"];
    beforeEach(() => {
      for (const k of KEYS) vi.stubEnv(k, undefined);
      vi.stubEnv("CLAUDE_CODE_PROVIDER", undefined);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each(KEYS)("%s 하나만 있어도 true", (name) => {
      vi.stubEnv(name, "k");
      expect(hasEnvProvider()).toBe(true);
    });

    it("키 env 가 하나도 없으면 false", () => {
      expect(hasEnvProvider()).toBe(false);
    });
  });
});

describe("T-137 openai-chat 업체 — 위저드 재저장·env 키 (M9)", () => {
  const written = (providers: WizardConfig["providers"]): WizardConfig => ({
    version: 1,
    providers,
    defaultModel: "m",
    channels: { cli: { enabled: true } },
  });

  it("M9 위저드가 키를 다시 써도 손으로 적은 models 칸이 남는다", () => {
    const existing = { providers: { openrouter: { apiKey: "old", models: ["x-ai/grok-4"] } } };
    const merged = mergeWizardConfig(existing, written({ openrouter: { apiKey: "new" } }));
    expect((merged["providers"] as Record<string, unknown>)["openrouter"]).toEqual({
      apiKey: "new",
      models: ["x-ai/grok-4"],
    });
  });

  it("M9b 위저드가 건드리지 않은(해제하지 않은 enabled:false) provider 의 models 도 남는다", () => {
    const existing = { providers: { groq: { enabled: false, models: ["llama-x"] } } };
    const merged = mergeWizardConfig(existing, written({ anthropic: { apiKey: "a" } }));
    expect((merged["providers"] as Record<string, unknown>)["groq"]).toEqual({ enabled: false, models: ["llama-x"] });
  });

  describe("hasEnvProvider — 새 업체 키", () => {
    const NEW_KEYS = ["OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "GROQ_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY"];
    const ALL_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", ...NEW_KEYS];
    beforeEach(() => {
      for (const k of ALL_KEYS) vi.stubEnv(k, undefined);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each(NEW_KEYS)("%s 하나만 있어도 true", (name) => {
      vi.stubEnv(name, "k");
      expect(hasEnvProvider()).toBe(true);
    });
  });
});

describe("T-333 loadWizardConfig — 파일 없음과 손상을 가른다", () => {
  let dir: string;
  let p: string;
  let logger: InMemoryStructuredLogger;
  const EVENT = "wizard-config.config_unreadable";
  const unreadable = () => logger.snapshot().filter((e) => e.event === EVENT);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sponge-wizard-load-"));
    p = join(dir, "sponge.config.json");
    logger = new InMemoryStructuredLogger();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("W1 정상 객체는 그대로 돌려주고 경고가 없다", async () => {
    const cfg = { language: "ko", channels: { cli: { enabled: true } } };
    await writeFile(p, JSON.stringify(cfg));
    expect(await loadWizardConfig(p, { logger })).toEqual(cfg);
    expect(unreadable()).toHaveLength(0);
  });

  it("W2 파일이 없으면 조용히 {} — warn 0건", async () => {
    expect(await loadWizardConfig(p, { logger })).toEqual({});
    expect(logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(0);
  });

  it("W3 JSON 문법 오류는 경고 1건(path·reason) 뒤 {}", async () => {
    await writeFile(p, '{"channels":');
    expect(await loadWizardConfig(p, { logger })).toEqual({});
    const found = unreadable();
    expect(found).toHaveLength(1);
    expect(found[0]!.level).toBe("warn");
    expect(found[0]!["path"]).toBe(p);
    expect(typeof found[0]!["reason"]).toBe("string");
    expect(found[0]!["reason"]).not.toBe("");
  });

  it("W4 배열 JSON 은 손상으로 보고 {} — 경고 1건", async () => {
    await writeFile(p, '[{"a":1}]');
    expect(await loadWizardConfig(p, { logger })).toEqual({});
    expect(unreadable()).toHaveLength(1);
  });

  it("T-1711 W1 객체가 아닌 설정은 항목 결함이 0건 — 손상 줄은 doctor 의 공용 출처 점검이 낸다", async () => {
    await writeFile(p, "[]");
    expect(await readConfigEntryIssues(p)).toEqual([]);
  });

  it.each(["42", '"str"', "null"])("W5 원시값 %s 는 {} — 경고 1건", async (body) => {
    await writeFile(p, body);
    expect(await loadWizardConfig(p, { logger })).toEqual({});
    expect(unreadable()).toHaveLength(1);
  });

  it("W6 경고에 파일 내용(키)이 섞이지 않는다", async () => {
    await writeFile(p, '{"providers": {"anthropic": {"apiKey": sk-SECRET-should-not-leak}}');
    expect(await loadWizardConfig(p, { logger })).toEqual({});
    const found = unreadable();
    expect(found).toHaveLength(1);
    expect(JSON.stringify(found[0])).not.toContain("sk-SECRET-should-not-leak");
  });

  it("W7 읽기 오류(경로가 디렉토리)도 경고 1건 뒤 {}", async () => {
    await mkdir(p);
    expect(await loadWizardConfig(p, { logger })).toEqual({});
    expect(unreadable()).toHaveLength(1);
  });

  it("W8 로거 없이 불러도 손상 파일에서 throw 하지 않는다", async () => {
    await writeFile(p, '{"channels":');
    await expect(loadWizardConfig(p)).resolves.toEqual({});
  });
});

/** Freezes every nested object, so a caller that mutates its input throws instead of passing silently. */
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

describe("T-2235 setup 의 스킬 스위치 저장", () => {
  const written: WizardConfig = { version: 1, providers: {}, defaultModel: "m", channels: { cli: { enabled: true } } };

  async function saved(existing: unknown, switches?: Record<string, boolean>): Promise<Record<string, unknown>> {
    const p = tmpPath();
    await writeFile(p, JSON.stringify(existing));
    try {
      await saveWizardConfig(p, written, switches);
      return JSON.parse(await readFile(p, "utf8")) as Record<string, unknown>;
    } finally {
      await rm(p, { force: true });
    }
  }

  it("T-2235 C1 끈 스킬이 위자드 값과 같은 저장에 들어간다", async () => {
    const out = await saved({}, { weather: false });
    expect(out["skills"]).toEqual({ disabled: ["weather"] });
    expect(out["defaultModel"]).toBe("m");
  });

  it("T-2235 C2 켠 이름만 빠지고 모르는 이름·형제 키·최상위 키는 남는다", async () => {
    const out = await saved(
      { skills: { disabled: ["weather", "모르는이름"], other: 1 }, unknownTop: { a: true } },
      { weather: true },
    );
    expect(out["skills"]).toEqual({ disabled: ["모르는이름"], other: 1 });
    expect(out["unknownTop"]).toEqual({ a: true });
  });

  it("T-2235 C3 바꾼 것이 없으면 끈 목록이 그대로이고, 없던 skills 키가 생기지 않는다", async () => {
    for (const switches of [undefined, {}]) {
      expect((await saved({ skills: { disabled: ["github"] } }, switches))["skills"]).toEqual({ disabled: ["github"] });
      expect(await saved({}, switches)).not.toHaveProperty("skills");
    }
  });

  it("T-2235 C4 여러 이름이 한 번에 반영된다", async () => {
    const out = await saved({ skills: { disabled: ["b"] } }, { a: false, b: true, c: false });
    expect(new Set((out["skills"] as { disabled: string[] }).disabled)).toEqual(new Set(["a", "c"]));
  });

  it("T-2235 C5 설정이 깨져 저장이 거부되면 스위치만 따로 쓰이지 않는다", async () => {
    const p = tmpPath();
    await writeFile(p, "{ broken");
    try {
      await expect(saveWizardConfig(p, written, { weather: false })).rejects.toThrow();
      expect(await readFile(p, "utf8")).toBe("{ broken");
    } finally {
      await rm(p, { force: true });
    }
  });
});
