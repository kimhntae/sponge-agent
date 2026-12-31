/**
 * RPC 핸들러의 오류 문장은 언어 설정을 따르고, `code`·응답 모양·판정은 따르지 않는다.
 *
 * 한국어 문장은 문구를 옮기기 전 글자 그대로다(아래 `KO_*` 표는 옮기기 전 소스의 문장이다). 문장을 만드는 자리가
 * `core`·`app` 에서 핸들러로 옮겨 온 세션 컨텍스트 거부 문장도 여기서 고정한다.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnerCommandService } from "../../../../src/app/commands/owner-command-service.js";
import { buildBypassHandlers } from "../../../../src/adapters/gateway/handlers/bypass-handlers.js";
import { buildConfigHandlers } from "../../../../src/adapters/gateway/handlers/config-handlers.js";
import { buildContextHandlers } from "../../../../src/adapters/gateway/handlers/context-handlers.js";
import { handlerText } from "../../../../src/adapters/gateway/handlers/handler-text.js";
import { skillErrorText } from "../../../../src/core/skills/skill-error-text.js";
import { buildModelHandlers } from "../../../../src/adapters/gateway/handlers/model-handlers.js";
import { buildSkillHandlers } from "../../../../src/adapters/gateway/handlers/skill-handlers.js";
import type { ChannelType } from "../../../../src/contracts/channels/chat-type.js";
import type { Locale } from "../../../../src/contracts/config/locale.js";
import { ErrorCodes } from "../../../../src/contracts/gateway/frames.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import type { SessionContextRefusal } from "../../../../src/core/projects/session-context.js";
import { ConfigCorruptError, describeConfigCorrupt } from "../../../../src/platform/config/config-file.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { HANGUL } from "../../../helpers/copy-leaves.js";
import { noopRemoval } from "../../../helpers/project-removal.js";

const LOCALES = ["ko", "en"] as const;
const logger = new InMemoryStructuredLogger();

/** 던져진 RPC 오류를 `{ code, message, keys }` 로 편다. */
async function rejection(call: Promise<unknown>): Promise<{ code: string | undefined; message: string; keys: string[] }> {
  const error = (await call.then(
    () => undefined,
    (err: unknown) => err,
  )) as (Error & { gatewayError?: { code: string; message: string } }) | undefined;
  if (!error) throw new Error("거부돼야 한다");
  return {
    code: error.gatewayError?.code,
    message: error.gatewayError?.message ?? error.message,
    keys: Object.keys(error.gatewayError ?? {}).sort(),
  };
}

// ── skill.* ─────────────────────────────────────────────────────────────────

const KO_SKILL: Array<[Record<string, unknown>, string]> = [
  [{ kind: "invalid_name" }, "스킬 이름이 올바르지 않습니다 (소문자·숫자·'-'·'_'만, 최대 64자)."],
  [{ kind: "not_found" }, "해당 이름의 초안이나 스킬을 찾을 수 없습니다."],
  [{ kind: "parse_failed" }, "초안의 frontmatter를 읽을 수 없습니다 (name·description 필요)."],
  [{ kind: "injection", signatureIds: ["sig-a", "sig-b"] }, "인젝션 시그니처가 감지되어 활성화를 거부했습니다: sig-a, sig-b"],
  [{ kind: "io", message: "EACCES" }, "파일 작업에 실패했습니다: EACCES"],
  ...(
    [
      ["empty", "값이 비어 있음"],
      ["invalid_json", "JSON 형식 오류"],
      ["not_an_object", "JSON 객체가 아님"],
      ["schema_mismatch", "sponge 안의 키·타입이 올바르지 않음 (requires 는 bins·env 문자열 배열)"],
      ["foreign_gate", '게이트 선언(requires 등)은 "sponge" 키 아래에 적어야 함'],
    ] as const
  ).map(
    ([reason, phrase]): [Record<string, unknown>, string] => [
      { kind: "malformed_metadata", reason },
      `metadata 줄을 해석할 수 없어 활성화를 거부했습니다 (${phrase}). 이 줄이 스킬의 실행 요건(requires)을 정하므로, 깨진 채로 활성화하면 요건 검사 없이 노출됩니다.`,
    ],
  ),
];

function skillHandlers(locale: Locale, error: Record<string, unknown>) {
  const fail = { ok: false, error } as never;
  return buildSkillHandlers({
    locale,
    skillLoader: { loadEligibleSkills: async () => [] } as never,
    logger,
    draftService: {
      list: () => fail,
      catalog: async () => fail,
      unmet: async () => fail,
      listTrash: () => fail,
      restore: () => fail,
      show: () => fail,
      approve: () => fail,
      remove: () => fail,
      discard: () => fail,
    },
  });
}

describe("skill.* 오류 문장", () => {
  it.each(KO_SKILL)("T-27·T-28 %j", async (error, koMessage) => {
    const ko = await rejection(skillHandlers("ko", error)["skill.approve"]!({ sessionKey: "s", name: "deploy" }) as Promise<unknown>);
    const en = await rejection(skillHandlers("en", error)["skill.approve"]!({ sessionKey: "s", name: "deploy" }) as Promise<unknown>);
    expect(ko).toEqual({ code: "INVALID_REQUEST", message: koMessage, keys: en.keys });
    expect(en.code).toBe("INVALID_REQUEST");
    expect(en.message).not.toBe("");
    expect(HANGUL.test(en.message)).toBe(false);
    // 값(시그니처 id·OS 오류)은 두 언어 모두 그대로 실린다.
    for (const value of ["sig-a, sig-b", "EACCES"]) expect(en.message.includes(value)).toBe(ko.message.includes(value));
  });

  it("같은 문장이 skill.* 여섯 메서드에서 나온다", async () => {
    for (const locale of LOCALES) {
      const handlers = skillHandlers(locale, { kind: "not_found" });
      const messages = await Promise.all(
        ["skill.list", "skill.show", "skill.approve", "skill.delete", "skill.trash", "skill.restore"].map(
          async (method) => (await rejection(handlers[method]!({ sessionKey: "s", name: "x", entry: "x" }) as Promise<unknown>)).message,
        ),
      );
      expect(new Set(messages)).toEqual(new Set([skillErrorText(locale).notFound]));
    }
  });
});

// ── bypass.set ──────────────────────────────────────────────────────────────

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };

function bypass(locale: Locale, channelType: ChannelType | undefined, trust: SessionTrust | undefined) {
  const on = new Set<string>();
  const handlers = buildBypassHandlers({
    ownerCommands: new OwnerCommandService({
      locale,
      removeProject: noopRemoval,
      bypass: {
        isOn: (key) => on.has(key),
        set: (key, value) => void (value ? on.add(key) : on.delete(key)),
        clearSession: () => undefined,
      },
      getSessionTrust: () => trust,
      getSessionChannelType: () => channelType,
    }),
  });
  return { set: (sessionKey: string) => handlers["bypass.set"]!({ sessionKey, on: true }, {} as never) as Promise<unknown>, on };
}

describe("bypass.set", () => {
  const CLI_KEY = "project:alpha:cli:main";

  it.each<[string, ChannelType | undefined, SessionTrust | undefined, string, string]>([
    ["Telegram 세션", "telegram", OWNER, CLI_KEY, "bypass는 CLI 세션에서만 켤 수 있습니다."],
    ["실행 기록이 없는 세션", undefined, OWNER, CLI_KEY, "bypass는 CLI 세션에서만 켤 수 있습니다."],
    ["제3자 입력 세션", "cli", { reach: "third-party", trust: "third-party" }, CLI_KEY, "bypass는 소유자 세션에서만 켤 수 있습니다."],
    ["예약 실행 세션", "cli", { reach: "owner-only", trust: "deferred-owner" }, "project:alpha:cron:job-1", "bypass는 소유자 세션에서만 켤 수 있습니다."],
    ["신뢰 좌표를 모르는 세션", "cli", undefined, CLI_KEY, "bypass는 소유자 세션에서만 켤 수 있습니다."],
  ])("PM-14 bypass.set 의 거부는 언어와 무관하다 — %s (T-27·T-28·T-31)", async (_name, channelType, trust, sessionKey, koMessage) => {
    const ko = bypass("ko", channelType, trust);
    const en = bypass("en", channelType, trust);
    const koError = await rejection(ko.set(sessionKey));
    const enError = await rejection(en.set(sessionKey));
    expect(koError).toEqual({ code: "FORBIDDEN", message: koMessage, keys: enError.keys });
    expect(enError.code).toBe("FORBIDDEN");
    expect(HANGUL.test(enError.message)).toBe(false);
    // 어느 언어에서도 켜지지 않았다.
    expect(ko.on.size + en.on.size).toBe(0);
  });

  it("PM-14 소유자 대화 세션의 bypass.set 은 두 언어에서 켜진다 (T-30·T-32)", async () => {
    const results = await Promise.all(
      LOCALES.map(async (locale) => {
        const b = bypass(locale, "cli", OWNER);
        return { response: await b.set(CLI_KEY), on: [...b.on] };
      }),
    );
    // 응답의 text 는 언어를 따른다(명령 통합 D5) — 판정과 나머지 응답 모양은 두 언어에서 같다.
    for (const result of results) expect(result).toEqual({ response: { on: true, text: expect.any(String) }, on: [CLI_KEY] });
  });
});

// ── context.set ─────────────────────────────────────────────────────────────

const KO_CONTEXT: Array<[SessionContextRefusal, string]> = [
  [{ ok: false, reason: "invalid_key", maxKeyLength: 40 }, "키는 영문·숫자·하이픈·언더스코어 1~40자여야 합니다."],
  [{ ok: false, reason: "empty_value" }, "값이 비어 있습니다."],
  [
    { ok: false, reason: "budget_exceeded", budgetChars: 2000, size: 2051 },
    "세션 컨텍스트 예산 2000자를 초과합니다 (요청 후 2051자). /context clear 로 비우거나 값을 줄이세요.",
  ],
  [{ ok: false, reason: "not_owner_session" }, "공유 세션에서는 세션 컨텍스트를 설정할 수 없습니다 (owner 1:1 세션 전용)."],
];

function contextSet(locale: Locale, result: { ok: true } | SessionContextRefusal | undefined) {
  const handlers = buildContextHandlers({
    locale,
    agentService: {} as never,
    logger,
    ...(result !== undefined
      ? {
          sessionContext: {
            setSessionContext: () => result,
            listSessionContext: () => [],
            clearSessionContext: () => undefined,
          },
        }
      : {}),
  });
  return (params: unknown) => handlers["context.set"]!(params) as Promise<Record<string, unknown>>;
}

describe("context.set 거부 문장 (T-20)", () => {
  const params = { sessionKey: "project:alpha:cli:main", key: "ticket", value: "PROJ-1" };

  it.each(KO_CONTEXT)("%j", async (refusal, koMessage) => {
    const ko = await contextSet("ko", refusal)(params);
    const en = await contextSet("en", refusal)(params);
    expect(ko).toEqual({ error: { message: koMessage } });
    expect(Object.keys(en)).toEqual(["error"]);
    const enMessage = (en["error"] as { message: string }).message;
    expect(HANGUL.test(enMessage)).toBe(false);
    // 문장에 든 숫자는 두 언어가 같다.
    expect(enMessage.match(/\d+/g) ?? []).toEqual(koMessage.match(/\d+/g) ?? []);
  });

  it("거부 사유마다 문장이 다르다 — 사유를 빌려 쓰지 않는다", () => {
    for (const locale of LOCALES) {
      const text = handlerText(locale).context;
      const sentences = [text.invalidKey(40), text.emptyValue, text.budgetExceeded(1, 2), text.notOwnerSession, text.unavailable];
      expect(new Set(sentences).size).toBe(sentences.length);
    }
  });

  it("세션 컨텍스트가 조립되지 않았으면 그 언어로 쓸 수 없다고 답한다", async () => {
    expect(await contextSet("ko", undefined)(params)).toEqual({ error: { message: "세션 컨텍스트를 사용할 수 없습니다." } });
    const en = await contextSet("en", undefined)(params);
    expect(HANGUL.test(JSON.stringify(en))).toBe(false);
  });

  it("인자 오류는 통신 규약의 문구(영어 고정)를 그대로 싣는다", async () => {
    for (const locale of LOCALES) {
      expect(await contextSet(locale, { ok: true })({ sessionKey: 1 })).toEqual({
        error: { message: "context.set: sessionKey, key and value (string) are required" },
      });
    }
  });

  it("T-30 성공 응답은 언어에 따라 달라지지 않는다", async () => {
    expect(await contextSet("en", { ok: true })(params)).toEqual(await contextSet("ko", { ok: true })(params));
  });
});

describe("context.inspect 의 행 이름 (T-07·T-52)", () => {
  const inspect = async (locale: Locale) => {
    const handlers = buildContextHandlers({
      locale,
      agentService: { getChatHistory: () => ({ messages: [{ role: "user", text: "hello there", runId: "r1" }] }), getSession: () => undefined } as never,
      logger,
      contextParts: {
        assembleWithParts: async () => ({
          stable: { runtimePrompt: "r".repeat(40), skillsPrompt: "s".repeat(40), projectMd: "p".repeat(40) },
          personal: { structureMd: "", memoryMd: "m".repeat(40), dailyLogs: "d".repeat(40), todoMd: "", projectHealth: "h".repeat(40) },
        }),
      } as never,
      getSessionTrust: () => OWNER,
    });
    return (await handlers["context.inspect"]!({ sessionKey: "project:alpha:cli:main" })) as {
      sections: Array<{ id: string; label: string; tokens: number; percentOfTotal: number; group: string }>;
      totalTokens: number;
    };
  };

  it("수치·순서·id 는 같고 이름만 언어를 따른다", async () => {
    const ko = await inspect("ko");
    const en = await inspect("en");
    const numbers = (r: typeof ko) => r.sections.map(({ label: _label, ...rest }) => rest);
    expect(numbers(en)).toEqual(numbers(ko));
    expect(en.totalTokens).toBe(ko.totalTokens);
    expect(ko.sections.length).toBeGreaterThan(4);
    expect(en.sections.filter((s) => HANGUL.test(s.label))).toEqual([]);
    expect(ko.sections.find((s) => s.id === "dailyLogs")?.label).toBe("일일 로그");
    expect(en.sections.find((s) => s.id === "dailyLogs")?.label).toBe("Daily logs");
  });
});

// ── 파손된 설정 파일에 쓰려 할 때 ──────────────────────────────────────────────

describe("model.set · config.patch — 파손된 설정 파일 (T-29)", () => {
  const BROKEN = '{"providers": {"anthropic": {"apiKey": sk-TESTSECRET-9f3';

  async function attempt(locale: Locale, method: "model.set" | "config.patch") {
    const dir = mkdtempSync(join(tmpdir(), "handler-locale-"));
    const configPath = join(dir, "sponge.config.json");
    writeFileSync(configPath, BROKEN);
    try {
      const handlers =
        method === "model.set"
          ? buildModelHandlers({
              locale,
              modelProfiles: [{ profileId: "p1", provider: "anthropic", model: "claude-x", isDefault: true }],
              logger,
              configPath,
            })
          : buildConfigHandlers({ locale, configPath, logger });
      const params = method === "model.set" ? { profileId: "p1" } : { defaultModel: "p1" };
      const error = (await (handlers[method]!(params) as Promise<unknown>).then(
        () => undefined,
        (err: unknown) => err,
      )) as (Error & { gatewayError?: unknown; cause?: unknown }) | undefined;
      return { error, bytes: readFileSync(configPath, "utf8"), dir };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each(["model.set", "config.patch"] as const)("%s 는 저장을 거부하고 그 언어로 이유를 말한다", async (method) => {
    const ko = await attempt("ko", method);
    const en = await attempt("en", method);
    for (const [locale, result] of [["ko", ko], ["en", en]] as const) {
      expect(result.bytes).toBe(BROKEN);
      expect(result.error).toBeInstanceOf(Error);
      // model.set 은 사유 문장을 화면에 올리도록 전용 코드를 단다(T-1729). config.patch 는 범위 밖이라 코드 없이 그대로.
      if (method === "model.set") {
        expect(result.error?.gatewayError).toEqual({ code: ErrorCodes.CONFIG_WRITE_REFUSED, message: result.error?.message });
      } else {
        expect(result.error?.gatewayError).toBeUndefined();
      }
      expect(result.error?.cause).toBeInstanceOf(ConfigCorruptError);
      expect(result.error?.message.replaceAll(result.dir, "<dir>")).toBe(
        describeConfigCorrupt(result.error?.cause as ConfigCorruptError, locale).replaceAll(result.dir, "<dir>"),
      );
      expect(result.error?.message).not.toContain("TESTSECRET");
    }
    expect(ko.error?.message).toContain("설정 파일이 파손되어 저장을 거부했습니다");
    expect(ko.error?.message).toContain("JSON 문법 오류");
    expect(HANGUL.test(en.error?.message ?? "")).toBe(false);
  });
});
