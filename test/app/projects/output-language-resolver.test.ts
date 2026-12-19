/**
 * 결과물 언어 리졸버 — 누가 사용자 프로필을 읽어도 되는가 (명세 PM-25·PM-20,
 * run 20261019_output-language-preference §5 OR-1~OR-7·LS-K2).
 *
 * 프로필 저장소는 호출을 세는 가짜다. PM-25 케이스는 결과 언어만이 아니라 `read` 가 **한 번도** 불리지 않았음을 본다 —
 * 읽고 버리는 구현도 값이 새는 길을 연다.
 */
import { describe, expect, it } from "vitest";
import { createLlmCompactionStrategy } from "../../../src/app/compaction/llm-strategy.js";
import { createOutputLanguageResolver } from "../../../src/app/projects/output-language-resolver.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import type { AttemptInput } from "../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { realPrompts } from "../../helpers/prompt-templates.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

const PROFILE = "# User\n\n- Name: 태\n- Language and tone: English, short\n";
const NOTE = 'the language named in the user\'s note "English, short"';

const LIVE_OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const SCHEDULED: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const GROUP: SessionTrust = { reach: "third-party", trust: "third-party" };

function makeProfile(content: () => string | undefined) {
  const calls = { read: 0, write: 0 };
  const store = {
    read: () => {
      calls.read += 1;
      return content();
    },
    write: () => {
      calls.write += 1;
      return { ok: true as const };
    },
  };
  return { store, calls };
}

function makeResolver(options: {
  content?: () => string | undefined;
  trusts?: Record<string, SessionTrust>;
} = {}) {
  const profile = makeProfile(options.content ?? (() => PROFILE));
  const logger = new InMemoryStructuredLogger();
  const resolver = createOutputLanguageResolver({
    locale: "ko",
    profile: profile.store,
    getSessionTrust: (sessionKey) => options.trusts?.[sessionKey],
    logger,
  });
  return { resolver, calls: profile.calls, logger };
}

const warnings = (logger: InMemoryStructuredLogger) => logger.snapshot().filter((entry) => entry.level === "warn");

describe("createOutputLanguageResolver — forOwner (유지보수 작업)", () => {
  it("OR-1 프로필에 메모가 있으면 그 메모를 가리킨다", () => {
    expect(makeResolver().resolver.forOwner()).toBe(NOTE);
  });

  it("OR-2 프로필 파일이 없거나 칸이 비면 표시 언어다", () => {
    expect(makeResolver({ content: () => undefined }).resolver.forOwner()).toBe("Korean");
    expect(makeResolver({ content: () => "# User\n\n- Language and tone:\n" }).resolver.forOwner()).toBe("Korean");
  });

  it("OR-2b 프로필 저장소가 없으면 표시 언어다", () => {
    const resolver = createOutputLanguageResolver({
      locale: "en",
      profile: undefined,
      getSessionTrust: () => LIVE_OWNER,
      logger: new InMemoryStructuredLogger(),
    });
    expect(resolver.forOwner()).toBe("English");
    expect(resolver.forSession("k")).toBe("English");
  });

  it("OR-7 부를 때마다 다시 읽는다 — 대화 중에 바뀐 메모가 다음 호출에 반영된다", () => {
    let content = PROFILE;
    const { resolver } = makeResolver({ content: () => content });
    expect(resolver.forOwner()).toBe(NOTE);
    content = PROFILE.replace("English, short", "日本語");
    expect(resolver.forOwner()).toBe('the language named in the user\'s note "日本語"');
  });
});

describe("createOutputLanguageResolver — forSession (압축)", () => {
  it("OR-3c 소유자가 지금 말하는 세션은 메모를 따른다", () => {
    const { resolver, calls } = makeResolver({ trusts: { owner: LIVE_OWNER } });
    expect(resolver.forSession("owner")).toBe(NOTE);
    expect(calls.read).toBe(1);
  });

  it("PM-25 예약 실행 세션의 압축 언어는 프로필을 읽지 않고 표시 언어다", () => {
    const { resolver, calls } = makeResolver({ trusts: { cron: SCHEDULED } });
    expect(resolver.forSession("cron")).toBe("Korean");
    expect(calls.read).toBe(0);
  });

  it("OR-3b 제3자 입력 세션(그룹)도 프로필을 읽지 않는다", () => {
    const { resolver, calls } = makeResolver({ trusts: { group: GROUP } });
    expect(resolver.forSession("group")).toBe("Korean");
    expect(calls.read).toBe(0);
  });

  it("PM-25 신뢰를 모르는 세션은 프로필을 읽지 않는다", () => {
    const { resolver, calls } = makeResolver({ trusts: {} });
    expect(resolver.forSession("unknown")).toBe("Korean");
    expect(calls.read).toBe(0);
  });

  it("OR-5 프로필 읽기가 실패하면 표시 언어로 가고 warn 을 한 번 남긴다 — 예외는 밖으로 나가지 않는다", () => {
    const { resolver, logger } = makeResolver({
      content: () => {
        throw new Error("EACCES: permission denied");
      },
      trusts: { owner: LIVE_OWNER },
    });
    expect(resolver.forSession("owner")).toBe("Korean");
    expect(resolver.forOwner()).toBe("Korean");
    const warned = warnings(logger);
    expect(warned).toHaveLength(2);
    expect(warned[0]?.event).toBe("output_language.user_profile_unreadable");
    expect(JSON.stringify(warned[0])).toContain("EACCES");
  });

  it("OR-5b 읽기가 성공하는 경로는 로그를 남기지 않는다", () => {
    const { resolver, logger } = makeResolver({ trusts: { owner: LIVE_OWNER } });
    resolver.forOwner();
    resolver.forSession("owner");
    expect(logger.snapshot()).toHaveLength(0);
  });

  it("PM-20 언어 리졸버는 사용자 프로필에 쓰지 않는다", () => {
    const { resolver, calls } = makeResolver({ trusts: { owner: LIVE_OWNER, cron: SCHEDULED } });
    resolver.forOwner();
    resolver.forSession("owner");
    resolver.forSession("cron");
    resolver.forSession("unknown");
    expect(calls.write).toBe(0);
  });
});

describe("압축 지시문과 리졸버", () => {
  it("PM-25 예약 실행 세션의 압축 지시문에 프로필 값이 없다", async () => {
    const MARK = "PROFILE-SECRET-MARK";
    const { resolver, calls } = makeResolver({
      content: () => `# User\n\n- Language and tone: ${MARK}\n`,
      trusts: { [normalizeStoreSessionKey("cron")]: SCHEDULED, [normalizeStoreSessionKey("owner")]: LIVE_OWNER },
    });
    const messages: string[] = [];
    const strategy = createLlmCompactionStrategy({
      executor: (input: AttemptInput) => {
        messages.push(input.turn);
        return { assistantText: "요약" };
      },
      provider: "p",
      model: "m",
      prompt: realPrompts().compaction,
      languageFor: (sessionKey) => resolver.forSession(sessionKey),
    });
    const entries = [{ role: "user" as const, content: "안녕" }];

    await strategy.summarise(entries, { sessionKey: normalizeStoreSessionKey("cron") });
    expect(messages[0]).not.toContain(MARK);
    expect(messages[0]).toContain("Write the summary in Korean,");
    expect(calls.read).toBe(0);

    // 대조군: 같은 프로필, 소유자 세션이면 들어간다 — 표식이 정말 닿을 수 있는 값이었다.
    await strategy.summarise(entries, { sessionKey: normalizeStoreSessionKey("owner") });
    expect(messages[1]).toContain(MARK);
  });
});
