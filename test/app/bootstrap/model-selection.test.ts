import { describe, expect, it } from "vitest";
import { wireCompaction } from "../../../src/app/bootstrap/model-selection.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

describe("wireCompaction — 기본 모델 조건부 배선", () => {
  const PROMPT = { body: "SUMMARY_PROMPT_MARKER" };

  it("W-1 넘긴 요약 지시문이 압축 요청까지 그대로 간다", async () => {
    let injected: CompactionManager | undefined;
    const messages: string[] = [];
    wireCompaction({
      runtime: { setCompactionManager: (m) => { injected = m; } },
      execute: async (input) => {
        messages.push(input.turn);
        return { assistantText: "summary" };
      },
      prompt: PROMPT,
      languageFor: () => "Korean",
      resolveDefaultModel: async () => ({ provider: "anthropic", model: "claude-a" }),
      logger: new InMemoryStructuredLogger(),
    });
    await injected?.compact({ sessionId: "s1", sessionKey: normalizeStoreSessionKey("s1") }, [{ role: "user", content: "hi" }]);
    expect(messages).toEqual(["SUMMARY_PROMPT_MARKER"]);
  });

  it("AS-2 languageFor 는 배선 때가 아니라 압축 때, 그 세션 키로 불린다", async () => {
    let injected: CompactionManager | undefined;
    const asked: string[] = [];
    const messages: string[] = [];
    wireCompaction({
      runtime: { setCompactionManager: (m) => { injected = m; } },
      execute: async (input) => {
        messages.push(input.turn);
        return { assistantText: "summary" };
      },
      prompt: { body: "SUMMARY in {{outputLanguage}}" },
      languageFor: (sessionKey) => {
        asked.push(sessionKey);
        return `LANG(${sessionKey})`;
      },
      resolveDefaultModel: async () => ({ provider: "anthropic", model: "claude-a" }),
      logger: new InMemoryStructuredLogger(),
    });
    expect(asked).toEqual([]);

    await injected?.compact({ sessionId: "id-a", sessionKey: normalizeStoreSessionKey("project:a:main") }, [{ role: "user", content: "hi" }]);

    expect(asked).toEqual(["project:a:main"]);
    expect(messages).toEqual(["SUMMARY in LANG(project:a:main)"]);
  });

  it("default 프로필이 있으면 CompactionManager를 runtime에 주입", () => {
    let injected: CompactionManager | undefined;
    wireCompaction({
      runtime: { setCompactionManager: (m) => { injected = m; } },
      execute: async () => ({}),
      prompt: PROMPT,
      languageFor: () => "Korean",
      resolveDefaultModel: async () => ({ provider: "anthropic", model: "claude-a" }),
      logger: new InMemoryStructuredLogger(),
    });
    expect(injected).toBeDefined();
  });

  it("default 프로필이 없으면 아무것도 주입하지 않음", () => {
    let called = false;
    wireCompaction({
      runtime: { setCompactionManager: () => { called = true; } },
      execute: async () => ({}),
      prompt: PROMPT,
      languageFor: () => "Korean",
      resolveDefaultModel: undefined,
      logger: new InMemoryStructuredLogger(),
    });
    expect(called).toBe(false);
  });

  it("default 프로필이 없으면 원인·영향을 담은 warn 로그를 남긴다", () => {
    const logger = new InMemoryStructuredLogger();
    wireCompaction({
      runtime: { setCompactionManager: () => {} },
      execute: async () => ({}),
      prompt: PROMPT,
      languageFor: () => "Korean",
      resolveDefaultModel: undefined,
      logger,
    });
    const warnings = logger.snapshot().filter((e) => e.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.event).toBe("compaction.disabled.no-default-profile");
  });

  it("default 프로필이 있으면 warn 로그를 남기지 않는다 (회귀)", () => {
    const logger = new InMemoryStructuredLogger();
    wireCompaction({
      runtime: { setCompactionManager: () => {} },
      execute: async () => ({}),
      prompt: PROMPT,
      languageFor: () => "Korean",
      resolveDefaultModel: async () => ({ provider: "anthropic", model: "claude-a" }),
      logger,
    });
    expect(logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(0);
  });

  it("T-2167 S3 요약마다 기본 모델을 다시 물어 그 업체·모델로 부른다", async () => {
    let injected: CompactionManager | undefined;
    const used: string[] = [];
    let current = { provider: "google", model: "gemini-9-flash" };
    wireCompaction({
      runtime: { setCompactionManager: (m) => { injected = m; } },
      execute: async (input) => {
        used.push(`${input.provider}/${input.model}`);
        return { assistantText: "summary" };
      },
      prompt: PROMPT,
      languageFor: () => "Korean",
      resolveDefaultModel: async () => current,
      logger: new InMemoryStructuredLogger(),
    });
    const session = { sessionId: "s1", sessionKey: normalizeStoreSessionKey("s1") };
    await injected!.compact(session, [{ role: "user", content: "hi" }]);
    current = { provider: "anthropic", model: "claude-b" };
    await injected!.compact(session, [{ role: "user", content: "hi" }]);
    expect(used).toEqual(["google/gemini-9-flash", "anthropic/claude-b"]);
  });

  it("T-2167 S2 기본 모델을 풀지 못하면 모델을 부르지 않고 실패로 답한다", async () => {
    let injected: CompactionManager | undefined;
    let calls = 0;
    wireCompaction({
      runtime: { setCompactionManager: (m) => { injected = m; } },
      execute: async () => {
        calls += 1;
        return { assistantText: "summary" };
      },
      prompt: PROMPT,
      languageFor: () => "Korean",
      resolveDefaultModel: async () => undefined,
      logger: new InMemoryStructuredLogger(),
    });
    const entries = [{ role: "user" as const, content: "hi" }];
    const result = await injected!.compact({ sessionId: "s1", sessionKey: normalizeStoreSessionKey("s1") }, entries, { onSummaryFailure: "fail" });
    expect(result).toMatchObject({ ok: false, summaryFailure: "no-model" });
    expect(entries).toEqual([{ role: "user", content: "hi" }]);
    expect(calls).toBe(0);
  });
});
