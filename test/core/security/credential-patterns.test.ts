import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { GENERIC_CREDENTIAL_PATTERNS, scanForCredentials, CREDENTIAL_PATTERNS, maskCredentials, credentialScanCarry, CREDENTIAL_CARRY_LENGTH } from "../../../src/core/security/credential-patterns.js";
import { startCpuTimer } from "../../helpers/cpu-time.js";

describe("자격증명 스캔", () => {
  it("깨끗한 텍스트 → undefined 반환", () => {
    expect(scanForCredentials("hello world, no secrets here")).toBeUndefined();
  });

  it("sk-ant- 접두사 감지 → anthropic_api_key", () => {
    expect(scanForCredentials("key=sk-ant-api03-abcdefghijklmnopqrstu")).toBe("anthropic_api_key");
  });

  it("sk-<20자> 감지 → openai_api_key", () => {
    expect(scanForCredentials("Authorization: sk-abcdefghijklmnopqrst")).toBe("openai_api_key");
  });

  it("AKIA<16자> 감지 → aws_access_key", () => {
    expect(scanForCredentials("access key: AKIAIOSFODNN7EXAMPLE")).toBe("aws_access_key");
  });

  it("Bearer <20자> 감지 → bearer_token", () => {
    expect(scanForCredentials("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9")).toBe("bearer_token");
  });

  it("GitHub 토큰 감지 (WARN-S2)", () => {
    expect(scanForCredentials("token ghp_" + "a".repeat(36))).toBe("github_token");
    expect(scanForCredentials("github_pat_" + "A1b2".repeat(8))).toBe("github_token");
  });

  it("Google API key 감지 (WARN-S2)", () => {
    expect(scanForCredentials("key=AIza" + "aB3".repeat(12))).toBe("google_api_key");
  });

  it("Slack / GitLab 토큰 감지 (WARN-S2)", () => {
    expect(scanForCredentials("xoxb-1234567890-abcdefghijk")).toBe("slack_token");
    expect(scanForCredentials("glpat-abcdefghij1234567890")).toBe("gitlab_token");
  });

  it("PEM 개인키 블록 감지 (WARN-S2)", () => {
    expect(scanForCredentials("-----BEGIN RSA PRIVATE KEY-----\nMIIE...")).toBe("private_key");
    expect(scanForCredentials("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe("private_key");
  });

  it("여러 패턴 일치 시 첫 번째 패턴 이름 반환", () => {
    // anthropic_api_key pattern comes first in the list
    const text = "sk-ant-api03-abcdefghijklmnopqrstu and AKIAIOSFODNN7EXAMPLE";
    expect(scanForCredentials(text)).toBe("anthropic_api_key");
  });

  it("sk- 뒤 20자 미만 → undefined (너무 짧음)", () => {
    expect(scanForCredentials("token sk-short123")).toBeUndefined();
  });

  it("10,000자 초과 텍스트 앞부분 스캔 — 앞 9000자에 자격증명 → 감지", () => {
    const prefix = "a".repeat(8_990);
    const text = prefix + "sk-ant-api03-abcdefghijklmnopqrstu" + "b".repeat(5_000);
    expect(scanForCredentials(text)).toBe("anthropic_api_key");
  });

  it("10,000자 뒤도 본다 — 10,001번째 자격증명 → 감지 (T-2301)", () => {
    const prefix = "a".repeat(10_001);
    const text = prefix + "sk-ant-api03-abcdefghijklmnopqrstu";
    expect(scanForCredentials(text)).toBe("anthropic_api_key");
  });
});

describe("CREDENTIAL_PATTERNS 상수", () => {
  it("정확히 13개 항목 (기존 9개 + T-137 업체 3개 + T-2264 봇 토큰)", () => {
    expect(CREDENTIAL_PATTERNS).toHaveLength(13);
  });

  it("모든 패턴은 비전역 RegExp (g 플래그 없음 — 반복 .test() 안전)", () => {
    for (const { pattern } of CREDENTIAL_PATTERNS) {
      expect(pattern.flags).not.toContain("g");
    }
  });
});

// ---------------------------------------------------------------------------
// maskCredentials — 툴 결과에서 자격증명을 지우고 계속 진행하기 위한 치환 함수.
//
// `scanForCredentials`(탐지 후 throw용)와 의미가 다르다. 두 함수가 같은
// CREDENTIAL_PATTERNS를 공유하므로 목록이 갈리지 않는다.
// ---------------------------------------------------------------------------
describe("maskCredentials", () => {
  it("자격증명이 없으면 원문 그대로, patterns는 빈 배열", () => {
    const r = maskCredentials("완전히 평범한 툴 결과입니다");
    expect(r.masked).toBe("완전히 평범한 툴 결과입니다");
    expect(r.patterns).toEqual([]);
    expect(r.count).toBe(0);
  });

  it("패턴명을 붙여 치환한다", () => {
    const r = maskCredentials("key=AKIAIOSFODNN7EXAMPLE 끝");
    expect(r.masked).toBe("key=[REDACTED:aws_access_key] 끝");
    expect(r.patterns).toEqual(["aws_access_key"]);
    expect(r.count).toBe(1);
  });

  // G2 — `g` 플래그가 없는 공유 정규식을 그냥 replace에 쓰면 첫 매칭만 지워진다.
  it("같은 종류가 여러 개면 전부 치환한다", () => {
    const r = maskCredentials("A AKIAIOSFODNN7EXAMPLE B AKIA1234567890ABCDEF C");
    expect(r.masked).not.toContain("AKIA");
    expect(r.count).toBe(2);
    expect(r.patterns).toEqual(["aws_access_key"]);
  });

  it("서로 다른 종류가 섞여 있어도 전부 치환한다", () => {
    const r = maskCredentials(
      "aws=AKIAIOSFODNN7EXAMPLE gh=ghp_abcdefghijklmnopqrstuvwxyz012345",
    );
    expect(r.masked).toContain("[REDACTED:aws_access_key]");
    expect(r.masked).toContain("[REDACTED:github_token]");
    expect(r.patterns).toHaveLength(2);
    expect(r.count).toBe(2);
  });

  // G3 — 자격증명 외의 내용은 그대로 남아야 한다. 토큰을 받아 쓰는 스킬이 깨지면 안 된다.
  it("자격증명 외의 내용은 보존한다", () => {
    const r = maskCredentials('{"token":"ghp_abcdefghijklmnopqrstuvwxyz012345","expires_in":3600}');
    expect(r.masked).toContain('"expires_in":3600');
    expect(r.masked).not.toContain("ghp_");
  });

  it("PEM 개인키 블록 헤더를 치환한다", () => {
    const r = maskCredentials("-----BEGIN RSA PRIVATE KEY-----\nMIIE...");
    expect(r.masked).toContain("[REDACTED:private_key]");
  });

  // ★ 공유 정규식에 `g`를 붙였다면 lastIndex가 남아 scanForCredentials가 호출마다
  // 다른 답을 낸다. 이 테스트가 그 회귀를 고정한다.
  it("공유 정규식 상태를 오염시키지 않는다 (scanForCredentials 반복 호출 안정)", () => {
    const text = "AKIAIOSFODNN7EXAMPLE AKIA1234567890ABCDEF";
    maskCredentials(text);
    maskCredentials(text);
    expect(scanForCredentials(text)).toBe("aws_access_key");
    expect(scanForCredentials(text)).toBe("aws_access_key");
    expect(scanForCredentials(text)).toBe("aws_access_key");
  });

  // 탐지처럼 마스킹도 전체를 본다(그래야 뒤쪽이 안 샌다).
  it("10k 뒤의 자격증명도 치환한다", () => {
    const text = `${"x".repeat(20_000)} AKIAIOSFODNN7EXAMPLE`;
    const r = maskCredentials(text);
    expect(r.masked).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(r.count).toBe(1);
  });
});

describe("T-130 자격증명 패턴 (보안 회귀)", () => {
  const baseline = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../../fixtures/provider-layer-baseline.json"), "utf8"),
  ) as { credentialPatterns: { name: string; source: string; flags: string }[] };
  const shape = (p: { name: string; pattern: RegExp }) => ({ name: p.name, source: p.pattern.source, flags: p.pattern.flags });
  const providerNames = ["anthropic_api_key", "openai_api_key", "google_api_key"];
  const vendorNames = ["openrouter_api_key", "groq_api_key", "fireworks_api_key"];

  it("C-13 provider 키 샘플이 각 이름으로 탐지된다", () => {
    expect(scanForCredentials("sk-ant-api03-abcdefghijklmnopqrstu")).toBe("anthropic_api_key");
    expect(scanForCredentials("sk-abcdefghijklmnopqrst")).toBe("openai_api_key");
    expect(scanForCredentials(`AIza${"a".repeat(35)}`)).toBe("google_api_key");
  });

  it("C-14 범용 분리: provider 이름 3개 없음, 나머지 6개가 기준값 상대 순서, 그 뒤에 봇 토큰(T-2264), 전체 = provider 3 + 업체 3 + 범용", () => {
    for (const name of providerNames) expect(GENERIC_CREDENTIAL_PATTERNS.map((p) => p.name)).not.toContain(name);
    const rest = baseline.credentialPatterns.filter((b) => !providerNames.includes(b.name));
    expect(rest).toHaveLength(6);
    expect(GENERIC_CREDENTIAL_PATTERNS.map(shape).slice(0, 6)).toEqual(rest);
    expect(GENERIC_CREDENTIAL_PATTERNS.slice(6).map((p) => p.name)).toEqual(["telegram_bot_token"]);
    expect(CREDENTIAL_PATTERNS.map((p) => p.name)).toEqual([
      ...providerNames,
      ...vendorNames,
      ...rest.map((r) => r.name),
      "telegram_bot_token",
    ]);
    for (const name of vendorNames) expect(GENERIC_CREDENTIAL_PATTERNS.map((p) => p.name)).not.toContain(name);
  });
});

describe("T-137 업체 키 패턴 (P1–P6)", () => {
  const alnum = (n: number) => "aB3dE5fG7h".repeat(Math.ceil(n / 10)).slice(0, n);

  it("P1 openrouter 키는 openrouter_api_key 로만 잡힌다 (openai_api_key 아님)", () => {
    const key = `sk-or-v1-${alnum(64)}`;
    expect(scanForCredentials(key)).toBe("openrouter_api_key");
    expect(maskCredentials(key).patterns).toEqual(["openrouter_api_key"]);
  });

  it("P2 groq 키", () => {
    expect(scanForCredentials(`gsk_${alnum(52)}`)).toBe("groq_api_key");
  });

  it("P3 fireworks 키", () => {
    expect(scanForCredentials(`fw_${alnum(24)}`)).toBe("fireworks_api_key");
  });

  it("P4 DeepSeek 모양 sk- 키는 기존대로 openai_api_key", () => {
    expect(scanForCredentials(`sk-${alnum(32)}`)).toBe("openai_api_key");
  });

  it("P6 오탐: fw_config, gsk_ 뒤 19자, 40자 hex 커밋 해시는 잡지 않는다", () => {
    expect(scanForCredentials("import fw_config from './x'")).toBeUndefined();
    expect(scanForCredentials(`gsk_${alnum(19)}`)).toBeUndefined();
    expect(scanForCredentials("commit 3f786850e387550fdab836ed7e6dc881de23001b")).toBeUndefined();
  });
});

describe("openai 키의 지금 형식 (K1–K11)", () => {
  // 전부 지어낸 글자다. 비밀 검사에 걸리지 않게 키 모양은 조각을 이어 만든다.
  const SK = "sk" + "-";
  const TASK = "ta" + SK;
  const PREFIXES = ["proj", "svcacct", "admin"] as const;
  const MARK = "[REDACTED:openai_api_key]";
  const body = (n: number) => "aB3-x_9Z".repeat(Math.ceil(n / 8)).slice(0, n);
  const untouched = (text: string) => {
    expect(scanForCredentials(text), text).toBeUndefined();
    expect(maskCredentials(text), text).toEqual({ masked: text, patterns: [], count: 0 });
  };

  it.each(PREFIXES.flatMap((prefix) => [48, 74, 156].map((n) => [prefix, n] as const)))(
    "K1 %s 몸통 %i자 — 감지되고 키의 일부가 남지 않는다",
    (prefix, n) => {
      const text = `key=${SK}${prefix}-${body(n)} 끝`;
      expect(scanForCredentials(text)).toBe("openai_api_key");
      expect(maskCredentials(text)).toEqual({ masked: `key=${MARK} 끝`, patterns: ["openai_api_key"], count: 1 });
    },
  );

  it.each(PREFIXES)("K2 %s 몸통 40자는 잡고 39자는 잡지 않는다", (prefix) => {
    expect(scanForCredentials(`${SK}${prefix}-${body(40)}`)).toBe("openai_api_key");
    untouched(`${SK}${prefix}-${body(39)}`);
  });

  it("K3 JSON 글의 \\n 바로 뒤에 온 키도 가린다", () => {
    const text = JSON.stringify({ out: `x\n${SK}proj-${body(100)}` });
    expect(maskCredentials(text).masked).toBe(`{"out":"x\\n${MARK}"}`);
  });

  it("K4 새 형식과 옛 형식이 섞여 있어도 모두 가린다", () => {
    const text = [`${SK}proj-${body(156)}`, `${SK}svcacct-${body(74)}`, `${SK}${"aB3dE5fG7h".repeat(4)}`].join(" ");
    expect(maskCredentials(text)).toEqual({ masked: [MARK, MARK, MARK].join(" "), patterns: ["openai_api_key"], count: 3 });
  });

  it("K5 대문자·숫자가 몸통 뒤쪽에만 있어도 통째로 가린다", () => {
    expect(maskCredentials(`${SK}proj-${"a".repeat(100)}A1${"b".repeat(20)}`).masked).toBe(MARK);
  });

  it.each([
    ["anthropic_api_key", `${SK}ant-api03-${body(80)}`],
    ["openrouter_api_key", `${SK}or-v1-${"aB3dE5fG7h".repeat(7).slice(0, 64)}`],
  ])("K6 %s 는 자기 이름으로만 잡힌다", (name, key) => {
    expect(scanForCredentials(key)).toBe(name);
    expect(maskCredentials(key).patterns).toEqual([name]);
  });

  it.each([
    `${TASK}admin-dashboard-settings-page.tsx`,
    `${TASK}admin-dashboard-settings-page-redesign-2026-12-19-final.tsx`,
    `${TASK}proj-README-2026-12-19.md`,
  ])("K7 파일 이름은 가리지 않는다: %s", (name) => untouched(name));

  it.each([
    ["소문자만", "ab-c_d"],
    ["숫자 없음", "aB-c_D"],
    ["대문자 없음", "ab-1_2"],
  ])("K8 몸통이 길어도 %s이면 잡지 않는다", (_label, seed) => untouched(`${SK}proj-${seed.repeat(10)}`));

  it("K9 모르는 접두사는 잡지 않는다", () => untouched(`${SK}other-${body(60)}`));

  it("K10 옛 형식의 경계는 그대로다", () => {
    expect(scanForCredentials(SK + "a".repeat(20))).toBe("openai_api_key");
    untouched(SK + "a".repeat(19));
    // T-2264: 낱말 안의 `sk-` 는 이제 잡지 않는다.
    untouched(`${TASK}${"aB3dE5fG7h".repeat(2)}`);
  });

  // 가림에는 길이 제한이 없다. lookahead 의 200자 제한이 빠지면 이 입력이 길이의 제곱으로 느려진다.
  it.each([
    ["접두사 반복", `${SK}proj-`, 0],
    ["접두사와 대문자 반복", `${SK}proj-A`, undefined],
    ["옛 형식보다 한 자 짧은 글 반복", `${SK}${"a".repeat(19)} `, 0],
  ])("K11 큰 입력(%s)에서 느려지지 않는다", (_label, seed, count) => {
    const text = seed.repeat(Math.ceil((256 * 1024) / seed.length));
    const used = startCpuTimer();
    const result = maskCredentials(text);
    expect(used()).toBeLessThan(3_000);
    if (count !== undefined) expect(result.count).toBe(count);
  });
});

describe("google 키의 지금 형식 (G1–G8)", () => {
  // 전부 지어낸 글자다. 비밀 검사에 걸리지 않게 키 모양은 조각을 이어 만든다.
  const AQ = "A" + "Q.";
  const AIZA = "AI" + "za";
  const MARK = "[REDACTED:google_api_key]";
  const body = (n: number) => "aB3-x_9Z".repeat(Math.ceil(n / 8)).slice(0, n);
  const KEY = AQ + body(50);
  const untouched = (text: string) => {
    expect(scanForCredentials(text), text).toBeUndefined();
    expect(maskCredentials(text), text).toEqual({ masked: text, patterns: [], count: 0 });
  };

  it.each([42, 50, 52, 200])("G1 몸통 %i자 — 감지되고 키의 일부가 남지 않는다", (n) => {
    const text = `key=${AQ}${body(n)} 끝`;
    expect(scanForCredentials(text)).toBe("google_api_key");
    expect(maskCredentials(text)).toEqual({ masked: `key=${MARK} 끝`, patterns: ["google_api_key"], count: 1 });
  });

  it("G2 몸통 30자는 잡고 29자는 잡지 않는다", () => {
    expect(scanForCredentials(AQ + body(30))).toBe("google_api_key");
    untouched(AQ + body(29));
  });

  it.each(["", " ", "=", '"', "_", "\n"].flatMap((before) => ['"', ",", ".", "은", ""].map((after) => [before, after] as const)))(
    "G3 앞 %j 뒤 %j — 키 자리만 가린다",
    (before, after) => {
      expect(maskCredentials(before + KEY + after).masked).toBe(before + MARK + after);
    },
  );

  it.each([
    ["\n", "\\n"],
    ["\r", "\\r"],
    ["\t", "\\t"],
  ])("G4 JSON 글의 %j 바로 뒤에 온 키도 가린다", (control, escaped) => {
    const text = JSON.stringify({ out: `x${control}${KEY}` });
    expect(scanForCredentials(text)).toBe("google_api_key");
    expect(maskCredentials(text).masked).toBe(`{"out":"x${escaped}${MARK}"}`);
  });

  it.each([
    `F${AQ}${body(40)}`,
    `2${AQ}${body(40)}`,
    `\\nF${AQ}${body(40)}`,
    `aq.${body(40)}`,
    `AQx${body(40)}`,
    `${AQ}getOwnPropertyDescriptor`,
    "FAQ. 자주 묻는 질문",
  ])("G5 보통 글은 가리지 않는다: %s", (text) => untouched(text));

  it("G6 옛 형식·Bearer 와 섞여 있어도 모두 가린다", () => {
    const old = AIZA + body(35);
    expect(maskCredentials([old, KEY, old].join(" "))).toEqual({
      masked: [MARK, MARK, MARK].join(" "),
      patterns: ["google_api_key"],
      count: 3,
    });
    expect(maskCredentials(`Bearer ${KEY}`)).toEqual({ masked: `Bearer ${MARK}`, patterns: ["google_api_key"], count: 1 });
  });

  it("G7 옛 형식의 경계는 그대로다", () => {
    expect(scanForCredentials(AIZA + body(30))).toBe("google_api_key");
    untouched(AIZA + body(29));
    expect(scanForCredentials(`x${AIZA}${body(30)}`)).toBe("google_api_key");
  });

  it.each([
    ["접두사 반복", AQ],
    ["이스케이프와 접두사 반복", `\\n${AQ}`],
    ["한 자 짧은 몸통 반복", `${AQ}${"a".repeat(29)} `],
    ["FAQ 반복", `F${AQ}`],
  ])("G8 큰 입력(%s)에서 느려지지 않는다", (_label, seed) => {
    const text = seed.repeat(Math.ceil((256 * 1024) / seed.length));
    const used = startCpuTimer();
    const result = maskCredentials(text);
    expect(used()).toBeLessThan(3_000);
    expect(result.count).toBe(0);
  });

  it("G8 몸통이 아주 길어도 통째로 빠르게 가린다", () => {
    const text = AQ + body(256 * 1024);
    const used = startCpuTimer();
    expect(maskCredentials(text).masked).toBe(MARK);
    expect(used()).toBeLessThan(3_000);
  });
});

/** 가림·그대로 판정 — 모양마다 같은 두 함수를 함께 본다. */
const bodyOf = (n: number) => "aB3-x_9Z".repeat(Math.ceil(n / 8)).slice(0, n);
const alnumOf = (n: number) => "aB3dE5fG7h".repeat(Math.ceil(n / 10)).slice(0, n);
const expectUntouched = (text: string) => {
  expect(scanForCredentials(text), text).toBeUndefined();
  expect(maskCredentials(text), text).toEqual({ masked: text, patterns: [], count: 0 });
};
const fill = (seed: string) => seed.repeat(Math.ceil((256 * 1024) / seed.length));

describe("Telegram 봇 토큰 (T-2264 TG)", () => {
  // 전부 지어낸 글자다.
  const TG = `123456789:${bodyOf(35)}`;
  const MARK = "[REDACTED:telegram_bot_token]";

  it.each([
    ["token=", " 끝"],
    ["https://api.telegram.org/bot", "/getFile"],
    ["https://api.telegram.org/file/bot", "/photos/a.jpg"],
    ['{"token":"', '"}'],
  ])("TG-1 앞 %j 뒤 %j — 토큰 자리만 가린다", (before, after) => {
    const text = before + TG + after;
    expect(scanForCredentials(text)).toBe("telegram_bot_token");
    expect(maskCredentials(text)).toEqual({ masked: before + MARK + after, patterns: ["telegram_bot_token"], count: 1 });
  });

  it("TG-2 숫자 8~11자리·몸통 35자는 잡고 7·12자리·34자는 잡지 않는다 (T-2385)", () => {
    const digits = (n: number) => "123456789012".slice(0, n);
    for (const n of [8, 9, 10, 11]) expect(maskCredentials(`${digits(n)}:${bodyOf(35)}`).masked, `${n}자리`).toBe(MARK);
    for (const n of [7, 12]) expectUntouched(`${digits(n)}:${bodyOf(35)}`);
    expectUntouched(`123456789:${bodyOf(34)}`);
  });

  it.each([
    "2026-12-25T12:00:00.000Z",
    "127.0.0.1:18789",
    "telegram:123456789:topic:42",
    "1766620800:INFO 시작",
    `sha256:${"9f86d081".repeat(8)}`,
    // T-2385: 답을 멈추고 도구 결과를 가리던 평범한 글과 그 이웃.
    "arn:aws:sns:us-east-1:123456789012:prod-order-events-notification-topic",
    "arn:aws:sns:us-east-1:123456789012:ProdOrderEventsNotificationTopicForBilling",
    "rate_limit:user:1000234:daily_request_counter_bucket_v2",
    // 아래 셋은 배포용 유출 검사(규칙이 더 넓다)에 걸리지 않게 조각을 이어 만든다.
    ["cache:user:1234567890", "daily_request_counter_bucket_v2_for_tenant"].join(":"),
    ["1766620800", "ORDER_EVENTS_NOTIFICATION_TOPIC_NAME_V2"].join(":"),
    `1766620800:${"9f86d081".repeat(8)}`,
    ["build:20261227", "550e8400-e29b-41d4-a716-446655440000"].join(":"),
  ])("TG-3 보통 글은 그대로다: %s", (text) => expectUntouched(text));

  it("TG-4 다른 키와 섞여 있어도 모두 가린다", () => {
    const aws = "AKIA" + "IOSFODNN7EXAMPLE";
    const other = `987654321:${bodyOf(35)}`;
    const result = maskCredentials(`${TG} ${aws} bot${other}`);
    expect(result.count).toBe(3);
    for (const secret of [TG, aws, other]) expect(result.masked).not.toContain(secret);
  });

  it.each([
    ["숫자만", fill("1"), 0],
    ["숫자와 콜론 반복", fill("12345678:"), 0],
    ["한 자 짧은 몸통 반복", fill(`12345678:${bodyOf(34)} `), 0],
    ["아주 긴 소문자 몸통", `12345678:${"a".repeat(256 * 1024)}`, 0],
    ["아주 긴 몸통", `12345678:${bodyOf(256 * 1024)}`, 1],
  ])("TG-5 큰 입력(%s)에서 느려지지 않는다", (_label, text, count) => {
    const used = startCpuTimer();
    const result = maskCredentials(text);
    expect(used()).toBeLessThan(3_000);
    expect(result.count).toBe(count);
    if (count === 1) expect(result.masked).toBe(MARK);
  });

  it.each([
    ["AA 로 시작", "12345678", `AA${bodyOf(33)}`],
    ["AA 로 시작하지 않음", "123456789", `Hq${bodyOf(33)}`],
    ["숫자 없음", "1234567890", "aBcD-eF_".repeat(5).slice(0, 35)],
    ["기호가 많음", "12345678901", "A-_b9".repeat(7)],
    ["- 로 끝남", "9876543210", `${alnumOf(34)}-`],
  ])("TG-7 발급되는 모양은 그대로도 주소 속에서도 가린다: %s (T-2385)", (_label, id, secret) => {
    expect(secret).toHaveLength(35);
    for (const [before, after] of [["", ""], ["https://api.telegram.org/bot", "/getMe"]] as const) {
      const text = `${before}${id}:${secret}${after}`;
      expect(scanForCredentials(text)).toBe("telegram_bot_token");
      expect(maskCredentials(text)).toEqual({ masked: before + MARK + after, patterns: ["telegram_bot_token"], count: 1 });
    }
  });

  it.each([["a", "B"], ["A", "b"]])("TG-8 첫 35자 안에 대문자와 소문자가 다 있어야 한다: %s…%s (T-2385)", (most, other) => {
    expect(maskCredentials(`123456789:${most.repeat(34)}${other}`).masked).toBe(MARK);
    expectUntouched(`123456789:${most.repeat(35)}${other}`);
  });

  it("TG-9 뒤에 글이 바로 붙어도 잡고 꼬리를 남기지 않는다 (T-2385)", () => {
    for (const tail of ["_backup", "-old", "abc123"]) expect(maskCredentials(TG + tail)).toMatchObject({ masked: MARK, count: 1 });
    for (const tail of [".json", "한글"]) expect(maskCredentials(TG + tail)).toMatchObject({ masked: MARK + tail, count: 1 });
  });

  it("TG-10 가장 긴 모양도 잇는 길이 안에서 처음 맞는다 (T-2385)", () => {
    const longest = `12345678901:${bodyOf(35)}`;
    expect(longest).toHaveLength(47);
    expect(scanForCredentials(longest.slice(0, 46))).toBeUndefined();
    expect(scanForCredentials(longest)).toBe("telegram_bot_token");
    expect(longest.length).toBeLessThan(CREDENTIAL_CARRY_LENGTH);
  });
});

describe("openai 키의 왼쪽 경계 (T-2264 SK)", () => {
  const SK = "sk" + "-";
  const MARK = "[REDACTED:openai_api_key]";
  const KEYS = [SK + alnumOf(20), `${SK}proj-${bodyOf(48)}`];
  const expectMasked = (before: string) => {
    for (const key of KEYS) {
      expect(scanForCredentials(before + key), before).toBe("openai_api_key");
      expect(maskCredentials(`${before}${key} 끝`), before).toEqual({ masked: `${before}${MARK} 끝`, patterns: ["openai_api_key"], count: 1 });
    }
  };

  it.each(["", " ", "=", '"', ":", "/", "_", "-", "은", "\n"])("SK-1 앞이 %j 이면 가린다", (before) => expectMasked(before));

  it.each(["\\n", "\\r", "\\t", "\\u001b", "\\u000A", "\\x3D", "\\x1b", "%3D", "%3d", "%0A"])(
    "SK-2 앞이 글로 적힌 %s 이면 가린다",
    (before) => expectMasked(`x${before}`),
  );

  it.each(["[0m", "[01;31m", "[m", "[K", "[H", "[J", "[2J", "[1;1H", "[?25h", `[${"1".repeat(20)}m`])(
    "SK-2b 앞이 터미널 제어 코드 %s 이면 가린다",
    (code) => {
      for (const before of [`\x1b${code}`, JSON.stringify(`\x1b${code}`).slice(1, -1), `\\x1b${code}`, code]) expectMasked(before);
    },
  );

  it.each([
    `ta${SK}${alnumOf(20)}`,
    `ta${SK}${alnumOf(40)}`,
    `di${SK}${alnumOf(20)}`,
    `ta${SK}proj-${bodyOf(48)}`,
    ...["a", "Z", "7", "[item", "[x", `[${"1".repeat(21)}m`, "\\x1", "\\u00a", "%a"].flatMap((before) => KEYS.map((key) => before + key)),
  ])("SK-3 낱말 안의 sk- 는 그대로다: %s", (text) => expectUntouched(text));

  it.each([
    ["낱말 반복", fill(`ta${SK}`)],
    ["글로 적힌 줄바꿈과 접두사 반복", fill(`\\n${SK}`)],
    ["퍼센트 인코딩과 접두사 반복", fill(`%3D${SK}`)],
    ["16진 이스케이프와 접두사 반복", fill(`\\x3D${SK}`)],
    ["제어 코드와 접두사 반복", fill(`[0m${SK}`)],
    ["아주 긴 제어 코드", `[${"1".repeat(256 * 1024)}m`],
    ["제어 코드 안쪽 글자 반복", fill("1;")],
    ["제어 코드 앞부분 반복", fill("[1;")],
  ])("SK-4 큰 입력(%s)에서 느려지지 않는다", (_label, text) => {
    const used = startCpuTimer();
    const result = maskCredentials(text);
    expect(used()).toBeLessThan(3_000);
    expect(result.count).toBe(0);
  });
});

describe("credentialScanCarry — 조각 사이에 들고 있을 글의 끝부분 (T-2285)", () => {
  const text = (n: number) => "가나다라마바사아자차".repeat(Math.ceil(n / 10)).slice(0, n);

  it("P1 256자까지는 그대로, 넘으면 잘렸다는 표시 하나와 마지막 256자다", () => {
    expect(CREDENTIAL_CARRY_LENGTH).toBe(256);
    for (const n of [0, 1, 256]) expect(credentialScanCarry(text(n))).toBe(text(n));
    for (const n of [257, 10_000]) expect(credentialScanCarry(text(n))).toBe("x" + text(n).slice(-256));
  });

  it("P2 거듭 잘라도 한 번에 자른 것과 같다", () => {
    const once = credentialScanCarry(text(1_000));
    expect(credentialScanCarry(once)).toBe(once);
    let carry = "";
    for (const letter of text(1_000)) carry = credentialScanCarry(carry + letter);
    expect(carry).toBe(once);
  });

  it("P3 번호 가운데에서 잘리면 남은 숫자 토막을 버린다 (T-2385)", () => {
    for (let left = 0; left <= 12; left += 1) {
      const rest = `:${"가".repeat(CREDENTIAL_CARRY_LENGTH - left - 1)}`;
      const kept = left === 12 ? "123456789012" : "";
      expect(credentialScanCarry(`${"나".repeat(50)}123456789012${rest}`), `${left}자리`).toBe(`x${kept}${rest}`);
    }
  });

  it.each([257, 300, 1_000])("P4 숫자뿐인 글 %i자는 버리지 않는다 (T-2385)", (n) => {
    expect(credentialScanCarry("7".repeat(n))).toBe(`x${"7".repeat(256)}`);
  });

  it.each([1, 3, 7])("P5 번호가 든 글을 %i자씩 이어도 한 번에 자른 것과 같다 (T-2385)", (size) => {
    for (const whole of ["주문 123456789012:ab ".repeat(60), `${"가".repeat(20)}${"7".repeat(300)}:${"가".repeat(400)}`]) {
      let carry = "";
      for (let end = size; end <= whole.length; end += size) {
        carry = credentialScanCarry(carry + whole.slice(end - size, end));
        expect(carry, `${end}자`).toBe(credentialScanCarry(whole.slice(0, end)));
      }
    }
  });
});

describe("검사는 글 전체를 본다 (T-2301)", () => {
  // 전부 지어낸 글자다. 키 모양은 조각을 이어 만든다.
  const SK = "sk" + "-";
  const OPENAI = SK + "a".repeat(24);
  const ANTHROPIC = `${SK}ant-api03-${"a".repeat(24)}`;
  const AWS = "AKIA" + "Z7Q4".repeat(4);
  /** `total`자 글의 `at` 자리에서 키가 시작한다. 바로 앞은 빈칸이다. */
  const keyAt = (key: string, at: number, total: number) =>
    `${"x".repeat(at - 1)} ${key}`.padEnd(total, " y").slice(0, total);
  const fill = (seed: string, length = 1_000_000) => seed.repeat(Math.ceil(length / seed.length)).slice(0, length);

  it.each([
    ["옛 경계에 걸침", 9_980, 12_000],
    ["옛 경계 바로 뒤", 10_001, 12_000],
    ["끝 쪽", 11_800, 12_000],
    ["긴 글의 끝 쪽", 39_800, 40_000],
    ["100만 자의 맨 끝", 1_000_000 - OPENAI.length, 1_000_000],
  ])("S2 자리와 상관없이 잡는다: %s", (_label, at, total) => {
    const text = keyAt(OPENAI, at, total);
    expect(text).toHaveLength(total);
    expect(text.indexOf(OPENAI)).toBe(at);
    expect(scanForCredentials(text)).toBe("openai_api_key");
  });

  it("S4 여럿이면 자리가 아니라 목록 순서로 첫 이름이다", () => {
    const first = (a: string, b: string) => `${keyAt(a, 100, 11_799)} ${b}`;
    expect(scanForCredentials(first(AWS, ANTHROPIC))).toBe("anthropic_api_key");
    expect(scanForCredentials(first(ANTHROPIC, AWS))).toBe("anthropic_api_key");
  });

  it.each([
    ["빌드 로그", "2026-12-25T12:00:00.000Z [info] compiled src/app/agent/runtime.ts in 132ms (exit 0)\n"],
    [
      "소스 코드",
      `import { page } from "./ta${SK}admin-dashboard-settings-page-redesign.js"; // 3f786850e387550fdab836ed7e6dc881de23001b\n` +
        `const at = "telegram:123456789:topic:42"; const sum = "sha256:${"9f86d081".repeat(8)}";\n`,
    ],
    ["한글", "키는 접두사로 시작하고 Bearer 인증을 씁니다. 평범한 글입니다.\n"],
  ])("S5 키 없는 긴 글은 잡지 않는다: %s", (_label, line) => {
    expect(scanForCredentials(fill(line, 120_000))).toBeUndefined();
  });

  // 상한을 없앤 근거는 실측(최악 100만 자 145 ms)이다. 길이의 제곱으로 느는 패턴이 들어오면 여기서 걸린다.
  it.each([
    ["접두사 반복(잰 최악)", fill(`${SK}proj-`)],
    ["숫자만", fill("1234567890")],
    ["숫자와 콜론 반복", fill("123456:")],
    ["옛 형식보다 한 자 짧은 글 반복", fill(`${SK}${"a".repeat(19)} `)],
    ["낱말 반복", fill(`ta${SK}`)],
    ["글로 적힌 줄바꿈과 접두사 반복", fill(`\\n${SK}`)],
    ["퍼센트 인코딩과 접두사 반복", fill(`%3D${SK}`)],
    ["16진 이스케이프와 접두사 반복", fill(`\\x3D${SK}`)],
    ["제어 코드와 접두사 반복", fill(`[0m${SK}`)],
    ["아주 긴 제어 코드", `[${"1".repeat(1_000_000)}m`],
    ["제어 코드 안쪽 글자 반복", fill("1;")],
    ["제어 코드 앞부분 반복", fill("[1;")],
    ["Bearer 반복", fill("Bearer ")],
    ["Bearer 뒤 빈칸만", `Bearer${" ".repeat(1_000_000)}`],
    ["PEM 머리 반복", fill("-----BEGIN ")],
    ["PEM 머리 뒤 대문자만", `-----BEGIN ${"A".repeat(1_000_000)}`],
    ["PEM 머리 뒤 낱말 반복", `-----BEGIN${fill(" A")}`],
  ])("P 100만 자(%s)에서도 느려지지 않는다", (_label, text) => {
    const used = startCpuTimer();
    const found = scanForCredentials(text);
    expect(used()).toBeLessThan(3_000);
    expect(found).toBeUndefined();
  });
});
