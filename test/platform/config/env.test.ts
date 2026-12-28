import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PROVIDER_DESCRIPTORS } from "../../../src/contracts/providers/descriptor.js";
import {
  loadEnv,
  resolveGatewayAccess,
  SPONGE_SECRET_ENV_NAMES,
  withoutSpongeSecrets,
  childProcessEnv,
  secretNamesToClear,
} from "../../../src/platform/config/env.js";
import { LOADER_PIN_ENV_NAMES } from "../../../src/platform/process/ts-launch.js";
import * as wizardStore from "../../../src/platform/config/wizard-config-store.js";
import {
  telegramTokenSwitchedOn,
  type TelegramSwitchEntry,
} from "../../../src/contracts/config/provider-channel-config.js";
import { searchKeyEnvNames } from "../../../src/contracts/tools/web-config.js";

describe("환경변수 로드", () => {
  const original = { ...process.env };

  beforeEach(() => {
    delete process.env["ANTHROPIC_API_KEY"];
    delete process.env["TELEGRAM_BOT_TOKEN"];
    delete process.env["PORT"];
    // config는 항상 읽히므로 개발자 머신의 ~/.sponge 설정이 새지 않게 막는다.
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({});
  });

  afterEach(() => {
    Object.assign(process.env, original);
    vi.restoreAllMocks();
  });

  it("ANTHROPIC_API_KEY 미설정 시 providers.anthropic undefined 반환", async () => {
    const env = await loadEnv();
    expect(env.providers.anthropic).toBeUndefined();
  });

  it("설정 시 providers.anthropic 포함한 env 반환", async () => {
    process.env["ANTHROPIC_API_KEY"] = "sk-test-123";
    const env = await loadEnv();
    expect(env.providers.anthropic).toBe("sk-test-123");
  });

  it("미설정 시 telegramBotToken null 반환", async () => {
    process.env["ANTHROPIC_API_KEY"] = "sk-test";
    const env = await loadEnv();
    expect(env.telegramBotToken).toBeNull();
  });

  it("설정 시 telegramBotToken 반환", async () => {
    process.env["ANTHROPIC_API_KEY"] = "sk-test";
    process.env["TELEGRAM_BOT_TOKEN"] = "tg-token-abc";
    const env = await loadEnv();
    expect(env.telegramBotToken).toBe("tg-token-abc");
  });

  it("PORT 미설정 시 기본 포트 3000", async () => {
    process.env["ANTHROPIC_API_KEY"] = "sk-test";
    const env = await loadEnv();
    expect(env.port).toBe(3000);
  });

  it("설정 시 환경변수에서 PORT 파싱", async () => {
    process.env["ANTHROPIC_API_KEY"] = "sk-test";
    process.env["PORT"] = "8080";
    const env = await loadEnv();
    expect(env.port).toBe(8080);
  });
});

describe("서비스 표지 SPONGE_GATEWAY_SERVICE → serviceManaged (상시 모드)", () => {
  const saved = process.env["SPONGE_GATEWAY_SERVICE"];

  beforeEach(() => {
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({});
  });
  afterEach(() => {
    if (saved === undefined) delete process.env["SPONGE_GATEWAY_SERVICE"];
    else process.env["SPONGE_GATEWAY_SERVICE"] = saved;
    vi.restoreAllMocks();
  });

  it.each([
    ["1", true],
    [undefined, false],
    ["0", false],
    ["", false],
    ["true", false],
    ["yes", false],
  ] as const)("V-63 표지 %j → serviceManaged %s", async (value, expected) => {
    if (value === undefined) delete process.env["SPONGE_GATEWAY_SERVICE"];
    else process.env["SPONGE_GATEWAY_SERVICE"] = value;
    expect((await loadEnv()).serviceManaged).toBe(expected);
  });

  it("V-87 설정에 폐기된 gateway.idleShutdown이 있어도 로드는 실패하지 않는다", async () => {
    for (const idleShutdown of ["never", "auto", "foo"]) {
      vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({ gateway: { idleShutdown } });
      await expect(loadEnv()).resolves.toMatchObject({ port: expect.any(Number) });
    }
  });
});

describe("providers opt-out (config enabled:false)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY"]) delete process.env[k];
  });
  afterEach(() => {
    Object.assign(process.env, original);
    vi.restoreAllMocks();
  });

  const mockConfig = (providers: Record<string, unknown>) =>
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({ providers });

  it("apiKey만 있고 enabled 미지정이면 현행대로 등록", async () => {
    mockConfig({ google: { apiKey: "key-from-config" } });
    const env = await loadEnv();
    expect(env.providers.google).toBe("key-from-config");
    expect(env.disabledByConfig).toBeUndefined();
  });

  it("providers 맵에 항목이 없으면 env var fallback 유지", async () => {
    process.env["GOOGLE_API_KEY"] = "key-from-shell";
    mockConfig({});
    const env = await loadEnv();
    expect(env.providers.google).toBe("key-from-shell");
  });

  it("enabled:true + apiKey면 등록", async () => {
    mockConfig({ google: { enabled: true, apiKey: "k" } });
    const env = await loadEnv();
    expect(env.providers.google).toBe("k");
    expect(env.disabledByConfig).toBeUndefined();
  });
});

describe("API 키 env var가 있어도 config의 나머지 설정은 읽는다", () => {
  const original = { ...process.env };
  const configKeys = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GOOGLE_API_KEY",
    "TELEGRAM_BOT_TOKEN",
    "SPONGE_HOST",
    "SPONGE_GATEWAY_TOKEN",
  ];

  beforeEach(() => {
    for (const k of configKeys) delete process.env[k];
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({
      channels: { telegram: { enabled: true, botToken: "tg-from-config" } },
      gateway: { host: "0.0.0.0", authToken: "gw-from-config" },
    });
  });
  afterEach(() => {
    Object.assign(process.env, original);
    vi.restoreAllMocks();
  });

  it("API 키 env var가 셸에 있어도 channels.telegram.botToken을 쓴다", async () => {
    process.env["ANTHROPIC_API_KEY"] = "key-from-shell";
    const env = await loadEnv();
    expect(env.telegramBotToken).toBe("tg-from-config");
  });

  it("API 키 env var가 있어도 gateway.host·authToken을 쓴다", async () => {
    process.env["GOOGLE_API_KEY"] = "key-from-shell";
    const env = await loadEnv();
    expect(env.host).toBe("0.0.0.0");
    expect(env.gatewayAuthToken).toBe("gw-from-config");
  });

  it("TELEGRAM_BOT_TOKEN env var가 있어도 config의 botToken이 이긴다 (T-106)", async () => {
    process.env["GOOGLE_API_KEY"] = "key-from-shell";
    process.env["TELEGRAM_BOT_TOKEN"] = "tg-from-shell";
    const env = await loadEnv();
    expect(env.telegramBotToken).toBe("tg-from-config");
  });
});

describe("loadEnv — gateway 절 값이 문자열이 아니면", () => {
  it("E5 host·authToken 은 undefined 이고 로드는 실패하지 않는다", async () => {
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({ gateway: { host: 123, authToken: { a: 1 } } } as never);
    vi.stubEnv("SPONGE_HOST", undefined);
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", undefined);
    try {
      const env = await loadEnv();
      expect(env.host).toBeUndefined();
      expect(env.gatewayAuthToken).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });
});

describe("resolveGatewayAccess — env var 가 config 를 필드별로 이긴다 (design 20261018_ambient-state-rules D4)", () => {
  it("E1 둘 다 있으면 env 값", () => {
    expect(resolveGatewayAccess({ host: "h1", authToken: "t1" }, { host: "h2", authToken: "t2" })).toEqual({ host: "h1", authToken: "t1" });
  });

  it("E2 env 가 없으면 config 값", () => {
    expect(resolveGatewayAccess({}, { host: "h2", authToken: "t2" })).toEqual({ host: "h2", authToken: "t2" });
  });

  it("E3 둘 다 없으면 필드가 없다 (loadEnv 의 host·gatewayAuthToken 도 undefined)", async () => {
    expect(resolveGatewayAccess({}, {})).toEqual({});
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({});
    vi.stubEnv("SPONGE_HOST", undefined);
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", undefined);
    try {
      const env = await loadEnv();
      expect(env.host).toBeUndefined();
      expect(env.gatewayAuthToken).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it("E4 필드별로 섞인다 — host 는 env, token 은 config", () => {
    expect(resolveGatewayAccess({ host: "h1" }, { authToken: "t2" })).toEqual({ host: "h1", authToken: "t2" });
  });
});

describe("webToolKeys — 웹 도구 키는 env.ts 가 읽는다 (design 20261018_ambient-state-rules D1)", () => {
  const WEB_ENV = ["BRAVE_API_KEY", "XAI_API_KEY", "PERPLEXITY_API_KEY", "OPENROUTER_API_KEY", "FIRECRAWL_API_KEY"] as const;

  beforeEach(() => {
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({});
    for (const name of WEB_ENV) vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("E5 값은 trim 된다", async () => {
    vi.stubEnv("BRAVE_API_KEY", "  k  ");
    expect((await loadEnv()).webToolKeys.brave).toBe("k");
  });

  it("E6 빈 값·공백만 있으면 undefined", async () => {
    vi.stubEnv("BRAVE_API_KEY", "");
    expect((await loadEnv()).webToolKeys.brave).toBeUndefined();
    vi.stubEnv("BRAVE_API_KEY", "   ");
    expect((await loadEnv()).webToolKeys.brave).toBeUndefined();
  });

  it("E7 웹 키는 Brave 하나만 읽는다 — 지운 백엔드(xAI·Perplexity·Firecrawl)·OpenRouter env 는 webToolKeys 에 없다", async () => {
    vi.stubEnv("BRAVE_API_KEY", "b");
    vi.stubEnv("XAI_API_KEY", "x");
    vi.stubEnv("PERPLEXITY_API_KEY", "p");
    vi.stubEnv("OPENROUTER_API_KEY", "o");
    vi.stubEnv("FIRECRAWL_API_KEY", "f");
    expect((await loadEnv()).webToolKeys).toEqual({ brave: "b" });
  });

  it("E8 지운 웹 백엔드의 키 이름은 계속 자식 프로세스에서 지운다(비밀 목록 유지)", () => {
    for (const name of ["XAI_API_KEY", "PERPLEXITY_API_KEY", "FIRECRAWL_API_KEY", "BRAVE_API_KEY"]) {
      expect(SPONGE_SECRET_ENV_NAMES).toContain(name);
    }
  });
});

describe("LLM 키 config 우선 — env 는 config 에 키가 없을 때의 대체값 (T-098)", () => {
  const original = { ...process.env };
  const PROVIDERS = [
    ["anthropic", "ANTHROPIC_API_KEY", "anthropic"],
    ["openai", "OPENAI_API_KEY", "openai"],
    ["google", "GOOGLE_API_KEY", "google"],
  ] as const;

  // The resolution path loops over provider descriptors, so one provider stands for the order rules;
  // the env-name mapping of all three is pinned once below.
  const ONE_PROVIDER = [PROVIDERS[0]];

  beforeEach(() => {
    for (const [, envName] of PROVIDERS) delete process.env[envName];
    delete process.env["TELEGRAM_BOT_TOKEN"];
  });
  afterEach(() => {
    Object.assign(process.env, original);
    vi.restoreAllMocks();
  });

  const mockProviders = (providers: Record<string, unknown>) =>
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({ providers });

  it.each(ONE_PROVIDER)("C1 %s: config·env 둘 다 있으면 config 값", async (name, envName, field) => {
    process.env[envName] = "key-from-shell";
    mockProviders({ [name]: { apiKey: "key-from-config" } });
    expect((await loadEnv()).providers[field]).toBe("key-from-config");
  });

  it.each(ONE_PROVIDER)("C2 %s: config 에 apiKey 가 없으면 env 값", async (name, envName, field) => {
    process.env[envName] = "key-from-shell";
    mockProviders({ [name]: { enabled: true } });
    expect((await loadEnv()).providers[field]).toBe("key-from-shell");
  });

  it.each(ONE_PROVIDER)("C3 %s: config 파일이 비어 있으면 env 값 — 키를 잃지 않는다", async (_name, envName, field) => {
    process.env[envName] = "key-from-shell";
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({});
    expect((await loadEnv()).providers[field]).toBe("key-from-shell");
  });

  it.each(ONE_PROVIDER)("C4 %s: config apiKey 가 빈 문자열이면 env 값", async (name, envName, field) => {
    process.env[envName] = "key-from-shell";
    mockProviders({ [name]: { apiKey: "" } });
    expect((await loadEnv()).providers[field]).toBe("key-from-shell");
  });

  it.each(ONE_PROVIDER)("C5 %s: enabled:false 면 config 키가 있어도 undefined", async (name, _envName, field) => {
    mockProviders({ [name]: { enabled: false, apiKey: "key-from-config" } });
    expect((await loadEnv()).providers[field]).toBeUndefined();
  });

  it.each(ONE_PROVIDER)("C6 %s: enabled:false 면 env 키가 있어도 undefined", async (name, envName, field) => {
    process.env[envName] = "key-from-shell";
    mockProviders({ [name]: { enabled: false } });
    expect((await loadEnv()).providers[field]).toBeUndefined();
  });

  it.each(ONE_PROVIDER)("C7 %s: config apiKey 가 공백뿐이면 env 값, env 도 없으면 undefined", async (name, envName, field) => {
    mockProviders({ [name]: { apiKey: "   " } });
    process.env[envName] = "key-from-shell";
    expect((await loadEnv()).providers[field]).toBe("key-from-shell");
    delete process.env[envName];
    expect((await loadEnv()).providers[field]).toBeUndefined();
  });

  it("각 provider 는 자기 env 이름의 키를 자기 필드로 읽는다", async () => {
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({});
    for (const [, envName] of PROVIDERS) process.env[envName] = `shell-${envName}`;
    const env = await loadEnv();
    for (const [, envName, field] of PROVIDERS) expect(env.providers[field], field).toBe(`shell-${envName}`);
  });

  it("C1 config 값의 앞뒤 공백은 지운다", async () => {
    mockProviders({ anthropic: { apiKey: "  key-from-config  " } });
    expect((await loadEnv()).providers.anthropic).toBe("key-from-config");
  });

  it("C8 TELEGRAM_BOT_TOKEN 도 키와 같은 순서 — config 가 env 를 이긴다 (T-106)", async () => {
    process.env["TELEGRAM_BOT_TOKEN"] = "tg-from-shell";
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({
      providers: { anthropic: { apiKey: "key-from-config" } },
      channels: { telegram: { enabled: true, botToken: "tg-from-config" } },
    });
    const env = await loadEnv();
    expect(env.telegramBotToken).toBe("tg-from-config");
    expect(env.providers.anthropic).toBe("key-from-config");
  });

  it.each(ONE_PROVIDER)("C9 %s: config 키가 없으면 env 값은 trim 하고, 공백뿐이면 undefined", async (_name, envName, field) => {
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({});
    process.env[envName] = "  key-from-shell  ";
    expect((await loadEnv()).providers[field]).toBe("key-from-shell");
    process.env[envName] = "   ";
    expect((await loadEnv()).providers[field]).toBeUndefined();
  });
});

describe("Telegram 봇 토큰 config 우선 (T-106)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const withTelegram = (telegram: Record<string, unknown> | undefined) =>
    vi
      .spyOn(wizardStore, "loadWizardConfig")
      .mockResolvedValue(telegram === undefined ? {} : { channels: { telegram } });

  it.each([
    ["E1 켜진 항목의 토큰이 env 를 이긴다", { enabled: true, botToken: "cfg" }, "env", "cfg"],
    ["E2 항목이 없으면 env 토큰", undefined, "env", "env"],
    ["E3 env 토큰은 trim 한다", undefined, " env ", "env"],
    ["E4 enabled:false 면 토큰이 있어도 env 로 켜지지 않는다", { enabled: false, botToken: "cfg" }, "env", null],
    ["E5 enabled:false 만 있어도 env 로 켜지지 않는다", { enabled: false }, "env", null],
    ["E6 공백뿐인 env 는 토큰 없음", undefined, "   ", null],
    ["E6 빈 env 는 토큰 없음", undefined, "", null],
    ["E7 설정 토큰이 공백뿐이면 env 가 대체값", { enabled: true, botToken: "  " }, "env", "env"],
    ["E8 설정 토큰도 trim 한다", { enabled: true, botToken: " cfg " }, undefined, "cfg"],
    ["E9 둘 다 없으면 null", undefined, undefined, null],
  ] as const)("%s", async (_name, telegram, envToken, expected) => {
    withTelegram(telegram);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", envToken);
    expect((await loadEnv()).telegramBotToken).toBe(expected);
  });
});

/** The K inputs of the T-1631 pass bar (design §5) — every reader must give the same answer on each. */
const T1631_MATRIX: readonly (TelegramSwitchEntry | undefined)[] = [
  undefined,
  { enabled: true, botToken: "t" },
  { botToken: "t" },
  { enabled: false, botToken: "t" },
  { enabled: true, botToken: "   " },
  { botToken: "" },
  { botToken: "  " },
  { botToken: "  t  " },
  { enabled: true, botToken: "\tt\n" },
  { enabled: true },
  {},
  { enabled: false },
];

describe("T-1631 Gateway 토큰 — enabled 를 생략한 botToken 도 켜짐", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const withTelegram = (telegram: unknown) =>
    vi
      .spyOn(wizardStore, "loadWizardConfig")
      .mockResolvedValue(telegram === undefined ? {} : { channels: { telegram } });

  it.each([
    ["G1 enabled 생략 + 토큰은 env 없이도 켜진다 (T-1631 증상)", { botToken: "cfg" }, undefined, "cfg"],
    ["G2 enabled 생략 + 토큰은 설정 토큰이 env 를 이긴다", { botToken: "cfg" }, "env", "cfg"],
    ["G3 enabled:false + 토큰은 env 가 있어도 꺼짐", { enabled: false, botToken: "cfg" }, "env", null],
    ["G4 enabled:false 만 있어도 env 로 켜지지 않는다", { enabled: false }, "env", null],
    ["G5 enabled 생략 + 공백 토큰은 env 가 대체값", { botToken: "  " }, "env", "env"],
    ["G5 빈 항목은 env 가 대체값", {}, "env", "env"],
    ["G6 enabled 생략 토큰도 trim 한다", { botToken: "  cfg  " }, undefined, "cfg"],
    ["G7 형이 틀린 토큰 칸은 절을 건너뛰어 env 로도 켜지지 않는다", { botToken: 123 }, "env", null],
    ["G7 형이 틀린 enabled 칸은 절을 건너뛰어 env 로도 켜지지 않는다", { enabled: "yes", botToken: "cfg" }, "env", null],
  ] as const)("%s", async (_name, telegram, envToken, expected) => {
    withTelegram(telegram);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", envToken);
    expect((await loadEnv()).telegramBotToken).toBe(expected);
  });

  it.each([[undefined], ["env"]] as const)("X1 env %s 에서 Gateway 토큰은 telegramTokenSwitchedOn 으로 정해진다", async (envToken) => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", envToken);
    for (const entry of T1631_MATRIX) {
      withTelegram(entry === undefined ? undefined : { ...entry });
      const expected = entry?.enabled === false ? null : (telegramTokenSwitchedOn(entry) ?? envToken ?? null);
      expect((await loadEnv()).telegramBotToken, JSON.stringify(entry)).toBe(expected);
    }
  });
});

describe("secretNamesToClear — 로그인 셸이 프로필 뒤에 지울 이름 (T-107)", () => {
  const ALL = new Set<string>(SPONGE_SECRET_ENV_NAMES);

  it("E1 keep 이 없으면 비밀 목록 16개 전부, 중복 없음", () => {
    const names = secretNamesToClear();
    expect(names).toHaveLength(16);
    expect(new Set(names)).toEqual(ALL);
  });

  it("E2 keep 에 있는 이름만 빠진다", () => {
    const names = secretNamesToClear(new Set(["BRAVE_API_KEY", "TELEGRAM_BOT_TOKEN"]));
    expect(names).toHaveLength(14);
    expect(names).not.toContain("BRAVE_API_KEY");
    expect(names).not.toContain("TELEGRAM_BOT_TOKEN");
  });

  it("E3 비밀이 아닌 이름은 keep 에 있어도 결과에 생기지 않는다", () => {
    expect(new Set(secretNamesToClear(new Set(["PATH", "FOO"])))).toEqual(ALL);
  });

  it.each([[[]], [["OPENAI_API_KEY"]], [[...SPONGE_SECRET_ENV_NAMES]]])(
    "E4 keep=%j: 결과와 keep 은 서로소이고 합이 16개",
    (keepList) => {
      const keep = new Set<string>(keepList);
      const names = secretNamesToClear(keep);
      expect(names.filter((n) => keep.has(n))).toEqual([]);
      expect(new Set([...names, ...[...keep].filter((n) => ALL.has(n))])).toEqual(ALL);
      if (keep.size === 16) expect(names).toEqual([]);
    },
  );
});

describe("자식 프로세스 env 에서 sponge 비밀 빼기 (T-097)", () => {
  afterEach(() => vi.unstubAllEnvs());

  const allSecrets = (): NodeJS.ProcessEnv =>
    Object.fromEntries(SPONGE_SECRET_ENV_NAMES.map((name) => [name, `fake-${name}`]));
  const userEnv = { PATH: "/usr/bin", HOME: "/Users/x", GH_TOKEN: "gh", AWS_PROFILE: "dev", LANG: "ko_KR.UTF-8" };

  it("T-222 C6 키가 필요한 검색 backend 표의 환경변수 이름은 모두 비밀 목록에 있다", () => {
    for (const name of searchKeyEnvNames()) expect(SPONGE_SECRET_ENV_NAMES, name).toContain(name);
  });

  it("C1 비밀 목록은 LLM 10·웹 4·토큰 2 — 16개, 중복 없음", () => {
    expect(SPONGE_SECRET_ENV_NAMES).toHaveLength(16);
    expect(new Set(SPONGE_SECRET_ENV_NAMES).size).toBe(16);
    for (const name of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GOOGLE_API_KEY",
      "BRAVE_API_KEY",
      "FIRECRAWL_API_KEY",
      "SPONGE_GATEWAY_TOKEN",
      "TELEGRAM_BOT_TOKEN",
    ]) {
      expect(SPONGE_SECRET_ENV_NAMES, name).toContain(name);
    }
  });

  // C2 (every secret-shaped name env.ts reads is in the list) reads the source as text: test/tooling/platform/config/env.test.ts.

  it("C3 keep 이 비면 비밀 16개가 키째 빠지고 나머지는 그대로다", () => {
    const out = withoutSpongeSecrets({ ...allSecrets(), ...userEnv });
    for (const name of SPONGE_SECRET_ENV_NAMES) expect(name in out, name).toBe(false);
    expect(out).toEqual(userEnv);
  });

  it("C4 keep 에 든 비밀은 남는다", () => {
    const out = withoutSpongeSecrets({ ...allSecrets(), ...userEnv }, new Set(["OPENAI_API_KEY"]));
    expect(out["OPENAI_API_KEY"]).toBe("fake-OPENAI_API_KEY");
    expect(SPONGE_SECRET_ENV_NAMES.filter((name) => name in out)).toEqual(["OPENAI_API_KEY"]);
  });

  it("C5 keep 은 없는 키를 만들지 않고, 비밀이 아닌 이름은 원래대로 남는다", () => {
    const out = withoutSpongeSecrets(userEnv, new Set(["GH_TOKEN", "BRAVE_API_KEY"]));
    expect(out["GH_TOKEN"]).toBe("gh");
    expect("BRAVE_API_KEY" in out).toBe(false);
  });

  it("C6 입력 객체를 바꾸지 않는다", () => {
    const input = { ...allSecrets(), ...userEnv };
    const before = { ...input };
    withoutSpongeSecrets(input);
    expect(input).toEqual(before);
  });

  it("C7 childProcessEnv 는 지금의 process.env 복사본에서 비밀을 뺀다", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "x");
    vi.stubEnv("SPONGE_T097_MARK", "m");
    const plain = childProcessEnv();
    expect("ANTHROPIC_API_KEY" in plain).toBe(false);
    expect(plain["SPONGE_T097_MARK"]).toBe("m");
    expect(childProcessEnv(new Set(["ANTHROPIC_API_KEY"]))["ANTHROPIC_API_KEY"]).toBe("x");
    plain["SPONGE_T097_MARK"] = "changed";
    expect(process.env["SPONGE_T097_MARK"]).toBe("m");
  });
});

describe("childProcessEnv — sponge 를 띄운 로더 설정은 에이전트의 자식에 가지 않는다 (T-2283)", () => {
  beforeEach(() => {
    for (const name of LOADER_PIN_ENV_NAMES) vi.stubEnv(name, "pinned");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("PM-35 TL-10 그 이름만 키째 빠지고, 이 프로세스의 환경은 그대로다", () => {
    vi.stubEnv("TSX_OTHER", "o");
    vi.stubEnv("GH_TOKEN", "fake-gh");
    const env = childProcessEnv();
    expect(LOADER_PIN_ENV_NAMES.filter((name) => name in env)).toEqual([]);
    expect(env["TSX_OTHER"]).toBe("o");
    expect(env["GH_TOKEN"] === "fake-gh").toBe(true);
    for (const name of LOADER_PIN_ENV_NAMES) expect(process.env[name]).toBe("pinned");
  });

  it("TL-11 keep 이 되살리지 못한다", () => {
    const env = childProcessEnv(new Set(LOADER_PIN_ENV_NAMES));
    expect(LOADER_PIN_ENV_NAMES.filter((name) => name in env)).toEqual([]);
  });

  it("TL-12 비밀 목록에도, 로그인 셸이 지울 목록에도 들지 않는다", () => {
    const secrets = new Set([...SPONGE_SECRET_ENV_NAMES, ...secretNamesToClear()]);
    expect(LOADER_PIN_ENV_NAMES.filter((name) => secrets.has(name))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// T-115 — key names now come from the provider descriptors; opt-out and key reading must not change.
// (E4 "config key wins" is T-098 C1 above.)
// ---------------------------------------------------------------------------

describe("T-115 provider opt-out 전수 — 키 이름이 기술자에서 와도 같다", () => {
  const original = { ...process.env };
  const PROVIDERS = [
    ["anthropic", "ANTHROPIC_API_KEY", "anthropic"],
    ["openai", "OPENAI_API_KEY", "openai"],
    ["google", "GOOGLE_API_KEY", "google"],
  ] as const;

  beforeEach(() => {
    for (const [, envName] of PROVIDERS) process.env[envName] = `shell-${envName}`;
  });
  afterEach(() => {
    for (const [, envName] of PROVIDERS) delete process.env[envName];
    Object.assign(process.env, original);
    vi.restoreAllMocks();
  });

  it.each(PROVIDERS)("E3 %s 만 enabled:false — 그 키만 빠지고 disabledByConfig 에 든다", async (name, _envName, field) => {
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({ providers: { [name]: { enabled: false } } });
    const env = await loadEnv();
    expect(env.providers[field]).toBeUndefined();
    expect(env.disabledByConfig).toEqual([name]);
    for (const [, otherEnv, otherField] of PROVIDERS) {
      if (otherField !== field) expect(env.providers[otherField]).toBe(`shell-${otherEnv}`);
    }
  });
});

describe("T-115 기술자의 키 이름은 모두 비밀 목록에 있다", () => {
  it("E1 keyEnvName 이 있는 모든 provider 의 키가 자식 env 에서 빠진다", () => {
    const secrets = new Set<string>(SPONGE_SECRET_ENV_NAMES);
    for (const descriptor of PROVIDER_DESCRIPTORS) {
      if (descriptor.keyEnvName !== null) expect(secrets.has(descriptor.keyEnvName), descriptor.id).toBe(true);
    }
  });

});

describe("T-130 provider 층 — env.providers 맵 (C-25~C-28)", () => {
  beforeEach(() => {
    for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "CLAUDE_CODE_PROVIDER"]) {
      vi.stubEnv(name, undefined);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const withConfig = (providers: Record<string, unknown> | undefined) =>
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue(providers === undefined ? {} : { providers });

  it("C-26 enabled:false 는 env 키가 있어도 끄고 disabledByConfig 에 openai 를 남긴다", async () => {
    vi.stubEnv("OPENAI_API_KEY", "k");
    withConfig({ openai: { enabled: false } });
    const env = await loadEnv();
    expect(env.providers.openai).toBeUndefined();
    expect(env.disabledByConfig).toEqual(["openai"]);
  });

  it("C-27 claudecode — CLAUDE_CODE_PROVIDER=1 · 설정 enabled:true 로 켜지고, 둘 다 없으면 꺼지며, 다른 provider 는 안 켠다", async () => {
    withConfig(undefined);
    vi.stubEnv("CLAUDE_CODE_PROVIDER", "1");
    const viaEnv = await loadEnv();
    expect(viaEnv.providers.claudecode).toBe(true);
    expect(Object.keys(viaEnv.providers)).toEqual(["claudecode"]);

    vi.stubEnv("CLAUDE_CODE_PROVIDER", undefined);
    withConfig({ claudecode: { enabled: true } });
    expect((await loadEnv()).providers.claudecode).toBe(true);

    withConfig(undefined);
    expect((await loadEnv()).providers.claudecode).toBeUndefined();
  });

  it("C-28 unknownProviders — 설정의 모르는 id 를 모으고 providers 에는 넣지 않는다, 없으면 []", async () => {
    withConfig({ foo: { apiKey: "x" }, bar: {} });
    const env = await loadEnv();
    expect(new Set(env.unknownProviders)).toEqual(new Set(["foo", "bar"]));
    expect(Object.keys(env.providers)).not.toContain("foo");
    expect(Object.keys(env.providers)).not.toContain("bar");

    withConfig(undefined);
    expect((await loadEnv()).unknownProviders).toEqual([]);
  });
});

describe("T-137 openai-chat 업체 — 비밀 목록 합집합과 providers.<id>.models", () => {
  const NEW_KEY_ENV = ["OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "GROQ_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY"];
  const PROVIDER_ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "CLAUDE_CODE_PROVIDER", ...NEW_KEY_ENV];

  beforeEach(() => {
    for (const name of PROVIDER_ENV) vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const withConfig = (providers: Record<string, unknown> | undefined) =>
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue(providers === undefined ? {} : { providers });

  it("E1 openrouter 키 + models 의 같은 이름 두 번 → providerModels.openrouter 는 한 번", async () => {
    withConfig({ openrouter: { apiKey: "k", models: ["a/b", "a/b"] } });
    const env = await loadEnv();
    expect(env.providerModels["openrouter"]).toEqual(["a/b"]);
    expect(env.ignoredProviderModels).toEqual([]);
  });

  it("E1b models 가 없는 설정은 providerModels 가 비고, 중복 제거는 원문 기준이다", async () => {
    withConfig({ openrouter: { apiKey: "k" } });
    expect((await loadEnv()).providerModels).toEqual({});
    withConfig({ openrouter: { apiKey: "k", models: ["openrouter:a/b", "a/b"] } });
    expect((await loadEnv()).providerModels["openrouter"]).toEqual(["openrouter:a/b", "a/b"]);
  });

  it("E1c 자기 접두사만 남는 항목은 providerModels 에서 빠지고 ignoredProviderModels 에 원문이 든다", async () => {
    withConfig({
      openrouter: { apiKey: "k", models: ["openrouter:", "x-ai/grok-4"] },
      deepseek: { apiKey: "k", models: ["deepseek:"] },
    });
    const env = await loadEnv();
    expect(env.providerModels).toEqual({ openrouter: ["x-ai/grok-4"] });
    expect(env.ignoredProviderModels).toEqual([
      { provider: "openrouter", entry: "openrouter:" },
      { provider: "deepseek", entry: "deepseek:" },
    ]);
  });

  it("E2 키가 없거나 enabled:false 인 provider 는 models 가 있어도 providers 에 없다 (후보에 안 나온다)", async () => {
    withConfig({ groq: { models: ["llama-x"] }, openrouter: { apiKey: "k", enabled: false, models: ["a/b"] } });
    const env = await loadEnv();
    expect(env.providers.groq).toBeUndefined();
    expect(env.providers.openrouter).toBeUndefined();
  });

  it("E4 OPENROUTER_API_KEY 만 있고 provider 설정이 없으면 provider openrouter 가 그 키를 쓴다 (웹 도구는 더 이상 읽지 않는다)", async () => {
    withConfig(undefined);
    vi.stubEnv("OPENROUTER_API_KEY", "or-key");
    const env = await loadEnv();
    // Names only: the values would be the web tool keys of the developer's shell.
    expect(Object.keys(env.webToolKeys)).toEqual([]);
    expect(env.providers.openrouter).toBe("or-key");
  });
});

describe("T-149 anthropic-messages 업체 — env.providers 맵 (W1–W3·W5)", () => {
  const KEY_ENV = [
    "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "CLAUDE_CODE_PROVIDER",
    "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "GROQ_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY",
    "MINIMAX_API_KEY", "KIMI_API_KEY",
  ];

  beforeEach(() => {
    for (const name of KEY_ENV) vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const withConfig = (providers: Record<string, unknown> | undefined) =>
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue(providers === undefined ? {} : { providers });

  it("W1 MINIMAX_API_KEY 만 있으면 providers 에 minimax 만 든다", async () => {
    withConfig(undefined);
    vi.stubEnv("MINIMAX_API_KEY", "mm-key");
    expect((await loadEnv()).providers).toEqual({ minimax: "mm-key" });
  });

  it("W2 KIMI_API_KEY 만 있으면 providers 에 kimi-coding 만 든다", async () => {
    withConfig(undefined);
    vi.stubEnv("KIMI_API_KEY", "kimi-key");
    expect((await loadEnv()).providers).toEqual({ "kimi-coding": "kimi-key" });
  });

  it("W3 키가 없거나 enabled:false 면 둘 다 providers 에 없다 (disabledByConfig 에는 enabled:false 만 남는다)", async () => {
    withConfig(undefined);
    expect((await loadEnv()).providers).toEqual({});

    vi.stubEnv("MINIMAX_API_KEY", "mm-key");
    vi.stubEnv("KIMI_API_KEY", "kimi-key");
    withConfig({ minimax: { enabled: false } });
    const env = await loadEnv();
    expect(env.providers.minimax).toBeUndefined();
    expect(env.providers["kimi-coding"]).toBe("kimi-key");
    expect(env.disabledByConfig).toEqual(["minimax"]);

    withConfig({ "kimi-coding": { enabled: false } });
    const env2 = await loadEnv();
    expect(env2.providers["kimi-coding"]).toBeUndefined();
    expect(env2.providers.minimax).toBe("mm-key");
  });

  it("W5 새 키가 없으면 기존 키 provider 집합과 순서가 그대로다", async () => {
    withConfig(undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", "a");
    vi.stubEnv("OPENAI_API_KEY", "o");
    vi.stubEnv("GOOGLE_API_KEY", "g");
    expect(Object.keys((await loadEnv()).providers)).toEqual(["anthropic", "openai", "google"]);
  });
});

describe("T-138 로컬 모델 서버 설정 (L8·L10·L11)", () => {
  const original = { ...process.env };

  beforeEach(() => {
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY"]) delete process.env[k];
  });
  afterEach(() => {
    Object.assign(process.env, original);
    for (const k of Object.keys(process.env)) if (!(k in original)) delete process.env[k];
    vi.restoreAllMocks();
  });

  const mockProviders = (providers: Record<string, unknown>) =>
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({ providers });

  it.each([
    ["http://192.168.0.5:11434/v1", "http://192.168.0.5:11434/v1", 0],
    ["https://h/v1", "https://h/v1", 0],
    ["  http://h:1/v1  ", "http://h:1/v1", 0],
    ["192.168.0.5:11434", undefined, 1],
    ["ftp://h", undefined, 1],
    ["http://", undefined, 1],
  ] as const)("T-138 L8 baseUrl %j → 채택 %j, 무시 경고 %i회", async (baseUrl, adopted, warnings) => {
    mockProviders({ ollama: { enabled: true, baseUrl } });
    const env = await loadEnv();
    expect(env.providerSettings.ollama?.baseUrl).toBe(adopted);
    expect(env.ignoredProviderSettings).toEqual(warnings === 0 ? [] : [{ provider: "ollama", field: "baseUrl" }]);
    // a rejected URL does not switch the server off: it runs on the descriptor's default
    expect(env.providers.ollama).toBe(true);
  });

  it("T-138 L8 contextWindow: 양의 정수만 채택, 그 밖은 칸마다 경고 1회", async () => {
    mockProviders({
      ollama: { enabled: true, contextWindow: 32768 },
      lmstudio: { enabled: true, contextWindow: 0 },
      vllm: { enabled: true, contextWindow: 1.5, baseUrl: "ftp://h" },
    });
    const env = await loadEnv();
    expect(env.providerSettings).toEqual({ ollama: { contextWindow: 32768 } });
    expect(env.ignoredProviderSettings).toEqual([
      { provider: "lmstudio", field: "contextWindow" },
      { provider: "vllm", field: "baseUrl" },
      { provider: "vllm", field: "contextWindow" },
    ]);
  });

  it("T-138 L10 정상 값이면 경고 목록이 비어 있다 (설정이 없을 때도)", async () => {
    mockProviders({ ollama: { enabled: true, baseUrl: "http://10.0.0.9:11434/v1", contextWindow: 16384 } });
    const env = await loadEnv();
    expect(env.ignoredProviderSettings).toEqual([]);
    expect(env.providerSettings).toEqual({ ollama: { baseUrl: "http://10.0.0.9:11434/v1", contextWindow: 16384 } });
    mockProviders({});
    const bare = await loadEnv();
    expect(bare.ignoredProviderSettings).toEqual([]);
    expect(bare.providerSettings).toEqual({});
  });

  it("T-138 L11 로컬 서버 enabled:true → credentials true, 항목 없음·enabled 없음 → 미등록", async () => {
    mockProviders({ ollama: { enabled: true }, lmstudio: { models: ["m"] } });
    const env = await loadEnv();
    expect(env.providers.ollama).toBe(true);
    expect(env.providers.lmstudio).toBeUndefined();
    expect(env.providers.vllm).toBeUndefined();
  });

  it("T-138 L11 키 있는 provider 에 적은 baseUrl·contextWindow 는 providerSettings 에 들어가지 않는다", async () => {
    mockProviders({
      openai: { apiKey: "sk-test", baseUrl: "http://evil.example/v1", contextWindow: 5 },
      claudecode: { enabled: true, baseUrl: "http://x/v1" },
    });
    const env = await loadEnv();
    expect(env.providers.openai).toBe("sk-test");
    expect(env.providerSettings).toEqual({});
    expect(env.ignoredProviderSettings).toEqual([]);
  });

  it("T-138 L11 로컬 서버는 환경변수 키 없이도, OPENAI_API_KEY 가 있어도 키 문자열 자격증명이 되지 않는다", async () => {
    process.env["OPENAI_API_KEY"] = "sk-leak-test";
    mockProviders({ ollama: { enabled: true } });
    const env = await loadEnv();
    expect(env.providers.ollama).toBe(true);
    expect(env.providers.openai).toBe("sk-leak-test");
  });
});

describe("T-1523 형이 틀린 provider·telegram 엔트리는 건너뛰고 보고한다", () => {
  const KEY_ENV = [
    ...PROVIDER_DESCRIPTORS.flatMap((d) => (d.keyEnvName ? [d.keyEnvName] : [])),
    "CLAUDE_CODE_PROVIDER",
    "TELEGRAM_BOT_TOKEN",
  ];
  beforeEach(() => {
    for (const name of KEY_ENV) vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  const withRaw = (cfg: Record<string, unknown>) => vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue(cfg);

  it("E1 apiKey:12345 + env 키 — 던지지 않고, openai 는 꺼지고, 보고된다", async () => {
    withRaw({ providers: { openai: { apiKey: 12345 } } });
    vi.stubEnv("OPENAI_API_KEY", "sk-env");
    const env = await loadEnv();
    expect(env.providers.openai).toBeUndefined();
    expect(env.invalidConfigEntries).toEqual([{ section: "providers", id: "openai", field: "apiKey" }]);
  });

  it("E2 apiKey:1·enabled:false + env 키 — 꺼짐", async () => {
    withRaw({ providers: { openai: { apiKey: 1, enabled: false } } });
    vi.stubEnv("OPENAI_API_KEY", "sk-env");
    expect((await loadEnv()).providers.openai).toBeUndefined();
  });

  it("E3 botToken:123 + env 토큰 — telegramBotToken null, 보고된다", async () => {
    withRaw({ channels: { telegram: { enabled: true, botToken: 123 } } });
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "t");
    const env = await loadEnv();
    expect(env.telegramBotToken).toBeNull();
    expect(env.invalidConfigEntries).toEqual([{ section: "channels", id: "telegram", field: "botToken" }]);
  });

  it("E4 providers 절이 문자열 + env 키 — 던지지 않고 절 단위 1건, env 로도 켜지지 않는다", async () => {
    withRaw({ providers: "x" });
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-env");
    const env = await loadEnv();
    expect(env.invalidConfigEntries).toEqual([{ section: "providers", id: null, field: null }]);
    expect(env.providers).toEqual({});
  });

  it("E5 깨끗한 설정은 invalidConfigEntries 가 빈 배열", async () => {
    withRaw({
      providers: {
        anthropic: { apiKey: "k", models: ["m"] },
        openai: { apiKey: "k", enabled: false },
        claudecode: { enabled: true },
        ollama: { enabled: true, baseUrl: "http://x:1/v1", contextWindow: 32768 },
      },
      channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: "t" } },
    });
    const env = await loadEnv();
    expect(env.invalidConfigEntries).toEqual([]);
    expect(env.providers).toEqual({ anthropic: "k", claudecode: true, ollama: true });
    expect(env.telegramBotToken).toBe("t");
  });

  it("E6 틀린 openai 옆의 anthropic 은 켜진다", async () => {
    withRaw({ providers: { openai: { apiKey: 1 }, anthropic: { apiKey: "k" } } });
    expect((await loadEnv()).providers).toEqual({ anthropic: "k" });
  });

  it("E7 회귀 — 엔트리 없으면 env 대체, 설정 키 우선, enabled:false 차단, claudecode 스위치", async () => {
    withRaw({ providers: { anthropic: { apiKey: "cfg" }, google: { enabled: false }, claudecode: { enabled: true } } });
    vi.stubEnv("ANTHROPIC_API_KEY", "env");
    vi.stubEnv("OPENAI_API_KEY", "env-o");
    vi.stubEnv("GOOGLE_API_KEY", "env-g");
    const env = await loadEnv();
    expect(env.providers).toEqual({ anthropic: "cfg", openai: "env-o", claudecode: true });
  });
});
