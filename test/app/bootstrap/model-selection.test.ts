import { describe, expect, it } from "vitest";
import { selectDefaultProfile, wireCompaction } from "../../../src/app/bootstrap/model-selection.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";
import type { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

function profile(overrides: Partial<ModelProfileEntry>): ModelProfileEntry {
  return {
    profileId: "anthropic/claude-x",
    provider: "anthropic",
    model: "claude-x",
    displayName: "Claude X",
    ...overrides,
  } as ModelProfileEntry;
}

describe("selectDefaultProfile — 2단계 우선순위 (T-557: models.primary 은퇴)", () => {
  const profiles = [
    profile({ profileId: "anthropic/claude-a", model: "claude-a" }),
    profile({ profileId: "openai/gpt-b", provider: "openai", model: "gpt-b" }),
    profile({ profileId: "google/gem-c", provider: "google", model: "gem-c" }),
  ];

  it("1순위: 저장된 defaultModel(profileId) 매칭", () => {
    const selected = selectDefaultProfile({
      profiles: profiles.map((p) => ({ ...p })),
      savedDefaultModel: "openai/gpt-b",
    });
    expect(selected?.profileId).toBe("openai/gpt-b");
    expect(selected?.isDefault).toBe(true);
  });

  it("B1 T-557 저장값이 목록에 없으면 첫 번째 사용 가능 모델", () => {
    const selected = selectDefaultProfile({
      profiles: profiles.map((p) => ({ ...p })),
      savedDefaultModel: "gone/x",
    });
    expect(selected?.profileId).toBe("anthropic/claude-a");
  });

  it("2순위: 첫 번째 사용 가능 모델", () => {
    const selected = selectDefaultProfile({
      profiles: profiles.map((p) => ({ ...p })),
      savedDefaultModel: undefined,
    });
    expect(selected?.profileId).toBe("anthropic/claude-a");
  });

  it("후보 없음: undefined 반환, isDefault 마킹 없음", () => {
    expect(
      selectDefaultProfile({ profiles: [], savedDefaultModel: "x" }),
    ).toBeUndefined();
  });

  it("저장된 defaultModel이 매칭 실패(예: provider rename) → 경고 로그 후 fallback", () => {
    const logger = new InMemoryStructuredLogger();
    const selected = selectDefaultProfile({
      profiles: profiles.map((p) => ({ ...p })),
      savedDefaultModel: "anthropic/claude-sonnet-4-6-renamed-away",
      logger,
    });
    expect(selected?.profileId).toBe("anthropic/claude-a");
    const warnings = logger.snapshot().filter((e) => e.level === "warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.event).toBe("model-selection.saved-default-not-found");
    expect(warnings[0]?.["savedDefaultModel"]).toBe(
      "anthropic/claude-sonnet-4-6-renamed-away",
    );
  });

  it("savedDefaultModel 미지정(undefined) → 경고 없음", () => {
    const logger = new InMemoryStructuredLogger();
    selectDefaultProfile({
      profiles: profiles.map((p) => ({ ...p })),
      savedDefaultModel: undefined,
      logger,
    });
    expect(logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(0);
  });
});

describe("wireCompaction — default 프로필 조건부 배선", () => {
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
      defaultProfile: profile({}),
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
      defaultProfile: profile({}),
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
      defaultProfile: profile({}),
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
      defaultProfile: undefined,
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
      defaultProfile: undefined,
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
      defaultProfile: profile({}),
      logger,
    });
    expect(logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(0);
  });
});
