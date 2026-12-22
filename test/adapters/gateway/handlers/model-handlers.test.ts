import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { buildModelHandlers } from "../../../../src/adapters/gateway/handlers/model-handlers.js";
import { createProfilesAccessor } from "../../../../src/platform/models/profiles-accessor.js";
import { ContextWindowRegistry } from "../../../../src/platform/models/context-window-registry.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { ModelSetResult } from "../../../../src/contracts/gateway/payloads.js";
import { loadDefaultModel, saveDefaultModel } from "../../../../src/platform/config/model-config.js";
import { ConfigCorruptError, ConfigNewerError, describeConfigCorrupt } from "../../../../src/platform/config/config-file.js";
import { configFileText } from "../../../../src/platform/config/config-file-text.js";
import { ErrorCodes } from "../../../../src/contracts/gateway/frames.js";
import { readFileSync, writeFileSync } from "node:fs";
import { PROVIDER_DESCRIPTORS } from "../../../../src/contracts/providers/descriptor.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_13, SHOWN_6, claude13, idsOf, shownWith } from "../../../helpers/claude-models.js";

const logger = new InMemoryStructuredLogger();

describe("createProfilesAccessor — claudecode는 별칭만", () => {
  it("anthropic 라이브 목록에 신규 모델이 생겨도 cc- 고정 ID가 생기지 않는다", async () => {
    const staticCc = { profileId: "cc-sonnet", provider: "claudecode", model: "cc-sonnet", isDefault: false };
    const live = { profileId: "claude-sonnet-9", provider: "anthropic", model: "claude-sonnet-9", isDefault: false };
    const accessor = createProfilesAccessor({
      modelProfiles: [staticCc],
      fetchProfiles: async () => [live],
      logger,
    });
    const { profiles } = await accessor.getProfiles();
    expect(profiles.filter((p) => p.provider === "claudecode").map((p) => p.profileId)).toEqual(["cc-sonnet"]);
    expect(profiles.map((p) => p.profileId)).toContain("claude-sonnet-9");
  });
});

describe("T-130 STATIC_PROVIDER_NAMES (기술자 modelListing)", () => {
  it("C-31 정적 provider 는 기술자 modelListing==='static' 에서 나오고 값은 claudecode 와 openai-chat 업체 5개 + anthropic-messages 업체 2개", async () => {
    expect(PROVIDER_DESCRIPTORS.filter((d) => d.modelListing === "static").map((d) => d.id)).toEqual(["claudecode", "openrouter", "deepseek", "groq", "together", "fireworks", "minimax", "kimi-coding"]);
    // 캐시된(낡은) claudecode 항목은 매번 현재 코드의 정적 항목으로 바뀌고, 다른 provider 는 가져온 그대로 둔다.
    const staleCc = { profileId: "cc-stale", provider: "claudecode", model: "cc-stale", isDefault: false };
    const currentCc = { profileId: "cc-sonnet", provider: "claudecode", model: "cc-sonnet", isDefault: false };
    const live = { profileId: "gpt-live", provider: "openai", model: "gpt-live", isDefault: false };
    const accessor = createProfilesAccessor({
      modelProfiles: [currentCc],
      fetchProfiles: async () => [staleCc, live],
      logger,
    });
    const { profiles } = await accessor.getProfiles();
    expect(profiles.map((p) => p.profileId).sort()).toEqual(["cc-sonnet", "gpt-live"]);
  });
});

describe("createProfilesAccessor — 학습한 컨텍스트 창", () => {
  const staticCc = { profileId: "cc-sonnet", provider: "claudecode", model: "cc-sonnet", isDefault: false, contextWindow: 1_000_000 };

  it("학습 전에는 정적 값, 학습 후에는 실측값이 목록·getContextWindow 모두에 반영된다", async () => {
    const learned = new ContextWindowRegistry();
    const accessor = createProfilesAccessor({ modelProfiles: [staticCc], logger, learnedContextWindows: learned });
    expect(accessor.getContextWindow("cc-sonnet")).toBe(1_000_000);

    learned.learn("cc-sonnet", 400_000);
    expect(accessor.getContextWindow("cc-sonnet")).toBe(400_000);
    expect((await accessor.getProfiles()).profiles[0]?.contextWindow).toBe(400_000);
    expect(accessor.getCachedProfiles()?.[0]?.contextWindow).toBe(400_000);
    // 원본(registry가 공유하는 정적 객체)은 건드리지 않는다.
    expect(staticCc.contextWindow).toBe(1_000_000);
  });

  it("fetch 경로에서도 profileId·model 어느 쪽으로든 찾고, 캐시된 값보다 학습값이 우선한다", async () => {
    const learned = new ContextWindowRegistry();
    const live = { profileId: "claude-sonnet-5-5", provider: "anthropic", model: "claude-sonnet-5-5", isDefault: false, contextWindow: 200_000 };
    const accessor = createProfilesAccessor({
      modelProfiles: [staticCc],
      fetchProfiles: async () => [live],
      logger,
      learnedContextWindows: learned,
    });
    await accessor.getProfiles();
    expect(accessor.getContextWindow("claude-sonnet-5-5")).toBe(200_000);
    learned.learn("claude-sonnet-5-5", 1_000_000);
    expect(accessor.getContextWindow("claude-sonnet-5-5")).toBe(1_000_000);
  });

  it("모르는 모델은 undefined", () => {
    const accessor = createProfilesAccessor({ modelProfiles: [staticCc], logger });
    expect(accessor.getContextWindow("nope")).toBeUndefined();
  });
});

describe("model-handlers — models.list", () => {
  it("modelProfiles 없으면 빈 배열 반환", async () => {
    const handlers = buildModelHandlers({ locale: "ko", modelProfiles: [], logger });
    const result = await handlers["models.list"]!({}) as Record<string, unknown>;
    expect(result["models"]).toEqual([]);
  });

  it("주입된 modelProfiles 반환", async () => {
    const profiles = [
      { profileId: "claude-sonnet-5", provider: "anthropic", model: "claude-sonnet-5", isDefault: true },
      { profileId: "gpt-4o", provider: "openai", model: "gpt-4o", isDefault: false },
    ];
    const handlers = buildModelHandlers({ locale: "ko", modelProfiles: profiles, logger });
    const result = await handlers["models.list"]!({}) as Record<string, unknown>;
    expect(result["models"]).toEqual(profiles);
  });

  it("저장된 defaultModel이 라이브 프로필 목록에 없으면(provider rename 등) 경고 로그 + 첫 프로필로 fallback", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "model-handlers-test-"));
    const configPath = join(tmpDir, "sponge.config.json");
    try {
      await saveDefaultModel(configPath, "claude-sonnet-4-6-renamed-away");
      const localLogger = new InMemoryStructuredLogger();
      const liveProfiles = [
        { profileId: "claude-sonnet-5", provider: "anthropic", model: "claude-sonnet-5", isDefault: false },
        { profileId: "gpt-4o", provider: "openai", model: "gpt-4o", isDefault: false },
      ];
      const handlers = buildModelHandlers({ locale: "ko",
        modelProfiles: [],
        fetchProfiles: async () => liveProfiles,
        configPath,
        logger: localLogger,
      });
      const result = await handlers["models.list"]!({}) as { models: Array<{ profileId: string; isDefault: boolean }> };
      expect(result.models[0]?.profileId).toBe("claude-sonnet-5");
      expect(result.models[0]?.isDefault).toBe(true);
      const warnings = localLogger.snapshot().filter((e) => e.level === "warn");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.event).toBe("models.saved-default-not-found");
      expect(warnings[0]?.["savedDefaultModel"]).toBe("claude-sonnet-4-6-renamed-away");
      // LOG-7 — 로그의 문장은 영어로 고정이다. RPC 응답은 위 단언 그대로다.
      expect(String(warnings[0]?.["message"])).not.toMatch(/[가-힣]/);
      expect(String(warnings[0]?.["message"])).toContain("profile list");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("caludecode처럼 fetchFn 없는 provider는 TTL 캐시가 살아있어도 항상 최신 modelProfiles로 교체", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "model-handlers-test-"));
    const cachePath = join(tmpDir, "model-cache.json");
    try {
      // 구버전 코드로 뜬 프로세스가 남긴 stale 캐시를 흉내낸다.
      const staleClaudecodeEntry = { profileId: "cc-claude-sonnet-4-6", provider: "claudecode", model: "cc-claude-sonnet-4-6", isDefault: true };
      const cachedGoogleEntry = { profileId: "gemini-2.5-pro", provider: "google", model: "gemini-2.5-pro", isDefault: false };
      await rm(cachePath, { force: true });
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        cachePath,
        JSON.stringify({ profiles: [staleClaudecodeEntry, cachedGoogleEntry], fetchedAt: Date.now(), providers: ["claudecode", "google"] }),
        "utf-8",
      );

      // 현재 코드 기준 static 목록(예: registry가 sonnet-5로 갱신된 상태).
      const currentClaudecodeEntry = { profileId: "cc-claude-sonnet-5", provider: "claudecode", model: "cc-claude-sonnet-5", isDefault: true };
      const accessor = createProfilesAccessor({
        modelProfiles: [currentClaudecodeEntry],
        fetchProfiles: async () => [staleClaudecodeEntry, cachedGoogleEntry],
        logger,
        modelCache: { path: cachePath, enabledProviders: ["claudecode", "google"] },
      });

      const { profiles } = await accessor.getProfiles();
      expect(profiles.find((p) => p.provider === "claudecode")?.profileId).toBe("cc-claude-sonnet-5");
      expect(profiles.some((p) => p.profileId === "cc-claude-sonnet-4-6")).toBe(false);
      // google(fetchFn 있음)은 여전히 캐시된 값을 그대로 사용.
      expect(profiles.find((p) => p.provider === "google")?.profileId).toBe("gemini-2.5-pro");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("model-handlers — model.set", () => {
  const profiles = [
    { profileId: "claude-sonnet-5", provider: "anthropic", model: "claude-sonnet-5", isDefault: true },
    { profileId: "gpt-4o", provider: "openai", model: "gpt-4o", isDefault: false },
  ];

  it("유효한 profileId → ModelSetResult 반환", async () => {
    const handlers = buildModelHandlers({ locale: "ko", modelProfiles: profiles, logger });
    const result = await handlers["model.set"]!({ profileId: "gpt-4o" }) as ModelSetResult;
    expect(result.profileId).toBe("gpt-4o");
    expect(result.model).toBe("gpt-4o");
    expect(result.provider).toBe("openai");
  });

  it("잘못된 profileId → INVALID_REQUEST 에러", async () => {
    const handlers = buildModelHandlers({ locale: "ko", modelProfiles: profiles, logger });
    await expect(handlers["model.set"]!({ profileId: "unknown-model" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("빈 profileId → INVALID_REQUEST 에러", async () => {
    const handlers = buildModelHandlers({ locale: "ko", modelProfiles: profiles, logger });
    await expect(handlers["model.set"]!({ profileId: "" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("configPath 있으면 saveDefaultModel 호출", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "model-handlers-test-"));
    const configPath = join(tmpDir, "sponge.config.json");
    try {
      const handlers = buildModelHandlers({ locale: "ko", modelProfiles: profiles, logger, configPath });
      await handlers["model.set"]!({ profileId: "gpt-4o" });
      const saved = await loadDefaultModel(configPath);
      expect(saved).toBe("gpt-4o");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("configPath 없으면 저장 없이 결과만 반환", async () => {
    const handlers = buildModelHandlers({ locale: "ko", modelProfiles: profiles, logger });
    const result = await handlers["model.set"]!({ profileId: "claude-sonnet-5" }) as ModelSetResult;
    expect(result.profileId).toBe("claude-sonnet-5");
    // configPath 없으면 에러 없이 정상 처리
  });

  it("T1532 G1 저장 로그는 공용 이름 config.default_model.saved 하나, gateway.model.set 은 없다", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "model-handlers-g1-"));
    const configPath = join(tmpDir, "sponge.config.json");
    const own = new InMemoryStructuredLogger();
    try {
      const handlers = buildModelHandlers({ locale: "ko", modelProfiles: profiles, logger: own, configPath });
      const result = (await handlers["model.set"]!({ profileId: "gpt-4o" })) as ModelSetResult;
      expect(result.profileId).toBe("gpt-4o");
      expect(own.snapshot().filter((e) => e.event === "config.default_model.saved")).toHaveLength(1);
      expect(own.snapshot().filter((e) => e.event === "gateway.model.set")).toHaveLength(0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("T1532 G2 손상된 설정이면 표시 언어 문장의 CONFIG_WRITE_REFUSED 오류를 던지고 cause 는 ConfigCorruptError, 경고 로그 1건 (T-1729 H1)", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "model-handlers-g2-"));
    const configPath = join(tmpDir, "sponge.config.json");
    writeFileSync(configPath, '{"defaultModel": broken');
    const own = new InMemoryStructuredLogger();
    try {
      const handlers = buildModelHandlers({ locale: "ko", modelProfiles: profiles, logger: own, configPath });
      const err = await handlers["model.set"]!({ profileId: "gpt-4o" }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).cause).toBeInstanceOf(ConfigCorruptError);
      expect((err as Error).message).toBe(describeConfigCorrupt((err as Error).cause as ConfigCorruptError, "ko"));
      expect((err as { gatewayError?: unknown }).gatewayError).toEqual({
        code: ErrorCodes.CONFIG_WRITE_REFUSED,
        message: (err as Error).message,
      });
      expect(own.snapshot().filter((e) => e.event === "config.default_model.save_failed")).toHaveLength(1);
      expect(readFileSync(configPath, "utf-8")).toBe('{"defaultModel": broken');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("T-1615 MH1 더 새 빌드가 쓴 설정이면 표시 언어의 writeRejectedNewer 문장·CONFIG_WRITE_REFUSED 로 거부하고 파일을 그대로 둔다 (T-1729 H2)", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "model-handlers-mh1-"));
    const configPath = join(tmpDir, "sponge.config.json");
    const text = JSON.stringify({ version: 2, defaultModel: "claude-sonnet-5" });
    writeFileSync(configPath, text);
    try {
      const handlers = buildModelHandlers({ locale: "en", modelProfiles: profiles, logger, configPath });
      const err = await handlers["model.set"]!({ profileId: "gpt-4o" }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).cause).toBeInstanceOf(ConfigNewerError);
      expect((err as Error).message).toBe(configFileText("en").writeRejectedNewer(configPath, 2, 1));
      expect((err as { gatewayError?: unknown }).gatewayError).toEqual({
        code: ErrorCodes.CONFIG_WRITE_REFUSED,
        message: configFileText("en").writeRejectedNewer(configPath, 2, 1),
      });
      expect(readFileSync(configPath, "utf-8")).toBe(text);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// 주입 시계(T-133) — 모델 목록 캐시의 TTL 과 fetchedAt 은 `nowMs` 만 본다. 값은 실시계와 먼 숫자를 쓴다.
describe("createProfilesAccessor — 모델 목록 캐시 주입 시계", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const T0 = 1_000_000;

  function makeCountingAccessor(options: { nowMs?: () => number; modelCache?: { path: string; enabledProviders: string[] } } = {}) {
    const calls = { fetch: 0 };
    let models = ["claude-sonnet-first"];
    const accessor = createProfilesAccessor({
      modelProfiles: [],
      fetchProfiles: async () => {
        calls.fetch += 1;
        return models.map((m) => ({ profileId: m, provider: "anthropic", model: m, isDefault: false }));
      },
      logger,
      ...options,
    });
    return {
      accessor,
      calls,
      setModels: (next: string[]) => {
        models = next;
      },
    };
  }

  const ids = async (accessor: ReturnType<typeof createProfilesAccessor>) =>
    (await accessor.getProfiles()).profiles.map((p) => p.profileId);

  it("MH-01 TTL 안에서는 다시 조회하지 않는다", async () => {
    const clock = { t: T0 };
    const { accessor, calls } = makeCountingAccessor({ nowMs: () => clock.t });
    const first = await ids(accessor);
    clock.t = T0 + DAY - 1;
    const second = await ids(accessor);
    expect(calls.fetch).toBe(1);
    expect(second).toEqual(first);
  });

  it("MH-02 TTL 이 지나면 다시 조회해 새 목록을 쓴다", async () => {
    const clock = { t: T0 };
    const { accessor, calls, setModels } = makeCountingAccessor({ nowMs: () => clock.t });
    await ids(accessor);
    setModels(["claude-sonnet-second"]);
    clock.t = T0 + DAY + 1;
    expect(await ids(accessor)).toEqual(["claude-sonnet-second"]);
    expect(calls.fetch).toBe(2);
  });

  it("MH-03 경과가 TTL 과 정확히 같으면 만료다", async () => {
    const clock = { t: T0 };
    const { accessor, calls } = makeCountingAccessor({ nowMs: () => clock.t });
    await ids(accessor);
    clock.t = T0 + DAY;
    await ids(accessor);
    expect(calls.fetch).toBe(2);
  });

  it("MH-04 캐시 파일의 fetchedAt 은 주입 시계 값이고 키는 셋뿐이다", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "model-handlers-clock-"));
    const cachePath = join(tmpDir, "model-cache.json");
    try {
      const { accessor } = makeCountingAccessor({ nowMs: () => 77_000, modelCache: { path: cachePath, enabledProviders: ["anthropic"] } });
      await accessor.getProfiles();
      const file = JSON.parse(readFileSync(cachePath, "utf-8")) as Record<string, unknown>;
      expect(Object.keys(file).sort()).toEqual(["fetchedAt", "profiles", "providers"]);
      expect(file["fetchedAt"]).toBe(77_000);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("MH-05 nowMs 를 주지 않으면 Date.now 를 쓴다", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "model-handlers-clock-"));
    const cachePath = join(tmpDir, "model-cache.json");
    try {
      const before = Date.now();
      const { accessor, calls } = makeCountingAccessor({ modelCache: { path: cachePath, enabledProviders: ["anthropic"] } });
      await accessor.getProfiles();
      await accessor.getProfiles();
      expect(calls.fetch).toBe(1);
      const file = JSON.parse(readFileSync(cachePath, "utf-8")) as { fetchedAt: number };
      expect(file.fetchedAt).toBeGreaterThanOrEqual(before);
      expect(file.fetchedAt).toBeLessThanOrEqual(Date.now());
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// T-137 — models the user added in the config (`providers.<id>.models`)
describe("T-137 직접 입력 models — 접근자와 model.set", () => {
  const added = {
    profileId: "openrouter:x-ai/grok-4",
    provider: "openrouter",
    model: "x-ai/grok-4",
    isDefault: false,
  };
  // A live-listed provider (openai): its added model is only in the accessor via addedProfiles, not via the static replacement.
  const addedLive = { profileId: "openai:my-tuned", provider: "openai", model: "my-tuned", isDefault: false };
  const cachedOpenai = { profileId: "gpt-cached", provider: "openai", model: "gpt-cached", isDefault: false };

  it("M7 직접 입력한 모델의 profileId 로 model.set 이 받아들여지고, 목록에 없는 id 는 여전히 거부된다", async () => {
    const handlers = buildModelHandlers({ locale: "ko", modelProfiles: [cachedOpenai, added], logger });
    const result = (await handlers["model.set"]!({ profileId: "openrouter:x-ai/grok-4" })) as ModelSetResult;
    expect(result).toMatchObject({ profileId: "openrouter:x-ai/grok-4", provider: "openrouter", model: "x-ai/grok-4" });
    await expect(handlers["model.set"]!({ profileId: "openrouter:not-listed" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("A1 신선한 캐시에 없는 추가 모델도 getProfiles 에 한 번 나온다 (캐시 24시간이 설정 변경을 가리지 않는다)", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "model-handlers-added-"));
    const cachePath = join(tmpDir, "model-cache.json");
    try {
      // A cache written before the model was added to the config: fresh, and it lacks the added model.
      const fetchedAt = Date.now();
      writeFileSync(cachePath, JSON.stringify({ profiles: [cachedOpenai], fetchedAt, providers: ["openai"] }), "utf-8");
      let fetched = 0;
      const accessor = createProfilesAccessor({
        modelProfiles: [addedLive],
        fetchProfiles: async () => {
          fetched += 1;
          return [];
        },
        logger,
        modelCache: { path: cachePath, enabledProviders: ["openai"] },
        addedProfiles: [addedLive],
      });
      for (let i = 0; i < 2; i++) {
        const { profiles } = await accessor.getProfiles();
        expect(profiles.map((p) => p.profileId).sort()).toEqual(["gpt-cached", "openai:my-tuned"]);
      }
      expect(fetched).toBe(0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("A2 추가 모델이 이미 목록(정적 provider 항목)에 있으면 중복되지 않고, 주지 않으면 이전과 같다", async () => {
    const withAdded = createProfilesAccessor({
      modelProfiles: [added],
      fetchProfiles: async () => [cachedOpenai],
      logger,
      addedProfiles: [added],
    });
    expect((await withAdded.getProfiles()).profiles.filter((p) => p.profileId === added.profileId)).toHaveLength(1);

    const without = createProfilesAccessor({
      modelProfiles: [],
      fetchProfiles: async () => [cachedOpenai],
      logger,
    });
    expect((await without.getProfiles()).profiles.map((p) => p.profileId)).toEqual(["gpt-cached"]);
  });

  it("A3 호출마다 복사본을 돌려준다 — 한 호출의 변경(isDefault)이 다음 호출에 새지 않는다", async () => {
    const accessor = createProfilesAccessor({
      modelProfiles: [],
      fetchProfiles: async () => [cachedOpenai],
      logger,
      addedProfiles: [added],
    });
    const first = (await accessor.getProfiles()).profiles.find((p) => p.profileId === added.profileId)!;
    first.isDefault = true;
    first.contextWindow = 1;
    expect(added.isDefault).toBe(false);
    const second = (await accessor.getProfiles()).profiles.find((p) => p.profileId === added.profileId)!;
    expect(second.isDefault).toBe(false);
    expect(second.contextWindow).toBeUndefined();
  });
});

describe("T-138 로컬 모델 서버가 켜지면 기동 갱신은 캐시 나이를 무시한다 (refetchOnStart)", () => {
  const HOUR = 60 * 60 * 1000;
  const NOW = 50_000_000;
  const entry = (model: string) => ({ profileId: model, provider: "ollama", model, isDefault: false });

  async function withCache(run: (cachePath: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "model-handlers-refetch-"));
    const cachePath = join(dir, "model-cache.json");
    writeFileSync(cachePath, JSON.stringify({ profiles: [entry("old")], fetchedAt: NOW - HOUR, providers: ["ollama"] }), "utf-8");
    try {
      await run(cachePath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  function accessorWith(cachePath: string, refetchOnStart: boolean) {
    const calls = { fetch: 0 };
    const accessor = createProfilesAccessor({
      modelProfiles: [],
      fetchProfiles: async () => {
        calls.fetch += 1;
        return [entry("llama3.1")];
      },
      logger,
      modelCache: { path: cachePath, enabledProviders: ["ollama"] },
      nowMs: () => NOW,
      refetchOnStart,
    });
    return { accessor, calls };
  }

  it("T-138 L22 refetchOnStart true + 캐시 나이 1시간 → 첫 getProfiles 가 fetch 1회 · 캐시 교체 · 이후 호출은 캐시", async () => {
    await withCache(async (cachePath) => {
      const { accessor, calls } = accessorWith(cachePath, true);
      expect((await accessor.getProfiles()).profiles.map((p) => p.profileId)).toEqual(["llama3.1"]);
      expect(calls.fetch).toBe(1);
      const file = JSON.parse(readFileSync(cachePath, "utf-8")) as { profiles: Array<{ profileId: string }>; fetchedAt: number };
      expect(file.profiles.map((p) => p.profileId)).toEqual(["llama3.1"]);
      expect(file.fetchedAt).toBe(NOW);
      await accessor.getProfiles();
      expect(calls.fetch).toBe(1);
    });
  });

  it("T-138 L23 refetchOnStart false → fetch 0회 · 캐시 그대로, true 여도 캐시 JSON 키 불변", async () => {
    await withCache(async (cachePath) => {
      const { accessor, calls } = accessorWith(cachePath, false);
      expect((await accessor.getProfiles()).profiles.map((p) => p.profileId)).toEqual(["old"]);
      expect(calls.fetch).toBe(0);
    });
    await withCache(async (cachePath) => {
      const { accessor, calls } = accessorWith(cachePath, true);
      await accessor.getProfiles();
      expect(calls.fetch).toBe(1);
      expect(Object.keys(JSON.parse(readFileSync(cachePath, "utf-8")) as object).sort()).toEqual(["fetchedAt", "profiles", "providers"]);
    });
  });
});

describe("T-321 · T-557 createProfilesAccessor — 매 실행의 기본 모델은 저장된 defaultModel, 없으면 첫 항목", () => {
  const live = () => [
    { profileId: "claude-opus-5-5", provider: "anthropic", model: "claude-opus-5-5", isDefault: false },
    { profileId: "claude-sonnet-5-5", provider: "anthropic", model: "claude-sonnet-5-5", isDefault: false },
    { profileId: "claude-haiku-4-5-20251001", provider: "anthropic", model: "claude-haiku-4-5-20251001", isDefault: false },
  ];
  let dir: string;
  let configPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "model-handlers-primary-"));
    configPath = join(dir, "sponge.config.json");
    writeFileSync(configPath, JSON.stringify({ version: 1 }), "utf-8");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const defaults = (profiles: Array<{ profileId: string; isDefault: boolean }>) =>
    profiles.filter((p) => p.isDefault).map((p) => p.profileId);

  it("C6 저장 defaultModel 이 목록에 있으면 그것이 유일한 기본", async () => {
    await saveDefaultModel(configPath, "claude-opus-5-5");
    const accessor = createProfilesAccessor({ modelProfiles: [], fetchProfiles: async () => live(), logger, configPath });
    expect(defaults((await accessor.getProfiles()).profiles)).toEqual(["claude-opus-5-5"]);
  });

  it("C8 T-336 저장값이 목록에 없으면 첫 항목이 기본이고 불일치 대체 모델도 같다", async () => {
    await saveDefaultModel(configPath, "claude-renamed-away");
    const localLogger = new InMemoryStructuredLogger();
    const accessor = createProfilesAccessor({ modelProfiles: [], fetchProfiles: async () => live(), logger: localLogger, configPath });
    const { profiles, defaultModelMismatch } = await accessor.getProfiles();
    expect(defaults(profiles)).toEqual([profiles[0]!.profileId]);
    expect(defaultModelMismatch).toEqual({
      matched: false,
      savedProfileId: "claude-renamed-away",
      fallbackProfileId: profiles[0]!.profileId,
    });
    expect(localLogger.snapshot().filter((e) => e.event === "models.saved-default-not-found")).toHaveLength(1);
  });

  it("C11 저장값이 없으면 첫 항목", async () => {
    const accessor = createProfilesAccessor({ modelProfiles: [], fetchProfiles: async () => live(), logger, configPath });
    const { profiles } = await accessor.getProfiles();
    expect(defaults(profiles)).toEqual([profiles[0]!.profileId]);
  });
});

describe("models.list 는 옛 Claude 모델을 화면에서만 숨긴다 (T-2164)", () => {
  let dir: string;
  let configPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "model-handlers-t2164-"));
    configPath = join(dir, "sponge.config.json");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  function make() {
    const accessor = createProfilesAccessor({ modelProfiles: [], fetchProfiles: async () => claude13(), logger, configPath });
    const handlers = buildModelHandlers({ locale: "ko", modelProfiles: [], logger, configPath, profilesAccessor: accessor });
    const list = async () => ((await handlers["models.list"]!({})) as { models: ReturnType<typeof claude13> }).models;
    return { accessor, handlers, list };
  }

  it("H1 13개 중 6개로 답한다", async () => {
    expect(idsOf(await make().list())).toEqual(SHOWN_6);
  });

  it("H1b 저장한 기본이 옛 모델이면 그것까지 7개이고 기본 표시가 붙는다", async () => {
    await saveDefaultModel(configPath, "claude-opus-4-8");
    const models = await make().list();
    expect(idsOf(models)).toEqual(shownWith("claude-opus-4-8"));
    expect(idsOf(models.filter((m) => m.isDefault))).toEqual(["claude-opus-4-8"]);
  });

  it("H2 화면에 없는 옛 모델도 model.set 으로 고를 수 있고, 그 뒤에는 보인다", async () => {
    const { accessor, handlers, list } = make();
    expect(idsOf(await list())).not.toContain("claude-opus-4-7");
    const result = (await handlers["model.set"]!({ profileId: "claude-opus-4-7" })) as ModelSetResult;
    expect(result.profileId).toBe("claude-opus-4-7");
    expect(await loadDefaultModel(configPath)).toBe("claude-opus-4-7");
    expect(idsOf((await list()).filter((m) => m.isDefault))).toEqual(["claude-opus-4-7"]);
    expect(idsOf((await accessor.getProfiles()).profiles)).toEqual(CLAUDE_13);
    await expect(handlers["model.set"]!({ profileId: "claude-opus-0-1" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });
});
