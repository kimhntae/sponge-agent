import { describe, it, expect } from "vitest";
import { checkConfigSecrets } from "../../../src/core/security/config-audit.js";
import { securityAuditText } from "../../../src/core/security/security-audit-text.js";

describe("checkConfigSecrets", () => {
  it("빈 config → 빈 배열 반환", () => {
    expect(checkConfigSecrets({}, "/path/config.json", "en", false)).toEqual([]);
  });

  it("평문 Anthropic API 키 탐지 → warning finding 1개 (나만 읽는 파일)", () => {
    const config = { apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" };
    const findings = checkConfigSecrets(config, "/path/config.json", "en", false);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.severity).toBe("warning");
    expect(findings[0]!.checkId).toBe("config.plain-secret");
    expect(findings[0]!.path).toBe("/path/config.json");
  });

  it("시크릿 값 자체는 message에 미포함", () => {
    const secret = "sk-ant-api03-abcdefghijklmnopqrstu";
    const findings = checkConfigSecrets({ key: secret }, "/cfg", "en", false);
    expect(findings[0]!.message).not.toContain(secret);
  });

  it("중첩 객체 내 시크릿 탐지", () => {
    const config = { providers: { anthropic: { apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" } } };
    const findings = checkConfigSecrets(config, "/cfg", "en", false);
    expect(findings.length).toBeGreaterThan(0);
  });

  it("숫자·boolean 값은 탐지 없음", () => {
    const config: Record<string, unknown> = { port: 3000, enabled: true };
    expect(checkConfigSecrets(config, "/cfg", "en", false)).toEqual([]);
  });

  it("시크릿 없는 일반 문자열 config → 빈 배열", () => {
    const config: Record<string, unknown> = { model: "claude-sonnet-5", historyLimit: 20 };
    expect(checkConfigSecrets(config, "/cfg", "en", false)).toEqual([]);
  });
});

describe("T-130 config-audit 안내", () => {
  const remediation = (value: string): string => checkConfigSecrets({ key: value }, "/cfg", "en", false)[0]!.remediation as string;

  it("C-15 어느 키든 env 이름 없이 설정 파일을 가리킨다 (T-2338)", () => {
    for (const key of ["sk-ant-api03-abcdefghijklmnopqrstu", "sk-abcdefghijklmnopqrst", `AIza${"a".repeat(35)}`, "AKIAIOSFODNN7EXAMPLE"]) {
      expect(remediation(key)).not.toMatch(/[A-Z]+_API_KEY/);
      expect(remediation(key)).toContain("/cfg");
    }
  });
});

describe("T-137 config-audit 안내 (P7)", () => {
  const remediation = (value: string): string => checkConfigSecrets({ key: value }, "/cfg", "en", false)[0]!.remediation as string;
  const alnum = (n: number) => "aB3dE5fG7h".repeat(Math.ceil(n / 10)).slice(0, n);

  it("P7 새 업체 키도 같은 안내를 받는다 (T-2338)", () => {
    const [openrouter, groq, fireworks] = [`sk-or-v1-${alnum(64)}`, `gsk_${alnum(52)}`, `fw_${alnum(24)}`].map(remediation);
    expect(openrouter).not.toMatch(/[A-Z]+_API_KEY/);
    expect([groq, fireworks]).toEqual([openrouter, openrouter]);
  });
});

// T-1555 — the plain-secret finding is worded in the configured language.
describe("T-1555 checkConfigSecrets 문구가 설정 언어를 따른다", () => {
  const PROVIDER = "sk-ant-api03-abcdefghijklmnopqrstu";
  const GENERIC = "AKIAIOSFODNN7EXAMPLE";
  const C1 = { apiKey: PROVIDER };
  const C2 = { a: { b: GENERIC } };
  const PATH = "/cfg/sponge.config.json";
  const HANGUL = /[가-힣]/;

  it("T-1555 SA-1 en 문장을 글자까지 본다", () => {
    expect(checkConfigSecrets(C1, PATH, "en", false)).toEqual([
      {
        checkId: "config.plain-secret",
        severity: "warning",
        message: "Plain-text credential (anthropic_api_key) detected in config",
        path: PATH,
        remediation: "Running `sponge setup` again moves provider, Telegram and search keys to the secret store and removes them from the config file. Until then, and for any other value, keep /cfg/sponge.config.json readable only by you (mode 600), and leave it out of backups and anything you share.",
      },
    ]);
    const generic = checkConfigSecrets(C2, PATH, "en", false)[0]!;
    expect(generic.message).toBe("Plain-text credential (aws_access_key) detected in config");
    expect(generic.remediation).toBe("Running `sponge setup` again moves provider, Telegram and search keys to the secret store and removes them from the config file. Until then, and for any other value, keep /cfg/sponge.config.json readable only by you (mode 600), and leave it out of backups and anything you share.");
  });

  it("T-1555 SA-2 ko 는 message·remediation 이 en 과 다르고 한글이다", () => {
    for (const config of [C1, C2]) {
      const en = checkConfigSecrets(config, PATH, "en", false)[0]!;
      const ko = checkConfigSecrets(config, PATH, "ko", false)[0]!;
      expect(ko.message).not.toBe(en.message);
      expect(ko.message).toMatch(HANGUL);
      expect(ko.remediation).not.toBe(en.remediation);
      expect(ko.remediation).toMatch(HANGUL);
    }
  });

  it("T-1555 SA-3 패턴 이름·설정 경로가 두 언어 모두 채워진다", () => {
    for (const locale of ["ko", "en"] as const) {
      const provider = checkConfigSecrets(C1, PATH, locale, false)[0]!;
      const generic = checkConfigSecrets(C2, PATH, locale, false)[0]!;
      expect(JSON.stringify([provider, generic])).not.toContain("{{");
      expect(provider.message).toContain("anthropic_api_key");
      expect(generic.message).toContain("aws_access_key");
      expect(provider.remediation).toContain(PATH);
      expect(generic.remediation).toContain(PATH);
    }
  });

  it("T-1555 SA-4 checkId·severity·path 는 언어와 무관하고, 범용 키에는 env 이름이 없다", () => {
    for (const config of [C1, C2]) {
      const pick = (locale: "ko" | "en") =>
        checkConfigSecrets(config, PATH, locale, false).map((f) => [f.checkId, f.severity, f.path]);
      expect(pick("ko")).toEqual(pick("en"));
    }
    for (const locale of ["ko", "en"] as const) {
      expect(checkConfigSecrets(C2, PATH, locale, false)[0]!.remediation).not.toMatch(/[A-Z]+_API_KEY/);
    }
  });

  it("T-1555 SA-5 두 언어 모두 원시 비밀 값을 담지 않는다", () => {
    for (const locale of ["ko", "en"] as const) {
      for (const [config, secret] of [[C1, PROVIDER], [C2, GENERIC]] as const) {
        const f = checkConfigSecrets(config, PATH, locale, false)[0]!;
        expect(f.message).not.toContain(secret);
        expect(f.remediation).not.toContain(secret);
      }
    }
  });
});

describe("T-2264 설정에 적힌 봇 토큰 (TG-6)", () => {
  it("TG-6 평문 비밀로 알리고 토큰·provider env 이름은 적지 않는다", () => {
    const token = `123456789:${"aB3-x_9Z".repeat(5).slice(0, 35)}`;
    const findings = checkConfigSecrets({ channels: { telegram: { botToken: token } } }, "/cfg", "en", false);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ checkId: "config.plain-secret", severity: "warning" });
    expect(findings[0]!.message).toContain("telegram_bot_token");
    expect(findings[0]!.remediation).not.toMatch(/[A-Z]+_API_KEY/);
    expect(JSON.stringify(findings)).not.toContain(token);
  });
});

// T-2279·T-2329 — the config file is where setup puts keys and the bot token, so in a file only the user can read they are
// warnings. Since T-2338 the advice is the same for both.
describe("T-2279 봇 토큰의 안내와 등급", () => {
  const TOKEN = `123456789:${"aB3-x_9Z".repeat(5).slice(0, 35)}`;
  const ANTHROPIC = "sk-ant-api03-abcdefghijklmnopqrstu";
  const AWS = "AKIAIOSFODNN7EXAMPLE";
  const PATH = "/cfg/sponge.config.json";
  const TELEGRAM = { channels: { telegram: { enabled: true, botToken: TOKEN } } };
  const PROVIDERS = { providers: { anthropic: { apiKey: ANTHROPIC } } };

  it("BT-1 checkId·등급·경로는 두 언어에서 같고 토큰 값이 없다", () => {
    for (const locale of ["ko", "en"] as const) {
      const findings = checkConfigSecrets(TELEGRAM, PATH, locale, false);
      expect(findings.map((f) => [f.checkId, f.severity, f.path])).toEqual([["config.plain-secret", "warning", PATH]]);
      expect(JSON.stringify(findings)).not.toContain(TOKEN);
    }
  });

  it.each([ANTHROPIC, AWS])("BT-2 다른 키(%s)도 경고이고 봇 토큰 안내가 없다", (key) => {
    const findings = checkConfigSecrets({ key }, PATH, "en", false);
    expect(findings.map((f) => f.severity)).toEqual(["warning"]);
    expect(findings[0]!.remediation).not.toContain("TELEGRAM_BOT_TOKEN");
  });

  it.each([
    ["토큰이 먼저", { ...TELEGRAM, ...PROVIDERS }],
    ["키가 먼저", { ...PROVIDERS, ...TELEGRAM }],
  ])("BT-3 토큰 칸과 키 칸이 함께면 둘 다 경고다 (%s)", (_name, config) => {
    const findings = checkConfigSecrets(config, PATH, "en", false);
    expect(findings.map((f) => f.severity)).toEqual(["warning", "warning"]);
    const named = (name: string) => findings.filter((f) => f.message.includes(name));
    expect(named("anthropic_api_key")).toHaveLength(1);
    expect(named("telegram_bot_token")).toHaveLength(1);
  });

  it.each([
    ["토큰이 앞", `${TOKEN} ${AWS}`],
    ["토큰이 뒤", `${AWS} ${TOKEN}`],
  ])("BT-4 값 하나에 토큰과 키가 함께면 경고 하나다 (%s)", (_name, value) => {
    expect(checkConfigSecrets({ value }, PATH, "en", false).map((f) => f.severity)).toEqual(["warning"]);
  });

  it.each(["ko", "en"] as const)("BT-5 %s 안내는 공급자 키의 것과 같다 (T-2338)", (locale) => {
    const remediation = checkConfigSecrets(TELEGRAM, PATH, locale, false)[0]!.remediation!;
    expect(remediation).toBe(checkConfigSecrets(PROVIDERS, PATH, locale, false)[0]!.remediation);
    expect(remediation).toContain(PATH);
    expect(remediation).not.toMatch(/[{}]/);
    expect(/[가-힣]/.test(remediation)).toBe(locale === "ko");
  });
});

describe("checkConfigSecrets — 긴 값 (T-2301)", () => {
  it("A1 값의 1만 자 뒤에 있는 키도 알린다", () => {
    const key = "sk" + "-" + "a".repeat(24);
    const findings = checkConfigSecrets({ note: `${"x".repeat(11_799)} ${key}`.padEnd(12_000, " ") }, "/cfg", "en", false);
    expect(findings).toEqual([expect.objectContaining({ checkId: "config.plain-secret", severity: "warning" })]);
    expect(findings[0]!.message).not.toContain(key);
  });

  it("A2 키 없는 긴 값은 알리지 않는다", () => {
    expect(checkConfigSecrets({ note: "평범한 설정 글입니다. ".repeat(2_500) }, "/cfg", "en", false)).toEqual([]);
  });
});

// T-2330 — a key is called by the field it is in.
describe("T-2330 공급자 이름", () => {
  const PATH = "/cfg/sponge.config.json";
  const LOCALES = ["ko", "en"] as const;
  const alnum = (seed: string, n: number) => seed.repeat(Math.ceil(n / seed.length)).slice(0, n);
  const sk = (seed: string) => ["sk", alnum(seed, 32)].join("-");
  const SK = sk("aB3dE5fG7h");
  const PROJ = ["sk", "proj", alnum("aB3dE5fG7h", 48)].join("-");
  const ANT = "sk-ant-api03-abcdefghijklmnopqrstu";
  const AWS = "AKIAIOSFODNN7EXAMPLE";
  const field = (id: string, apiKey: unknown) => ({ providers: { [id]: { apiKey } } });

  type Named = readonly [title: string, config: Record<string, unknown>, name: string];
  const NAMED: readonly Named[] = [
    ["WG-3 deepseek 칸", field("deepseek", SK), "deepseek_api_key"],
    ["WG-4 kimi-coding 칸", field("kimi-coding", SK), "kimi_api_key"],
    ["WG-5 openai 칸", field("openai", SK), "openai_api_key"],
    ["WG-5 openai 칸의 sk-proj-", field("openai", PROJ), "openai_api_key"],
    ["WG-6 칸 밖 key", { key: SK }, "api_key"],
    ["WG-6 칸 밖 apiKey", { apiKey: SK }, "api_key"],
    ["WG-6 칸 밖 sk-proj-", { key: PROJ }, "api_key"],
    ["WG-7 모르는 공급자", field("acme", SK), "api_key"],
    ["WG-7 대소문자가 다른 공급자", field("OpenAI", SK), "api_key"],
    ["WG-7 constructor", field("constructor", SK), "api_key"],
    ["WG-8 키 없는 공급자 ollama", field("ollama", SK), "api_key"],
    ["WG-8 키 없는 공급자 claudecode", field("claudecode", SK), "api_key"],
    ["WG-9 baseUrl", { providers: { deepseek: { baseUrl: `https://x.test/?k=${SK}` } } }, "api_key"],
    ["WG-9 더 깊은 칸", { providers: { deepseek: { extra: { apiKey: SK } } } }, "api_key"],
    ["WG-9 다른 자리의 providers", { other: field("deepseek", SK) }, "api_key"],
    ["WG-9 점이 든 최상위 이름", { "providers.deepseek.apiKey": SK }, "api_key"],
    ["WG-9 배열 속 값", field("deepseek", [SK]), "api_key"],
    ["WG-10 칸 밖의 한 업체 모양", { key: ANT }, "anthropic_api_key"],
    ["WG-10 모르는 칸의 한 업체 모양", field("acme", ANT), "anthropic_api_key"],
    ["WG-10 baseUrl 의 한 업체 모양", { providers: { deepseek: { baseUrl: `https://x.test/?k=${ANT}` } } }, "anthropic_api_key"],
    ["WG-11 공급자 키가 아닌 모양", field("deepseek", AWS), "aws_access_key"],
  ];

  it.each(NAMED)("%s — 이름이 맞고 등급·값은 그대로다 (WG-12·WG-14)", (_title, config, name) => {
    for (const locale of LOCALES) {
      const findings = checkConfigSecrets(config, PATH, locale, false);
      const printed = JSON.stringify(findings);
      for (const secret of [SK, PROJ, ANT, AWS]) expect(printed.includes(secret)).toBe(false);
      expect(findings.map((f) => [f.checkId, f.severity, f.path])).toEqual([["config.plain-secret", "warning", PATH]]);
      expect(findings[0]!.message).toContain(`(${name})`);
      expect(findings[0]!.remediation).toContain(PATH);
      expect(printed).not.toMatch(/null|undefined/);
      if (name !== "openai_api_key") expect(printed).not.toMatch(/openai/i);
    }
  });

  it("WG-13 발견은 문자열 값마다 하나이고 이름은 칸마다 다르다", () => {
    const names = (config: Record<string, unknown>) =>
      checkConfigSecrets(config, PATH, "en", false).map((f) => [f.severity, /\((\w+)\)/.exec(f.message)?.[1]]);
    const [a, b, c] = [sk("aB3dE5fG7h"), sk("cD4eF6gH8j"), sk("eF5gH7jK9m")];
    expect(names({ providers: { deepseek: { apiKey: a }, "kimi-coding": { apiKey: b }, openai: { apiKey: c } } })).toEqual([
      ["warning", "deepseek_api_key"],
      ["warning", "kimi_api_key"],
      ["warning", "openai_api_key"],
    ]);
    expect(names({ a, b, c })).toHaveLength(3);
    expect(names({ providers: { deepseek: { apiKey: a }, openai: { apiKey: a } } })).toEqual([
      ["warning", "deepseek_api_key"],
      ["warning", "openai_api_key"],
    ]);
    expect(names({ a, b: a })).toHaveLength(2);
  });
});

// T-2329 — one question decides the severity: can someone else reach the config file now.
describe("T-2329 등급과 안내는 설정 파일에 남이 닿는지로만 정한다", () => {
  const PATH = "/cfg/sponge.config.json";
  const TOKEN = `123456789:${"aB3-x_9Z".repeat(5).slice(0, 35)}`;
  const ANT = "sk-ant-api03-abcdefghijklmnopqrstu";
  const AWS = "AKIAIOSFODNN7EXAMPLE";
  const SK = ["sk", "aB3dE5fG7h".repeat(4).slice(0, 32)].join("-");
  const CONFIGS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["Anthropic 키", { key: ANT }],
    ["칸 이름으로 부르는 키", { providers: { deepseek: { apiKey: SK } } }],
    ["AWS 모양", { key: AWS }],
    ["봇 토큰", { channels: { telegram: { enabled: true, botToken: TOKEN } } }],
    ["값 하나에 토큰과 키", { key: `${TOKEN} ${AWS}` }],
  ];

  it.each(CONFIGS)("S1·S2 %s — 나만 읽으면 경고, 열려 있으면 심각이고 안내만 달라진다", (_name, config) => {
    for (const locale of ["ko", "en"] as const) {
      const closed = checkConfigSecrets(config, PATH, locale, false);
      const open = checkConfigSecrets(config, PATH, locale, true);
      expect(closed.map((f) => f.severity)).toEqual(["warning"]);
      expect(open.map((f) => f.severity)).toEqual(["critical"]);
      const rest = (findings: typeof open) => findings.map((f) => ({ ...f, severity: "", remediation: "" }));
      expect(rest(open)).toEqual(rest(closed));
      expect(open[0]!.remediation).not.toBe(closed[0]!.remediation);
      const printed = JSON.stringify([closed, open]);
      for (const secret of [TOKEN, ANT, AWS, SK]) expect(printed.includes(secret)).toBe(false);
      expect(printed).not.toContain("TELEGRAM_BOT_TOKEN");
    }
  });

  // T-2338 — what the advice says. T-2433: `sponge setup` moves the keys; env vars are never the advice.
  describe("T-2338 안내", () => {
    const advice = (locale: "ko" | "en", exposed: boolean): string[] => {
      const all = CONFIGS.map(([, config]) => checkConfigSecrets(config, PATH, locale, exposed)[0]!.remediation!);
      expect(new Set(all).size).toBe(1);
      for (const secret of [TOKEN, ANT, AWS, SK]) expect(all[0]!.includes(secret)).toBe(false);
      expect(all[0]).not.toMatch(/[A-Z]+_API_KEY|TELEGRAM_BOT_TOKEN|환경 ?변수|environment variable|[{}]|undefined/i);
      return all;
    };

    it.each(["ko", "en"] as const)("SA-01·SA-03 %s 나만 읽는 파일 — 어느 비밀이든 파일을 600 으로 두라고 한다", (locale) => {
      const [sentence] = advice(locale, false);
      expect(sentence).toBe(securityAuditText(locale).plainSecretFix(PATH, false));
      expect(sentence).toContain(PATH);
      expect(sentence).toContain("600");
      expect(sentence).toMatch(locale === "ko" ? /백업/ : /backup/);
    });

    it.each([
      ["ko", "다시 발급"],
      ["en", "issue a new key"],
    ] as const)("SA-02·SA-03 %s 열린 파일 — 먼저 chmod 600, 그다음 다시 발급", (locale, reissue) => {
      const [sentence] = advice(locale, true);
      expect(sentence).toBe(securityAuditText(locale).plainSecretFix(PATH, true));
      const chmod = sentence!.indexOf(`chmod 600 ${PATH}`);
      expect(chmod).toBeGreaterThanOrEqual(0);
      expect(sentence!.indexOf(reissue)).toBeGreaterThan(chmod);
    });
  });
});

// T-2329 S3 (compile-only, never called): `pnpm typecheck` fails if a call that leaves out the exposure starts to compile.
export const configSecretsWithoutExposure = () =>
  // @ts-expect-error whether other users can reach the file is required
  checkConfigSecrets({}, "/cfg", "en");
