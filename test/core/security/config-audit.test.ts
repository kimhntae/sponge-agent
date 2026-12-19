import { describe, it, expect } from "vitest";
import { checkConfigSecrets } from "../../../src/core/security/config-audit.js";

describe("checkConfigSecrets", () => {
  it("빈 config → 빈 배열 반환", () => {
    expect(checkConfigSecrets({}, "/path/config.json", "en")).toEqual([]);
  });

  it("평문 Anthropic API 키 탐지 → critical finding 1개", () => {
    const config = { apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" };
    const findings = checkConfigSecrets(config, "/path/config.json", "en");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.severity).toBe("critical");
    expect(findings[0]!.checkId).toBe("config.plain-secret");
    expect(findings[0]!.path).toBe("/path/config.json");
  });

  it("시크릿 값 자체는 message에 미포함", () => {
    const secret = "sk-ant-api03-abcdefghijklmnopqrstu";
    const findings = checkConfigSecrets({ key: secret }, "/cfg", "en");
    expect(findings[0]!.message).not.toContain(secret);
  });

  it("중첩 객체 내 시크릿 탐지", () => {
    const config = { providers: { anthropic: { apiKey: "sk-ant-api03-abcdefghijklmnopqrstu" } } };
    const findings = checkConfigSecrets(config, "/cfg", "en");
    expect(findings.length).toBeGreaterThan(0);
  });

  it("숫자·boolean 값은 탐지 없음", () => {
    const config: Record<string, unknown> = { port: 3000, enabled: true };
    expect(checkConfigSecrets(config, "/cfg", "en")).toEqual([]);
  });

  it("시크릿 없는 일반 문자열 config → 빈 배열", () => {
    const config: Record<string, unknown> = { model: "claude-sonnet-5", historyLimit: 20 };
    expect(checkConfigSecrets(config, "/cfg", "en")).toEqual([]);
  });
});

describe("T-130 config-audit 안내", () => {
  const remediation = (value: string): string => checkConfigSecrets({ key: value }, "/cfg", "en")[0]!.remediation as string;

  it("C-15 provider 키는 그 키의 env 이름을, 범용 키는 env 이름 없는 문장을 안내한다", () => {
    expect(remediation("sk-ant-api03-abcdefghijklmnopqrstu")).toContain("ANTHROPIC_API_KEY");
    expect(remediation("sk-abcdefghijklmnopqrst")).toContain("OPENAI_API_KEY");
    expect(remediation(`AIza${"a".repeat(35)}`)).toContain("GOOGLE_API_KEY");
    const generic = remediation("AKIAIOSFODNN7EXAMPLE");
    expect(generic).not.toMatch(/[A-Z]+_API_KEY/);
    expect(generic).toContain("/cfg");
  });
});

describe("T-137 config-audit 안내 (P7)", () => {
  const remediation = (value: string): string => checkConfigSecrets({ key: value }, "/cfg", "en")[0]!.remediation as string;
  const alnum = (n: number) => "aB3dE5fG7h".repeat(Math.ceil(n / 10)).slice(0, n);

  it("P7 새 업체 키는 각자의 env 이름을 안내한다", () => {
    expect(remediation(`sk-or-v1-${alnum(64)}`)).toContain("OPENROUTER_API_KEY");
    expect(remediation(`gsk_${alnum(52)}`)).toContain("GROQ_API_KEY");
    expect(remediation(`fw_${alnum(24)}`)).toContain("FIREWORKS_API_KEY");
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

  it("T-1555 SA-1 en 문장은 바뀌기 전과 글자까지 같다", () => {
    expect(checkConfigSecrets(C1, PATH, "en")).toEqual([
      {
        checkId: "config.plain-secret",
        severity: "critical",
        message: "Plain-text credential (anthropic_api_key) detected in config",
        path: PATH,
        remediation: "Move the secret to an environment variable (e.g. ANTHROPIC_API_KEY) and remove it from /cfg/sponge.config.json",
      },
    ]);
    const generic = checkConfigSecrets(C2, PATH, "en")[0]!;
    expect(generic.message).toBe("Plain-text credential (aws_access_key) detected in config");
    expect(generic.remediation).toBe("Move the secret to an environment variable and remove it from /cfg/sponge.config.json");
  });

  it("T-1555 SA-2 ko 는 message·remediation 이 en 과 다르고 한글이다", () => {
    for (const config of [C1, C2]) {
      const en = checkConfigSecrets(config, PATH, "en")[0]!;
      const ko = checkConfigSecrets(config, PATH, "ko")[0]!;
      expect(ko.message).not.toBe(en.message);
      expect(ko.message).toMatch(HANGUL);
      expect(ko.remediation).not.toBe(en.remediation);
      expect(ko.remediation).toMatch(HANGUL);
    }
  });

  it("T-1555 SA-3 패턴 이름·env 이름·설정 경로가 두 언어 모두 채워진다", () => {
    for (const locale of ["ko", "en"] as const) {
      const provider = checkConfigSecrets(C1, PATH, locale)[0]!;
      const generic = checkConfigSecrets(C2, PATH, locale)[0]!;
      expect(JSON.stringify([provider, generic])).not.toContain("{{");
      expect(provider.message).toContain("anthropic_api_key");
      expect(generic.message).toContain("aws_access_key");
      expect(provider.remediation).toContain("ANTHROPIC_API_KEY");
      expect(provider.remediation).toContain(PATH);
      expect(generic.remediation).toContain(PATH);
    }
  });

  it("T-1555 SA-4 checkId·severity·path 는 언어와 무관하고, 범용 키에는 env 이름이 없다", () => {
    for (const config of [C1, C2]) {
      const pick = (locale: "ko" | "en") =>
        checkConfigSecrets(config, PATH, locale).map((f) => [f.checkId, f.severity, f.path]);
      expect(pick("ko")).toEqual(pick("en"));
    }
    for (const locale of ["ko", "en"] as const) {
      expect(checkConfigSecrets(C2, PATH, locale)[0]!.remediation).not.toMatch(/[A-Z]+_API_KEY/);
    }
  });

  it("T-1555 SA-5 두 언어 모두 원시 비밀 값을 담지 않는다", () => {
    for (const locale of ["ko", "en"] as const) {
      for (const [config, secret] of [[C1, PROVIDER], [C2, GENERIC]] as const) {
        const f = checkConfigSecrets(config, PATH, locale)[0]!;
        expect(f.message).not.toContain(secret);
        expect(f.remediation).not.toContain(secret);
      }
    }
  });
});
