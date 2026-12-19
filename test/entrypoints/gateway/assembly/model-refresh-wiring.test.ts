/**
 * T-155 W01–W04 — the assembly side of the model list refresh: the hourly background check (timer unref'd, stopped on
 * dispose, a failure is a warning not an unhandled rejection) and the accessor being told whether a local server is on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { ModelProfileEntry } from "../../../../src/contracts/gateway/payloads.js";
import type { ProfileFetchRequest } from "../../../../src/contracts/models/profiles-accessor.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { getDefaultDataLayout } from "../../../../src/platform/config/default-paths.js";

/** The paths the foundation hands the catalog, read from this test's `SPONGE_DATA_DIR`. */
const dataPaths = () => ({ configPath: getDefaultDataLayout().configFile, dataLayoutPaths: getDefaultDataLayout() });


/** What the faked fetcher saw. The fetcher itself is replaced so no provider or server is called. */
const fetcher = vi.hoisted(() => ({ requests: [] as Array<ProfileFetchRequest | undefined> }));

vi.mock("../../../../src/app/bootstrap/model-selection.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../src/app/bootstrap/model-selection.js")>();
  return {
    ...actual,
    createProfileFetcher: () => async (request?: ProfileFetchRequest): Promise<ModelProfileEntry[]> => {
      fetcher.requests.push(request);
      return request?.only === "local"
        ? [{ profileId: "l2", provider: "ollama", model: "l2", isDefault: false }]
        : [{ profileId: "l1", provider: "ollama", model: "l1", isDefault: false }];
    },
  };
});

const { assembleModels, startBackgroundModelRefresh, BACKGROUND_REFRESH_CHECK_MS } = await import(
  "../../../../src/entrypoints/gateway/assembly/models.js"
);
const { assembleModelCatalog } = await import("../../../../src/entrypoints/gateway/assembly/model-catalog.js");

const HOUR = 60 * 60 * 1000;

describe("startBackgroundModelRefresh", () => {
  let logger: InMemoryStructuredLogger;
  beforeEach(() => {
    vi.useFakeTimers();
    logger = new InMemoryStructuredLogger();
  });
  afterEach(() => {
    // Spies first: restoring a spy laid over a fake timer puts the fake one back on the global.
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("T-155 W01 조립 직후 1h·2h 진행하면 refreshIfStale 이 1·2회 불리고 타이머는 unref 되어 있다", async () => {
    expect(BACKGROUND_REFRESH_CHECK_MS).toBe(HOUR);
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const refreshIfStale = vi.fn(async () => undefined);
    const resource = startBackgroundModelRefresh({ accessor: { refreshIfStale }, logger });
    expect(resource.name).toBe("model-list-refresh");
    const handle = setIntervalSpy.mock.results[0]!.value as { hasRef(): boolean };
    expect(handle.hasRef()).toBe(false);
    expect(refreshIfStale).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(refreshIfStale).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(refreshIfStale).toHaveBeenCalledTimes(2);
    await resource.dispose();
  });

  it("T-155 W02 dispose 뒤 2h 진행해도 refreshIfStale 은 더 불리지 않는다", async () => {
    const refreshIfStale = vi.fn(async () => undefined);
    const resource = startBackgroundModelRefresh({ accessor: { refreshIfStale }, logger });
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(refreshIfStale).toHaveBeenCalledTimes(1);
    await resource.dispose();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(refreshIfStale).toHaveBeenCalledTimes(1);
  });

  it("T-155 W03 refreshIfStale 이 reject 해도 unhandledRejection 없이 warn 로그 1건", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const refreshIfStale = vi.fn(async () => {
        throw new Error("list failed");
      });
      const resource = startBackgroundModelRefresh({ accessor: { refreshIfStale }, logger });
      await vi.advanceTimersByTimeAsync(HOUR);
      vi.useRealTimers();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await resource.dispose();
      expect(refreshIfStale).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
      const warns = (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["level"] === "warn");
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({ message: "list failed" });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("assembleModels — 켜진 로컬 서버 여부 전달", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir("sponge-model-wiring-");
    vi.stubEnv("SPONGE_DATA_DIR", path.join(dir, "data"));
    fetcher.requests.length = 0;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    cleanupDir(dir);
  });

  async function assemble(providers: Record<string, unknown>) {
    // The catalog makes the accessor; the models piece starts its first fetch and the background refresh.
    const logger = new InMemoryStructuredLogger();
    const catalog = await assembleModelCatalog({ ...dataPaths(),
      env: { providers, providerModels: {}, providerSettings: {} } as never,
      logger,
      spongeConfig: {},
    });
    const models = assembleModels({
      logger,
      runtime: { setCompactionManager: () => undefined } as never,
      defaultProfile: catalog.defaultProfile,
      profilesAccessor: catalog.profilesAccessor,
      prompts: {} as never,
      router: { execute: async () => ({ assistantText: "" }) } as never,
      outputLanguage: { forSession: () => "ko" },
    });
    // The start-up fetch is not awaited by the assembly; wait for it so the next request is the refresh's.
    await catalog.profilesAccessor.getProfiles();
    return { ...models, profilesAccessor: catalog.profilesAccessor };
  }

  it("T-155 W04 설정에 ollama 가 켜져 있으면 refreshLocalServers 가 fetcher 를 {only:'local'} 로 부른다", async () => {
    const models = await assemble({ ollama: true });
    try {
      expect(fetcher.requests).toHaveLength(1);
      await models.profilesAccessor.refreshLocalServers();
      expect(fetcher.requests).toHaveLength(2);
      expect(fetcher.requests[1]).toMatchObject({ only: "local" });
    } finally {
      await models.backgroundRefresh.dispose();
    }
  });

  it("T-155 W04 로컬 서버가 하나도 없으면 refreshLocalServers 는 fetcher 를 부르지 않는다", async () => {
    const models = await assemble({ anthropic: "sk-test" });
    try {
      const before = fetcher.requests.length;
      await models.profilesAccessor.refreshLocalServers();
      expect(fetcher.requests).toHaveLength(before);
    } finally {
      await models.backgroundRefresh.dispose();
    }
  });
});
