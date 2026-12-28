// T-2285 — 답 조각의 키 검사가 조각 경계에 걸친 키도 잡는다. 키는 전부 지어낸 글자이고 조각을 이어 만든다.
import { describe, expect, it, vi } from "vitest";
import {
  buildAttemptOnChunk,
  buildOnChunkWrapper,
  type AttemptChunkDeps,
} from "../../../../src/adapters/providers/_common/chunk-wrapper.js";
import { CredentialMonitor } from "../../../../src/app/security/credential-monitor.js";
import type { CredentialScanner } from "../../../../src/contracts/security/monitor.js";
import { CREDENTIAL_PATTERNS, maskCredentials, scanForCredentials } from "../../../../src/core/security/credential-patterns.js";
import { startCpuTimer } from "../../../helpers/cpu-time.js";
import { makeLogger } from "../../../helpers/logger.js";

const alnum = (n: number) => "aB3dE5fG7h".repeat(Math.ceil(n / 10)).slice(0, n);
const hex = (n: number) => "9f86d081".repeat(Math.ceil(n / 8)).slice(0, n);
const SK = "sk" + "-";
const AQ = "A" + "Q.";
const AWS = "AKIA" + "Z7Q4".repeat(4);
/** 가장 늦게 맞는 모양: 제어 코드 뒤의 새 openai 키인데 대문자가 접두사 뒤 201번째 글자에야 나온다. */
const lateKey = (lowercase: number) => `a[${"1".repeat(20)}m${SK}svcacct-1${"a".repeat(lowercase)}A`;
const LATEST = lateKey(199);

/** 패턴 이름 → 지어낸 예. 새 패턴은 여기에 가장 늦게 맞는 모양의 예를 더한다. */
const SAMPLES: Record<string, string[]> = {
  anthropic_api_key: [`${SK}ant-${alnum(20)}`],
  openai_api_key: [SK + alnum(20), `${SK}proj-${alnum(48)}`, LATEST],
  google_api_key: ["AI" + "za" + alnum(30), AQ + alnum(30)],
  openrouter_api_key: [`${SK}or-v1-${alnum(20)}`],
  groq_api_key: ["gsk" + "_" + alnum(20)],
  fireworks_api_key: ["fw" + "_" + alnum(20)],
  aws_access_key: [AWS],
  bearer_token: ["Bearer " + alnum(20)],
  github_token: ["ghp" + "_" + alnum(20), "github" + "_pat_" + alnum(20)],
  slack_token: ["xox" + "b-" + alnum(10)],
  gitlab_token: ["glpat" + "-" + alnum(20)],
  private_key: ["-----BEGIN " + "PRIVATE KEY-----", "-----BEGIN OPENSSH " + "PRIVATE KEY-----"],
  telegram_bot_token: ["12345678:" + alnum(35), "1234567890:" + alnum(35)],
};
const KEYS = Object.entries(SAMPLES).flatMap(([name, keys]) => keys.map((key) => [name, key] as const));
const LEAD = "가나다 ".repeat(100);

/** 앞에서부터 몇 글자가 들어와야 처음 맞는가. */
function firstMatch(key: string): number {
  for (let n = 1; n <= key.length; n += 1) if (scanForCredentials(key.slice(0, n)) !== undefined) return n;
  throw new Error("예가 패턴에 맞지 않는다");
}
const split = (text: string, size: number) =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

/** 던질 때까지 흘린다. 매 호출이 돌아온 직후 그 조각이 이미 전달돼 있는지도 함께 본다. */
function stream(chunks: string[], scanner: CredentialScanner = new CredentialMonitor()) {
  const sent: string[] = [];
  const onChunk = buildOnChunkWrapper(scanner, (text) => sent.push(text))!;
  for (const [index, chunk] of chunks.entries()) {
    try {
      onChunk(chunk);
    } catch (error: unknown) {
      return { sent, stoppedAt: index, error };
    }
    if (sent.length !== index + 1) throw new Error(`조각 ${index} 이 늦게 나갔다`);
  }
  return { sent, stoppedAt: undefined, error: undefined };
}
const detected = (patternName: string) => ({ name: "CredentialDetectedError", patternName });

const deps = (overrides: Partial<AttemptChunkDeps> = {}): AttemptChunkDeps => ({
  provider: "openai",
  granularity: "token",
  model: "m",
  credentialMonitor: new CredentialMonitor(),
  logger: undefined,
  usageAggregator: undefined,
  ...overrides,
});
const attempt = (sent: string[], overrides: Partial<AttemptChunkDeps> = {}) =>
  buildAttemptOnChunk({ onChunk: (text) => sent.push(text), sessionKey: "project:main:cli:main" as never, runId: "r" }, deps(overrides))!;

describe("조각에 걸친 키를 잡는다 (T-2285 B)", () => {
  it("B1 모든 패턴에 예가 있다", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(CREDENTIAL_PATTERNS.map((p) => p.name).sort());
  });

  it.each(KEYS)("B2 한 글자씩 와도 처음 맞는 글자에서 멈춘다: %s %#", (name, key) => {
    const n = firstMatch(key);
    for (const lead of ["", LEAD]) {
      const r = stream([...split(lead, 1), ...split(key, 1)]);
      expect(r.error).toMatchObject(detected(name));
      expect(r.sent.join("")).toBe(lead + key.slice(0, n - 1));
    }
  });

  it("B3 가장 늦게 맞는 모양도 잡는다", () => {
    expect(scanForCredentials(LATEST)).toBe("openai_api_key");
    expect(scanForCredentials(LATEST.slice(0, -1))).toBeUndefined();
    expect(scanForCredentials(lateKey(200))).toBeUndefined();
    const r = stream(split(LEAD + LATEST, 1));
    expect(r.error).toMatchObject(detected("openai_api_key"));
    expect(r.stoppedAt).toBe((LEAD + LATEST).length - 1);
  });

  it.each(KEYS)("B4 어느 자리에서 둘로 나뉘어도 둘째 조각에서 멈춘다: %s %#", (name, key) => {
    for (let i = 1; i < firstMatch(key); i += 1) {
      const r = stream([key.slice(0, i), `${key.slice(i)} 끝`]);
      expect(r.error, `자리 ${i}`).toMatchObject(detected(name));
      expect(r.sent).toEqual([key.slice(0, i)]);
    }
  });

  it.each(KEYS)("B5 조각 크기가 달라도, 빈 조각이 끼어도 잡는다: %s %#", (name, key) => {
    for (const size of [2, 3, 7]) {
      const chunks = split(key, size);
      expect(stream(chunks).error).toMatchObject(detected(name));
      expect(stream(chunks.flatMap((chunk) => [chunk, ""])).error).toMatchObject(detected(name));
    }
  });

  it("B6 받는 쪽이 없어도, 계측이 있어도 같다", () => {
    const [head, tail] = [AWS.slice(0, 10), AWS.slice(10)];
    const sent: string[] = [];
    for (const onChunk of [
      buildOnChunkWrapper(new CredentialMonitor(), (text) => sent.push(text))!,
      buildOnChunkWrapper(new CredentialMonitor(), undefined)!,
      attempt(sent),
    ]) {
      onChunk(head);
      expect(() => onChunk(tail)).toThrow(expect.objectContaining(detected("aws_access_key")));
    }
    expect(sent).toEqual([head, head]);
  });
});

describe("멀쩡한 답은 멈추지 않는다 (T-2285 N)", () => {
  it.each([
    `ta${SK}${hex(32)}`,
    `ri${SK}${alnum(40)}`,
    `ta${SK}proj-${alnum(48)}`,
    `F${AQ}${alnum(40)}`,
    `[${"1".repeat(21)}m${SK}${alnum(20)}`,
    `\\x1${SK}${alnum(20)}`,
    `%a${SK}${alnum(20)}`,
    `\\u00a${SK}${alnum(20)}`,
  ])("N1 앞이 잘린 자리에서 낱말 속 글자를 키로 읽지 않는다: %s", (text) => {
    const chunks = split(text + " 가나다".repeat(100), 1);
    const r = stream(chunks);
    expect(r.error).toBeUndefined();
    expect(r.sent).toEqual(chunks);
  });

  it.each([1, 5, 300])("N2 보통 글은 %i자 조각으로 와도 그대로 나간다", (size) => {
    const answer = [
      "2026-12-25T12:00:00.000Z 에 127.0.0.1:18789 로 붙었습니다. 자리는 telegram:123456789:topic:42 입니다.",
      `sha256:${hex(64)}`,
      "커밋 3f786850e387550fdab836ed7e6dc881de23001b",
      "```ts\nimport { page } from './task-admin-dashboard-settings-page.js';\nconst fw_config = { gsk_: 1 };\n```",
      "Bearer 인증을 쓰고, 키는 sk- 로 시작합니다. ",
    ].join("\n").repeat(6);
    expect(answer.length).toBeGreaterThan(2_000);
    const chunks = split(answer, size);
    const r = stream(chunks);
    expect(r.error).toBeUndefined();
    expect(r.sent).toEqual(chunks);
  });
});

describe("번호가 든 글과 봇 토큰을 가른다 (T-2385)", () => {
  const TOKEN = `1234567890:${alnum(35)}`;
  const AFTER = " 가나다".repeat(100);

  it.each(
    [
      "arn:aws:sns:us-east-1:123456789012:prod-order-events-notification-topic",
      "rate_limit:user:1000234:daily_request_counter_bucket_v2",
      "arn:aws:sns:us-east-1:123456789012:ProdOrderEventsNotificationTopicForBilling",
      `${"7".repeat(300)}:${alnum(35)}`,
    ].flatMap((text) => [1, 3, 7, 20].map((size) => [size, text] as const)),
  )("BT-1 %i자 조각으로 와도 번호가 잘린 자리에서 멈추지 않는다: %s", (size, text) => {
    const chunks = split(text + AFTER, size);
    const r = stream(chunks);
    expect(r.error).toBeUndefined();
    expect(r.sent).toEqual(chunks);
  });

  it("BT-2 숫자로 끝난 블록 바로 뒤에서 시작한 토큰도 잡는다", () => {
    expect(stream(["주문 번호 12345", `${TOKEN} 끝`])).toMatchObject({ stoppedAt: 1, error: detected("telegram_bot_token") });
  });

  it.each([1, 3, 7])("BT-3 앞글의 번호가 잘리는 자리에 있어도 토큰을 %i자 조각에서 잡는다", (size) => {
    for (const lead of ["주문 123456789012 ".repeat(30), "12345 ".repeat(80)]) {
      for (let drop = 0; drop < 20; drop += 1) {
        const before = lead.slice(drop);
        const r = stream(split(`${before}${TOKEN} 끝`, size));
        expect(r.error, `${drop}`).toMatchObject(detected("telegram_bot_token"));
        expect(r.stoppedAt, `${drop}`).toBe(Math.floor((before.length + TOKEN.length - 1) / size));
      }
    }
  });
});

describe("전달과 관측은 그대로다 (T-2285 D)", () => {
  it("D1 키의 시작처럼 보이는 조각도 늦추지 않는다", () => {
    const chunks = ["키는 sk-", " 로, AWS 는 AKIA", " 로 시작", "합니다"];
    expect(stream(chunks)).toMatchObject({ sent: chunks, stoppedAt: undefined }); // 매 호출 직후의 전달은 stream 이 본다
  });

  it("D2 조각마다 검사가 끝난 뒤 전달한다", () => {
    const order: string[] = [];
    const onChunk = buildOnChunkWrapper({ scan: (text) => order.push(`scan ${text}`) }, (text) => order.push(`send ${text}`))!;
    onChunk("a");
    onChunk("b");
    expect(order).toEqual(["scan a", "send a", "scan b", "scan ab", "send b"]);
  });

  it("D3 걸리면 경고 한 건, 키 글자는 없다", () => {
    const logger = makeLogger();
    const onChunk = attempt([], { credentialMonitor: new CredentialMonitor(logger), logger });
    onChunk(AWS.slice(0, 10));
    expect(() => onChunk(AWS.slice(10))).toThrow(expect.objectContaining(detected("aws_access_key")));
    expect(logger.warn.mock.calls).toEqual([["credential.detected", { patternName: "aws_access_key" }]]);
    expect(logger.info.mock.calls.filter((call) => call[0] === "provider.ttft")).toHaveLength(1);
  });
});

describe("들고 있는 글은 시도 하나의 것이다 (T-2285 S)", () => {
  it("S1 검사기를 함께 써도 다른 시도의 조각과 이어 보지 않는다", () => {
    const credentialMonitor = new CredentialMonitor();
    const sentB: string[] = [];
    const a = attempt([], { credentialMonitor });
    const b = attempt(sentB, { credentialMonitor });
    a(AWS.slice(0, 10));
    b(AWS.slice(10));
    expect(sentB).toEqual([AWS.slice(10)]);
    expect(() => a(AWS.slice(10))).toThrow(expect.objectContaining(detected("aws_access_key")));
  });
});

describe("지금 잡던 것을 놓치지 않는다 (T-2285 R)", () => {
  it.each([
    ["openai_api_key", SK + alnum(20)],
    ["google_api_key", AQ + alnum(30)],
  ])("R1 앞 조각이 글자로 끝나도 한 조각에 온 키를 잡는다: %s", (name, key) => {
    expect(stream(["done", key])).toMatchObject({ sent: ["done"], error: detected(name) });
  });

  it("R2 긴 조각의 1만 자 가까이에 있는 키도 전처럼 잡는다", () => {
    const long = "가".repeat(9_950) + AWS;
    expect(stream(["나".repeat(300), long])).toMatchObject({ stoppedAt: 1, error: detected("aws_access_key") });
  });

  it("R3 긴 조각의 끝이나 앞에 걸친 키를 잡는다", () => {
    const [head, tail] = [AWS.slice(0, 10), AWS.slice(10)];
    const long = "가".repeat(12_000);
    expect(stream([long + head, tail])).toMatchObject({ stoppedAt: 1, error: detected("aws_access_key") });
    expect(stream([head, tail + long])).toMatchObject({ stoppedAt: 1, error: detected("aws_access_key") });
  });

  it.each(KEYS)("R4 첫 조각 하나에 든 키는 내보내지 않는다: %s %#", (name, key) => {
    expect(stream([key])).toMatchObject({ sent: [], stoppedAt: 0, error: detected(name) });
  });
});

describe("조각마다 드는 비용 (T-2285 C)", () => {
  function scansPerChunk(chunks: string[]): string[][] {
    const scan = vi.fn<(text: string) => void>();
    const onChunk = buildOnChunkWrapper({ scan }, undefined)!;
    return chunks.map((chunk) => {
      scan.mockClear();
      onChunk(chunk);
      return scan.mock.calls.map(([text]) => text);
    });
  }

  it("C1 조각당 두 번까지, 덧붙은 검사의 글은 답이 길어져도 늘지 않는다", () => {
    const small = split("가".repeat(5_000), 1);
    for (const [i, scans] of scansPerChunk(small).entries()) {
      expect(scans.length).toBeLessThanOrEqual(2);
      expect(scans[0]).toBe(small[i]);
      expect(scans[1]?.length ?? 0).toBeLessThanOrEqual(258);
    }
    const long = "나".repeat(100_000);
    const scans = scansPerChunk(["가".repeat(300), long])[1]!;
    expect(scans).toHaveLength(2);
    expect(scans[0]).toBe(long);
    expect(scans[1]!.length).toBeLessThanOrEqual(10_000);
  });

  it.each([
    ["보통 글", "가나다 abc "],
    ["접두사 반복", `${SK}proj-`],
  ])("C2 한 글자 조각 2만 개(%s)에서 느려지지 않는다", (_label, seed) => {
    const chunks = split(seed.repeat(Math.ceil(20_000 / seed.length)).slice(0, 20_000), 1);
    const used = startCpuTimer();
    expect(stream(chunks).error).toBeUndefined();
    expect(used()).toBeLessThan(3_000);
  });
});

describe("긴 조각은 끝까지 본다 (T-2301)", () => {
  /** `total`자 글의 `at` 자리에 키가 있다. */
  const answer = (at: number, total = 20_000) => `${"가".repeat(at - 1)} ${AWS} `.padEnd(total, "나");
  const found = expect.objectContaining(detected("aws_access_key"));

  it.each(KEYS)("S3 모든 패턴의 예를 2만 자 뒤에서도 찾고, 가림과 답이 같다: %s %#", (name, key) => {
    const text = `${"가나다 ".repeat(5_000)} ${key} 끝`;
    expect(scanForCredentials(text)).toBe(name);
    expect(maskCredentials(text).count).toBeGreaterThan(0);
  });

  it.each([
    ["뒤에 조각 없음", []],
    ["뒤에 조각 있음", ["다음 글"]],
  ])("B1 1만 자 뒤의 키가 든 조각은 나가지 않는다 (%s)", (_label, after) => {
    expect(stream([answer(11_800), ...after])).toEqual({ sent: [], stoppedAt: 0, error: found });
  });

  it.each([
    ["뒤에 조각 없음", [], []],
    ["뒤에 조각 있음", [], ["다음 글"]],
    ["앞에 조각 있음", ["앞 글입니다. "], ["다음 글"]],
  ])("B2 끝 256자 안의 키도 다음 조각이 아니라 그 조각에서 멈춘다 (%s)", (_label, before, after) => {
    const long = answer(19_900);
    expect(long).toHaveLength(20_000);
    expect(stream([...before, long, ...after])).toEqual({ sent: before, stoppedAt: before.length, error: found });
  });

  it.each([1, 300, 9_999, 10_000, 11_810, 20_000])("B3 같은 답은 %i자로 나눠도 같은 판정이다", (size) => {
    const r = stream(split(answer(11_800), size));
    expect(r.error).toMatchObject(detected("aws_access_key"));
    expect(r.sent.join("")).not.toContain(AWS);
  });

  it.each([300, 10_000, 30_000])("B4 키 없는 긴 답은 %i자 조각으로 와도 그대로 나간다", (size) => {
    const lines = [
      "2026-12-25T12:00:00.000Z 에 127.0.0.1:18789 로 붙었습니다. 자리는 telegram:123456789:topic:42 입니다.",
      `sha256:${hex(64)}`,
      "커밋 3f786850e387550fdab836ed7e6dc881de23001b",
      "const fw_config = { gsk_: 1 }; Bearer 인증을 쓰고, 키는 sk- 로 시작합니다. ",
    ].join("\n");
    const chunks = split(lines.repeat(Math.ceil(30_000 / lines.length)).slice(0, 30_000), size);
    const r = stream(chunks);
    expect(r.error).toBeUndefined();
    expect(r.sent).toEqual(chunks);
  });
});
