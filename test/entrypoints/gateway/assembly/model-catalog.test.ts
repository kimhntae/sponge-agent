/**
 * 모델 카탈로그 조각(T-031 1/2, run 20261027_t031-gateway-cells-easy §5 MC·MD) — state 보다 먼저 도는 조각이
 * 예전 state·models 가 나눠 만들던 값(alias·후보·기본 프로필·accessor)을 같은 의미로 만들고, 네트워크에 닿지 않는다.
 * 첫 `getProfiles()` 와 백그라운드 새로고침은 models 조각 몫이다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { assembleModelCatalog, createDefaultModelResolver } from "../../../../src/entrypoints/gateway/assembly/model-catalog.js";
import { assembleModels } from "../../../../src/entrypoints/gateway/assembly/models.js";
import { getDefaultConfigPath, getDefaultDataLayout, getDefaultModelCachePath } from "../../../../src/platform/config/default-paths.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { staticModelProfiles } from "../../../../src/core/models/static-profiles.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { CLAUDE_13, claude13, idsOf, shownWith } from "../../../helpers/claude-models.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

/** The paths the foundation hands the catalog, read from this test's `SPONGE_DATA_DIR`. */
const dataPaths = () => ({ configPath: getDefaultDataLayout().configFile, dataLayoutPaths: getDefaultDataLayout() });


const providers = { anthropic: "sk-ant-fake" };
const env = { providers, providerModels: {}, providerSettings: {} } as never;

let dir: string;
let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  dir = makeTempDir("sponge-model-catalog-");
  vi.stubEnv("SPONGE_DATA_DIR", path.join(dir, "data"));
  fs.mkdirSync(path.dirname(getDefaultConfigPath()), { recursive: true });
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in this test"));
});
afterEach(() => {
  fetchSpy.mockRestore();
  vi.unstubAllEnvs();
  cleanupDir(dir);
});

/** Writes the config file (the accessor re-reads it while running) and returns what the foundation read of it. */
const writeConfig = (config: Record<string, unknown>): Record<string, unknown> => {
  fs.writeFileSync(getDefaultConfigPath(), JSON.stringify(config), "utf-8");
  return config;
};
const events = (logger: InMemoryStructuredLogger, name: string) =>
  logger.snapshot().filter((entry) => entry.event === name);

/** The profile id sponge's own calls would run on, `undefined` without a model. */
const ownModel = async (catalog: Awaited<ReturnType<typeof assembleModelCatalog>>) => {
  const target = await catalog.resolveDefaultModel?.();
  const { profiles } = await catalog.profilesAccessor.getProfiles();
  return profiles.find((p) => p.provider === target?.provider && p.model === target?.model)?.profileId;
};
const headOf = async (catalog: Awaited<ReturnType<typeof assembleModelCatalog>>) =>
  (await catalog.profilesAccessor.getProfiles()).profiles[0]!.profileId;

describe("assembleModelCatalog", () => {
  it("MC-1 설정의 기본 모델이 후보에 있으면 그 프로필이 기본이고 후보 체인의 첫째와 같다", async () => {
    const chosen = staticModelProfiles(providers, {}, {}).at(-1)!;
    const config = writeConfig({ defaultModel: chosen.profileId });
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger: new InMemoryStructuredLogger(), spongeConfig: config });
    expect(await ownModel(catalog)).toBe(chosen.profileId);
    const { profiles } = await catalog.profilesAccessor.getProfiles();
    expect(profiles.filter((p) => p.isDefault).map((p) => p.profileId)).toEqual([chosen.profileId]);
  });

  it("MC-2 키가 없으면 기본 프로필은 undefined 이고 조각은 던지지 않는다", async () => {
    const catalog = await assembleModelCatalog({ ...dataPaths(),
      env: { providers: {}, providerModels: {}, providerSettings: {} } as never,
      logger: new InMemoryStructuredLogger(),
      spongeConfig: {},
    });
    expect(catalog.resolveDefaultModel).toBeUndefined();
    expect(catalog.modelProfiles).toEqual([]);
  });

  it("MC-3 저장된 기본 모델이 목록에 없으면 다른 프로필로 폴백하고, 경고는 시작 때가 아니라 실제 목록을 읽을 때 난다", async () => {
    const config = writeConfig({ defaultModel: "anthropic/claude-gone-0" });
    const logger = new InMemoryStructuredLogger();
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger, spongeConfig: config });
    expect(events(logger, "model-selection.saved-default-not-found")).toHaveLength(0);
    expect(await ownModel(catalog)).toBe(await headOf(catalog));
    expect(events(logger, "models.saved-default-not-found").length).toBeGreaterThan(0);
  });

  it("T-2042 U12 캐시에 목록을 못 받은 provider 가 적혀 있으면 저장한 모델이 기본값이다", async () => {
    const config = writeConfig({ defaultModel: "claude-haiku-9-9" });
    const cacheFile = getDefaultModelCachePath();
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const profiles = staticModelProfiles(providers, {}, {});
    fs.writeFileSync(cacheFile, JSON.stringify({ profiles, fetchedAt: Date.now(), unlisted: ["anthropic"], providers: ["anthropic"] }), "utf-8");
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger: new InMemoryStructuredLogger(), spongeConfig: config });
    const listed = await catalog.profilesAccessor.getProfiles();
    expect(listed.defaultModelMismatch).toEqual({ matched: true });
    expect(listed.profiles.find((p) => p.isDefault)?.profileId).toBe("claude-haiku-9-9");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("T-2164 M1 설정에 적은 옛 모델(업체 models·fallbacks)은 화면용 목록에 남고 전체 목록은 그대로다", async () => {
    const config = writeConfig({
      providers: { anthropic: { apiKey: "sk-ant-fake", models: ["claude-opus-4-6"] } },
      models: { fallbacks: ["claude-sonnet-4-6"] },
    });
    fs.mkdirSync(path.dirname(getDefaultModelCachePath()), { recursive: true });
    fs.writeFileSync(
      getDefaultModelCachePath(),
      JSON.stringify({ profiles: claude13(), fetchedAt: Date.now(), providers: ["anthropic"] }),
      "utf-8",
    );
    const { profilesAccessor } = await assembleModelCatalog({
      ...dataPaths(),
      env: { providers, providerModels: { anthropic: ["claude-opus-4-6"] }, providerSettings: {} } as never,
      logger: new InMemoryStructuredLogger(),
      spongeConfig: config,
    });
    const { profiles } = await profilesAccessor.getProfiles();
    expect(idsOf(profiles)).toEqual(CLAUDE_13);
    expect(idsOf(profilesAccessor.pickerProfiles(profiles))).toEqual(shownWith("claude-opus-4-6", "claude-sonnet-4-6"));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("T-1757 MC1 모델 캐시는 넘겨받은 레이아웃에서 읽는다 — 기본 경로를 다시 계산하지 않는다", async () => {
    const injected = dataLayout(path.join(dir, "injected"));
    fs.mkdirSync(path.dirname(injected.modelCacheFile), { recursive: true });
    fs.writeFileSync(
      injected.modelCacheFile,
      JSON.stringify({
        fetchedAt: Date.now(),
        profiles: [{ profileId: "claude-sonnet-98-1", provider: "anthropic", model: "claude-sonnet-98-1", isDefault: false }],
      }),
      "utf-8",
    );
    const catalog = await assembleModelCatalog({
      configPath: injected.configFile,
      dataLayoutPaths: injected,
      env,
      logger: new InMemoryStructuredLogger(),
      spongeConfig: {},
    });
    expect(fs.existsSync(getDefaultModelCachePath())).toBe(false);
    expect(catalog.aliasMap["sonnet"]).toBe("claude-sonnet-98-1");
  });

  it("MC-4 모델 캐시의 최신 계열 모델로 alias 를 풀고 model.alias.resolved 를 남긴다", async () => {
    fs.mkdirSync(path.dirname(getDefaultModelCachePath()), { recursive: true });
    fs.writeFileSync(
      getDefaultModelCachePath(),
      JSON.stringify({
        fetchedAt: Date.now(),
        profiles: [{ profileId: "claude-sonnet-99-9", provider: "anthropic", model: "claude-sonnet-99-9", isDefault: false }],
      }),
      "utf-8",
    );
    const logger = new InMemoryStructuredLogger();
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger, spongeConfig: {} });
    expect(catalog.aliasMap["sonnet"]).toBe("claude-sonnet-99-9");
    expect(events(logger, "model.alias.resolved")).toEqual([
      expect.objectContaining({ alias: "sonnet", resolved: "claude-sonnet-99-9" }),
    ]);
  });

  it("MC-5 만드는 동안 네트워크·타이머를 쓰지 않고, 이후 조각이 받을 값을 모두 돌려준다", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    try {
      const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger: new InMemoryStructuredLogger(), spongeConfig: {} });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(Object.keys(catalog).sort()).toEqual(
        ["aliasMap", "fetchProfiles", "learnedContextWindows", "modelProfiles", "profilesAccessor", "resolveDefaultModel"],
      );
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("MC-6 T-2167 기본 모델은 시작 때 받은 설정이 아니라 지금 설정 파일의 값이다 — 대화와 같다", async () => {
    const statics = staticModelProfiles(providers, {}, {});
    const inFile = statics[1]!;
    const passed = statics.at(-1)!;
    writeConfig({ defaultModel: inFile.profileId });
    const catalog = await assembleModelCatalog({ ...dataPaths(),
      env,
      logger: new InMemoryStructuredLogger(),
      spongeConfig: { defaultModel: passed.profileId },
    });
    expect(await ownModel(catalog)).toBe(inFile.profileId);
  });

  it("MC-7 T-1536 설정 파일이 없어도 받은 설정으로 fallbacks 를 정하고, 기본 모델은 목록 첫 모델이며 읽기 경고가 없다", async () => {
    const statics = staticModelProfiles(providers, {}, {});
    const chosen = statics.at(-1)!;
    const fallback = statics[1]!;
    const modelAliases = { fast: `${fallback.provider}:${fallback.model}` };
    const logger = new InMemoryStructuredLogger();
    const catalog = await assembleModelCatalog({ ...dataPaths(),
      env,
      logger,
      spongeConfig: { defaultModel: chosen.profileId, modelAliases, models: { fallbacks: ["fast"] } },
    });
    expect(await ownModel(catalog)).toBe(await headOf(catalog));
    const { profiles } = await catalog.profilesAccessor.getProfiles();
    expect(catalog.profilesAccessor.fallbackProfileIds(profiles)).toEqual([fallback.profileId]);
    expect(events(logger, "model-selection.config_unreadable")).toHaveLength(0);
    expect(events(logger, "model-config.config_unreadable")).toHaveLength(0);
  });

  it("C14 (T-320) 스키마에 안 맞는 models 섹션은 조립 로거에 경고 1건을 남기고 조립은 계속된다", async () => {
    const config = writeConfig({ models: { fallbacks: 42 } });
    const logger = new InMemoryStructuredLogger();
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger, spongeConfig: config });
    expect(events(logger, "model-selection.invalid")).toHaveLength(1);
    expect(await ownModel(catalog)).toBe(await headOf(catalog));
  });

  it("A1 T-557 models.primary 는 기본을 정하지 않는다 — 기본은 첫 모델 (T-559: 경고 없음)", async () => {
    const statics = staticModelProfiles(providers, {}, {});
    const target = statics.find((p) => p.model.includes("sonnet") && p.profileId !== statics[0]!.profileId)!;
    const config = writeConfig({ models: { primary: `${target.provider}:${target.model}` } });
    const logger = new InMemoryStructuredLogger();
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger, spongeConfig: config });
    expect(await ownModel(catalog)).toBe(await headOf(catalog));
    expect(events(logger, "model-selection.retired-key")).toHaveLength(0);
    const { profiles } = await catalog.profilesAccessor.getProfiles();
    expect(profiles.filter((p) => p.isDefault).map((p) => p.profileId)).toEqual([profiles[0]!.profileId]);
    expect(events(logger, "model-selection.primary-not-found")).toEqual([]);
  });

  it("A2 T-557 models.aliases 는 fallbacks 별칭 해석에 쓰이지 않고 modelAliases 만 쓰인다", async () => {
    const statics = staticModelProfiles(providers, {}, {});
    const opus = statics.find((p) => p.model.includes("opus"))!;
    const target = `${opus.provider}:${opus.model}`;
    const retired = writeConfig({ models: { aliases: { zz: target }, fallbacks: ["zz"] } });
    const viaRetired = await assembleModelCatalog({ ...dataPaths(), env, logger: new InMemoryStructuredLogger(), spongeConfig: retired });
    expect(viaRetired.aliasMap["zz"]).toBeUndefined();
    const listed = (await viaRetired.profilesAccessor.getProfiles()).profiles;
    expect(viaRetired.profilesAccessor.fallbackProfileIds(listed)).toEqual([]);

    const modelAliases = { zz: target };
    const current = writeConfig({ modelAliases, models: { fallbacks: ["zz"] } });
    const viaModelAliases = await assembleModelCatalog({ ...dataPaths(), env, logger: new InMemoryStructuredLogger(), spongeConfig: current });
    expect(viaModelAliases.aliasMap["zz"]).toBe(target);
    const listed2 = (await viaModelAliases.profilesAccessor.getProfiles()).profiles;
    expect(viaModelAliases.profilesAccessor.fallbackProfileIds(listed2)).toEqual([opus.profileId]);
  });
});

describe("assembleModelCatalog — models.fallbacks 를 접근자에 짝으로 넘긴다 (T-341)", () => {
  it("T-341 별칭·중복·primary 없음 — 선언 순으로 풀려 profileId 가 되고, 목록에 없는 것은 적힌 값으로 경고된다", async () => {
    const statics = staticModelProfiles(providers, {}, {});
    const sonnet = statics.find((p) => p.model.includes("sonnet"))!;
    const opus = statics.find((p) => p.model.includes("opus"))!;
    const modelAliases = { fast: `${sonnet.provider}:${sonnet.model}` };
    const config = writeConfig({ modelAliases, models: { fallbacks: ["fast", "openai:gpt-x", `${opus.provider}:${opus.model}`, "fast"] } });
    const logger = new InMemoryStructuredLogger();
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger, spongeConfig: config });
    const { profiles } = await catalog.profilesAccessor.getProfiles();
    expect(catalog.profilesAccessor.fallbackProfileIds(profiles)).toEqual([sonnet.profileId, opus.profileId, sonnet.profileId]);
    const warns = events(logger, "model-selection.fallback-unavailable");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ fallbacks: ["openai:gpt-x"] });
  });
});

describe("assembleModelCatalog — primary 없이 fallbacks 만 적으면 첫 fallback 을 기본으로 쓰지 않는다 (T-354)", () => {
  const statics = () => staticModelProfiles(providers, {}, {});
  const ref = (p: { provider: string; model: string }) => `${p.provider}:${p.model}`;
  const defaultsOf = (profiles: { profileId: string; isDefault?: boolean }[]) =>
    profiles.filter((p) => p.isDefault).map((p) => p.profileId);

  // The accessor's full list (fetch fails here, so the fallback listing) may order models unlike the static
  // start-up list — pick a fallback that heads neither list, so "first fallback" and "first model" differ.
  const notFirstAnywhere = async () => {
    const bare = await assembleModelCatalog({ ...dataPaths(), env, logger: new InMemoryStructuredLogger(), spongeConfig: {} });
    const { profiles } = await bare.profilesAccessor.getProfiles();
    const heads = new Set([statics()[0]!.profileId, profiles[0]!.profileId]);
    return statics().find((p) => !heads.has(p.profileId))!;
  };

  it("T354-1 fallbacks 만 — 시작 기본 프로필과 접근자 기본이 첫 fallback 이 아니라 목록 첫 모델이고 primary 경고도 없다", async () => {
    const other = await notFirstAnywhere();
    const config = writeConfig({ models: { fallbacks: [ref(other)] } });
    const logger = new InMemoryStructuredLogger();
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger, spongeConfig: config });
    expect(await ownModel(catalog)).toBe(await headOf(catalog));
    const { profiles } = await catalog.profilesAccessor.getProfiles();
    expect(defaultsOf(profiles)).toEqual([profiles[0]!.profileId]);
    expect(defaultsOf(profiles)).not.toContain(other.profileId);
    expect(events(logger, "model-selection.primary-not-found")).toEqual([]);
  });

  it("T354-2 fallbacks + 저장된 선택 — 저장된 선택이 기본이다", async () => {
    const all = statics();
    const saved = all[1]!;
    const fallback = all.at(-1)!;
    const config = writeConfig({ defaultModel: saved.profileId, models: { fallbacks: [ref(fallback)] } });
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger: new InMemoryStructuredLogger(), spongeConfig: config });
    expect(await ownModel(catalog)).toBe(saved.profileId);
    const { profiles } = await catalog.profilesAccessor.getProfiles();
    expect(defaultsOf(profiles)).toEqual([saved.profileId]);
  });

  it("T354-3 T-557 은퇴한 primary + fallbacks — primary 는 버려지고 fallbacks 는 그대로 남는다", async () => {
    const all = statics();
    const primary = all.at(-1)!;
    const fallback = all[1]!;
    const config = writeConfig({ models: { primary: ref(primary), fallbacks: [ref(fallback)] } });
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger: new InMemoryStructuredLogger(), spongeConfig: config });
    expect(await ownModel(catalog)).toBe(await headOf(catalog));
    const { profiles } = await catalog.profilesAccessor.getProfiles();
    expect(defaultsOf(profiles)).toEqual([profiles[0]!.profileId]);
    expect(catalog.profilesAccessor.fallbackProfileIds(profiles)).toEqual([fallback.profileId]);
  });

  it("T354-4 primary 없이 fallbacks 둘 — 대체 순서는 선언 순 그대로이고 기본 모델에는 쓰이지 않는다", async () => {
    const all = statics();
    const x = await notFirstAnywhere();
    const y = all.find((p) => p.profileId !== x.profileId && p.profileId !== all[0]!.profileId)!;
    const config = writeConfig({ models: { fallbacks: [ref(x), ref(y)] } });
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger: new InMemoryStructuredLogger(), spongeConfig: config });
    const { profiles } = await catalog.profilesAccessor.getProfiles();
    expect(catalog.profilesAccessor.fallbackProfileIds(profiles)).toEqual([x.profileId, y.profileId]);
    expect(defaultsOf(profiles)).toEqual([profiles[0]!.profileId]);
    expect(await ownModel(catalog)).toBe(await headOf(catalog));
  });

  it("T354-5 레거시 defaultModel 만 — 기본은 그 모델이다", async () => {
    const chosen = statics().at(-1)!;
    const config = writeConfig({ defaultModel: chosen.profileId });
    const catalog = await assembleModelCatalog({ ...dataPaths(), env, logger: new InMemoryStructuredLogger(), spongeConfig: config });
    expect(await ownModel(catalog)).toBe(chosen.profileId);
    const { profiles } = await catalog.profilesAccessor.getProfiles();
    expect(defaultsOf(profiles)).toEqual([chosen.profileId]);
  });
});

describe("assembleModels — 카탈로그의 값을 받아 새로고침을 시작한다", () => {
  it("MD-1·MD-2 받은 accessor 로 첫 getProfiles 를 한 번 부르고 백그라운드 새로고침 타이머를 연다", async () => {
    const getProfiles = vi.fn(async () => ({ profiles: [] }));
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    try {
      const models = assembleModels({
        logger: new InMemoryStructuredLogger(),
        runtime: { setCompactionManager: () => undefined } as never,
        resolveDefaultModel: undefined,
        profilesAccessor: { getProfiles, refreshIfStale: async () => undefined } as never,
        prompts: {} as never,
        router: { execute: async () => ({ assistantText: "" }) } as never,
        outputLanguage: { forSession: () => "ko" },
      });
      expect(getProfiles).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(Object.keys(models).sort()).toEqual(["agentService", "backgroundRefresh"]);
      await models.backgroundRefresh.dispose();
    } finally {
      setIntervalSpy.mockRestore();
    }
  });
});

describe("assembleModelCatalog — 켜진 업체가 바뀐 뒤의 모델 캐시 (T-2121)", () => {
  const model = (provider: string, name: string) => ({ profileId: name, provider, model: name, isDefault: false });
  const writeCache = (file: Record<string, unknown>) => {
    fs.mkdirSync(path.dirname(getDefaultModelCachePath()), { recursive: true });
    fs.writeFileSync(getDefaultModelCachePath(), JSON.stringify({ fetchedAt: Date.now(), ...file }), "utf-8");
  };
  const assemble = (keys: Record<string, unknown>) =>
    assembleModelCatalog({
      ...dataPaths(),
      env: { providers: keys, providerModels: {}, providerSettings: {} } as never,
      logger: new InMemoryStructuredLogger(),
      spongeConfig: {},
    });

  it("T-2121 C15 Claude Code 로 만든 캐시 + Anthropic 만 켜짐 + 조회 실패 → Anthropic 내장 목록", async () => {
    writeCache({ profiles: [model("claudecode", "cc-sonnet")], providers: ["claudecode"] });
    const { profiles } = await (await assemble({ anthropic: "sk-ant-fake" })).profilesAccessor.getProfiles();
    expect(fetchSpy).toHaveBeenCalled();
    expect(profiles.length).toBeGreaterThan(0);
    expect(new Set(profiles.map((p) => p.provider))).toEqual(new Set(["anthropic"]));
  });

  it("T-2121 C16 켜진 업체가 캐시와 같으면 조회하지 않고 저장한 목록을 쓴다", async () => {
    writeCache({ profiles: [model("openai", "gpt-only-in-cache")], providers: ["openai", "anthropic"] });
    const catalog = await assemble({ anthropic: "sk-ant-fake", openai: "sk-fake" });
    const { profiles } = await catalog.profilesAccessor.getProfiles();
    expect(profiles.map((p) => p.profileId)).toContain("gpt-only-in-cache");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("T-2121 C17 캐시 파일에는 업체 이름만 적히고 키 값은 없다", async () => {
    const catalog = await assemble({ anthropic: "sk-ant-MARKER-1", openai: "sk-MARKER-2", claudecode: true });
    await catalog.profilesAccessor.getProfiles();
    const raw = fs.readFileSync(getDefaultModelCachePath(), "utf-8");
    expect(raw).not.toContain("MARKER");
    const file = JSON.parse(raw) as Record<string, unknown>;
    expect([...(file["providers"] as string[])].sort()).toEqual(["anthropic", "claudecode", "openai"]);
    expect(Object.keys(file).filter((key) => key !== "unlisted").sort()).toEqual(["fetchedAt", "profiles", "providers"]);
  });

  it("T-2121 C18 별칭은 만료와 무관하게 마지막 값을 쓰고, 목록은 다시 조회한다", async () => {
    writeCache({ profiles: [model("anthropic", "claude-sonnet-99-9")], providers: ["anthropic"] });
    const catalog = await assemble({ anthropic: "sk-ant-fake", openai: "sk-fake" });
    expect(catalog.aliasMap["sonnet"]).toBe("claude-sonnet-99-9");
    await catalog.profilesAccessor.getProfiles();
    expect(fetchSpy).toHaveBeenCalled();
  });
});

describe("resolveDefaultModel — sponge 가 스스로 하는 호출의 모델은 대화와 같다 (T-2167)", () => {
  const OUTSIDE = "gemini-3.8-flash";
  const two = { anthropic: "sk-ant-fake", google: "g-fake" };
  const twoEnv = { providers: two, providerModels: {}, providerSettings: {} } as never;
  const google = { profileId: OUTSIDE, provider: "google", model: OUTSIDE, isDefault: false };
  const cacheWith = (extra: Record<string, unknown>[]) => {
    fs.mkdirSync(path.dirname(getDefaultModelCachePath()), { recursive: true });
    fs.writeFileSync(
      getDefaultModelCachePath(),
      JSON.stringify({ profiles: [...staticModelProfiles(two, {}, {}), ...extra], fetchedAt: Date.now(), providers: Object.keys(two) }),
      "utf-8",
    );
  };
  const catalogOf = (config: Record<string, unknown>, logger = new InMemoryStructuredLogger()) =>
    assembleModelCatalog({ ...dataPaths(), env: twoEnv, logger, spongeConfig: writeConfig(config) });

  it("전제: 저장한 모델은 내장 목록에 없다", () => {
    expect(staticModelProfiles(two, {}, {}).map((p) => p.model)).not.toContain(OUTSIDE);
  });

  it("C2 업체 둘 — 내장 목록에 없는 저장 모델이 받은 목록에 있으면 그 업체·모델이다", async () => {
    cacheWith([google]);
    const logger = new InMemoryStructuredLogger();
    const catalog = await catalogOf({ defaultModel: OUTSIDE }, logger);
    expect(await catalog.resolveDefaultModel!()).toEqual({ provider: "google", model: OUTSIDE });
    expect(events(logger, "model-selection.default-unavailable")).toHaveLength(0);
    expect(events(logger, "model-selection.saved-default-not-found")).toHaveLength(0);
  });

  it("C6 업체 둘 — 목록을 한 번도 받지 못했어도 저장한 모델의 업체를 떠나지 않는다", async () => {
    const catalog = await catalogOf({ defaultModel: OUTSIDE });
    expect(await catalog.resolveDefaultModel!()).toEqual({ provider: "google", model: OUTSIDE });
  });

  it("C5 돌고 있는 동안 저장한 모델을 바꾸면 다음 호출부터 새 업체·모델이다", async () => {
    cacheWith([google]);
    const catalog = await catalogOf({ defaultModel: OUTSIDE });
    expect(await catalog.resolveDefaultModel!()).toEqual({ provider: "google", model: OUTSIDE });
    writeConfig({ defaultModel: "claude-haiku-5-5" });
    expect(await catalog.resolveDefaultModel!()).toEqual({ provider: "anthropic", model: "claude-haiku-5-5" });
  });

  it.each([
    ["C3 목록 조회가 거절되면", async () => { throw new Error("list down"); }, "list_failed"],
    ["C4 목록이 비면", async () => ({ profiles: [], defaultModelMismatch: { matched: true as const } }), "no_profile"],
  ] as const)("%s 거절하지 않고 undefined 와 경고 1건", async (_name, getProfiles, reason) => {
    const logger = new InMemoryStructuredLogger();
    expect(await createDefaultModelResolver({ getProfiles }, logger)()).toBeUndefined();
    expect(events(logger, "model-selection.default-unavailable")).toEqual([expect.objectContaining({ level: "warn", reason })]);
  });
});
