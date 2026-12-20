/**
 * T-155 A01–A10·H01–H06 — the profiles accessor's local-server refresh, background refresh, in-flight fetch sharing,
 * and the `models.list` handler's `refreshLocal` param. The clock (`nowMs`) and the fetcher are injected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import path from "node:path";
import { buildModelHandlers } from "../../../../src/adapters/gateway/handlers/model-handlers.js";
import { createProfilesAccessor } from "../../../../src/platform/models/profiles-accessor.js";
import { buildChatHandlers } from "../../../../src/adapters/gateway/handlers/chat-handlers.js";
import type { ModelProfileEntry } from "../../../../src/contracts/gateway/payloads.js";
import type { ProfileFetchRequest, ProfilesAccessor } from "../../../../src/contracts/models/profiles-accessor.js";
import { readModelCache } from "../../../../src/platform/models/model-cache.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeAgentService } from "../../../helpers/mock-agent-service.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = 5_000_000;

const entry = (provider: string, model: string): ModelProfileEntry => ({
  profileId: model,
  provider,
  model,
  isDefault: false,
});
const R1 = entry("anthropic", "r1");
const R2 = entry("openai", "r2");
const L1 = entry("ollama", "l1");
const L2 = entry("ollama", "l2");
/** 켜진 업체 — 캐시 파일에 함께 적힌다(T-2121). */
const PROVIDERS = ["anthropic", "openai", "ollama"];

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let dir: string;
let cachePath: string;
let logger: InMemoryStructuredLogger;
beforeEach(() => {
  dir = makeTempDir("sponge-model-refresh-");
  cachePath = path.join(dir, "models-cache.json");
  logger = new InMemoryStructuredLogger();
});
afterEach(() => {
  cleanupDir(dir);
});

/** A fetcher double: full requests answer `full`, `only:"local"` requests answer `local`; both can be replaced. */
function setup(options: { localServersOn?: boolean; refetchOnStart?: boolean; withFile?: boolean } = {}) {
  const clock = { t: T0 };
  const state = {
    full: (() => Promise.resolve([R1, R2, L1])) as (req?: ProfileFetchRequest) => Promise<ModelProfileEntry[]>,
    local: (() => Promise.resolve([L1, L2])) as (req?: ProfileFetchRequest) => Promise<ModelProfileEntry[]>,
  };
  const requests: Array<ProfileFetchRequest | undefined> = [];
  const fetchProfiles = vi.fn((req?: ProfileFetchRequest) => {
    requests.push(req);
    return req?.only === "local" ? state.local(req) : state.full(req);
  });
  const accessor = createProfilesAccessor({
    modelProfiles: [],
    fetchProfiles,
    logger,
    nowMs: () => clock.t,
    ...(options.withFile === false ? {} : { modelCache: { path: cachePath, enabledProviders: PROVIDERS } }),
    localServersOn: options.localServersOn ?? true,
    ...(options.refetchOnStart ? { refetchOnStart: true } : {}),
  });
  const ids = async () => (await accessor.getProfiles()).profiles.map((p) => p.profileId);
  const fullCalls = () => requests.filter((r) => r?.only !== "local").length;
  const localCalls = () => requests.filter((r) => r?.only === "local").length;
  return { accessor, clock, state, requests, fetchProfiles, ids, fullCalls, localCalls };
}

describe("createProfilesAccessor — 로컬 서버만 다시 받기", () => {
  it("T-155 A01 캐시 R1·R2·L1 에 로컬 결과 L1·L2 를 합치면 R1·R2·L1·L2, 원격 fetch 없음, 중복 없음", async () => {
    const t = setup();
    expect(await t.ids()).toEqual(["r1", "r2", "l1"]);
    await t.accessor.refreshLocalServers();
    const after = await t.ids();
    expect(after).toEqual(["r1", "r2", "l1", "l2"]);
    expect(new Set(after).size).toBe(after.length);
    expect(t.fullCalls()).toBe(1);
    expect(t.localCalls()).toBe(1);
  });

  it("T-155 A02 로컬 갱신은 fetchedAt 을 바꾸지 않아 최초 fetch 기준 24h 뒤에 전체 fetch 가 다시 일어난다", async () => {
    const t = setup();
    await t.ids();
    t.clock.t = T0 + 23.5 * HOUR;
    await t.accessor.refreshLocalServers();
    const file = readModelCache(cachePath);
    expect(file?.fetchedAt).toBe(T0);
    expect(file?.profiles.map((p) => p.profileId)).toEqual(["r1", "r2", "l1", "l2"]);
    t.clock.t = T0 + DAY + 1;
    await t.ids();
    expect(t.fullCalls()).toBe(2);
  });

  it("T-155 A03 켜진 로컬 서버가 없으면 refreshLocalServers 는 fetcher 를 부르지 않는다", async () => {
    const t = setup({ localServersOn: false });
    await t.ids();
    await t.accessor.refreshLocalServers();
    expect(t.fetchProfiles).toHaveBeenCalledTimes(1);
    expect(t.localCalls()).toBe(0);
  });

  it("T-155 A04 로컬 fetch 가 reject 해도 refreshLocalServers 는 reject 하지 않고 캐시·fetchedAt 은 그대로", async () => {
    const t = setup();
    await t.ids();
    t.state.local = () => Promise.reject(new Error("server down"));
    t.clock.t = T0 + HOUR;
    await expect(t.accessor.refreshLocalServers()).resolves.toBeUndefined();
    expect(await t.ids()).toEqual(["r1", "r2", "l1"]);
    expect(readModelCache(cachePath)).toEqual({ profiles: [R1, R2, L1], fetchedAt: T0, providers: PROVIDERS });
  });

  it("T-155 A10 refreshLocalServers 는 {only:'local', previous: 직전 캐시의 로컬 항목} 으로 fetcher 를 부른다", async () => {
    const t = setup();
    await t.ids();
    await t.accessor.refreshLocalServers();
    expect(t.requests[1]).toEqual({ only: "local", previous: [L1] });
  });
});

describe("createProfilesAccessor — 백그라운드 갱신(refreshIfStale)", () => {
  it("T-155 A05 캐시 나이 22h59m 은 fetch 0회, 정확히 23h 와 23h+1ms 는 1회이고 받은 뒤 fetchedAt 은 now", async () => {
    for (const [age, expected] of [
      [23 * HOUR - 60_000, 0],
      [23 * HOUR, 1],
      [23 * HOUR + 1, 1],
    ] as const) {
      const t = setup({ withFile: false });
      await t.ids();
      t.clock.t = T0 + age;
      await t.accessor.refreshIfStale();
      expect(t.fullCalls() - 1).toBe(expected);
      if (expected === 1) {
        // fetchedAt is now: a read right after does not fetch again, and a day after the refresh it expires.
        await t.ids();
        expect(t.fullCalls()).toBe(2);
        t.clock.t = T0 + age + DAY - 1;
        await t.ids();
        expect(t.fullCalls()).toBe(2);
      }
    }
  });

  it("T-155 A05 받은 뒤 파일 캐시의 fetchedAt 이 now 로 바뀐다", async () => {
    const t = setup();
    await t.ids();
    t.clock.t = T0 + 23 * HOUR;
    await t.accessor.refreshIfStale();
    expect(readModelCache(cachePath)?.fetchedAt).toBe(T0 + 23 * HOUR);
  });

  it("T-155 A06 refreshIfStale 의 fetch 가 reject 하면 reject 되고 캐시 profiles·fetchedAt 은 그대로", async () => {
    const t = setup();
    await t.ids();
    t.state.full = () => Promise.reject(new Error("network"));
    t.clock.t = T0 + 23 * HOUR;
    await expect(t.accessor.refreshIfStale()).rejects.toThrow("network");
    expect(readModelCache(cachePath)).toEqual({ profiles: [R1, R2, L1], fetchedAt: T0, providers: PROVIDERS });
  });

  it("T-155 A09 refreshIfStale 은 previous=직전 캐시를 넘기고 refetchOnStart 첫 fetch 는 넘기지 않는다", async () => {
    const t = setup({ refetchOnStart: true });
    await t.ids();
    expect(t.requests[0]).toBeUndefined();
    t.clock.t = T0 + 23 * HOUR;
    await t.accessor.refreshIfStale();
    expect(t.requests[1]).toEqual({ previous: [R1, R2, L1] });
  });

  it("T-155 A09 D8 읽기 경로의 24h 만료 fetch 도 previous 를 넘긴다", async () => {
    const t = setup();
    await t.ids();
    t.clock.t = T0 + DAY;
    await t.ids();
    expect(t.requests[1]).toEqual({ previous: [R1, R2, L1] });
  });
});

describe("createProfilesAccessor — 진행 중인 전체 fetch 묶기", () => {
  it("T-155 A07 전체 fetch 대기 중 getProfiles·refreshIfStale·refreshLocalServers 를 동시에 불러도 fetcher 는 전체 1회", async () => {
    const t = setup();
    const gate = deferred<ModelProfileEntry[]>();
    t.state.full = () => gate.promise;
    const get = t.accessor.getProfiles();
    const stale = t.accessor.refreshIfStale();
    const local = t.accessor.refreshLocalServers();
    gate.resolve([R1, R2, L1]);
    const [got] = await Promise.all([get, stale, local]);
    expect(got.profiles.map((p) => p.profileId)).toEqual(["r1", "r2", "l1"]);
    expect(t.fetchProfiles).toHaveBeenCalledTimes(1);
    expect(t.localCalls()).toBe(0);
    expect(await t.ids()).toEqual(["r1", "r2", "l1"]);
  });

  it("T-155 A08 첫 전체 fetch 가 reject 한 뒤의 getProfiles 는 새 fetch 를 부르고 성공한다", async () => {
    const t = setup();
    t.state.full = () => Promise.reject(new Error("boom"));
    await expect(t.accessor.getProfiles()).rejects.toThrow("boom");
    t.state.full = () => Promise.resolve([R1, R2, L1]);
    expect(await t.ids()).toEqual(["r1", "r2", "l1"]);
    expect(t.fullCalls()).toBe(2);
  });
});

describe("models.list 핸들러", () => {
  function stubAccessor() {
    const order: string[] = [];
    const accessor: ProfilesAccessor = {
      getProfiles: vi.fn(async () => {
        order.push("getProfiles");
        return { profiles: [R1], defaultModelMismatch: { matched: false } as never };
      }),
      getCachedProfiles: vi.fn(() => undefined),
      getContextWindow: vi.fn(() => undefined),
      refreshLocalServers: vi.fn(async () => {
        order.push("refreshLocalServers");
      }),
      refreshIfStale: vi.fn(async () => undefined),
    };
    const handlers = buildModelHandlers({ modelProfiles: [], logger, locale: "ko", profilesAccessor: accessor });
    return { accessor, handlers, order };
  }

  it("T-155 H01 params 없는 models.list 는 성공하고 refreshLocalServers 를 부르지 않는다", async () => {
    const { accessor, handlers } = stubAccessor();
    const result = (await handlers["models.list"]!(undefined)) as { models: ModelProfileEntry[] };
    expect(result.models).toEqual([R1]);
    expect(accessor.refreshLocalServers).not.toHaveBeenCalled();
    await handlers["models.list"]!({});
    expect(accessor.refreshLocalServers).not.toHaveBeenCalled();
  });

  it("T-155 H02 {refreshLocal:true} 는 refreshLocalServers 1회를 getProfiles 보다 먼저 부른다", async () => {
    const { accessor, handlers, order } = stubAccessor();
    await handlers["models.list"]!({ refreshLocal: true });
    expect(accessor.refreshLocalServers).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["refreshLocalServers", "getProfiles"]);
  });

  it("T-155 H02 실제 accessor 에서는 응답에 새로 받은 L2 가 들어 있다", async () => {
    const t = setup();
    await t.ids();
    const handlers = buildModelHandlers({ modelProfiles: [], logger, locale: "ko", profilesAccessor: t.accessor });
    const result = (await handlers["models.list"]!({ refreshLocal: true })) as { models: ModelProfileEntry[] };
    expect(result.models.map((m) => m.profileId)).toEqual(["r1", "r2", "l1", "l2"]);
  });

  it("T-155 H03 {refreshLocal:false} 는 refreshLocalServers 를 부르지 않는다", async () => {
    const { accessor, handlers } = stubAccessor();
    await handlers["models.list"]!({ refreshLocal: false });
    expect(accessor.refreshLocalServers).not.toHaveBeenCalled();
  });

  it("T-155 H04 {refreshLocal:'yes'} 는 INVALID_REQUEST 이고 refreshLocalServers 를 부르지 않는다", async () => {
    const { accessor, handlers } = stubAccessor();
    await expect(handlers["models.list"]!({ refreshLocal: "yes" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
    expect(accessor.refreshLocalServers).not.toHaveBeenCalled();
  });

  it("T-155 H05 chat.send 는 refreshLocalServers 를 부르지 않는다", async () => {
    const { accessor } = stubAccessor();
    const handlers = buildChatHandlers({
      agentService: makeAgentService({
        runAgent: vi.fn().mockReturnValue({ runId: "run-1", acceptedAt: "t", sessionId: "s", sessionKey: "s1" }),
      }),
      logger: logger as never,
      profilesAccessor: accessor,
    });
    await handlers["chat.send"]!({ sessionKey: "s1", message: "hello" });
    expect(accessor.refreshLocalServers).not.toHaveBeenCalled();
  });

  it("T-155 H06 {refreshLocal:true} 에서 로컬 fetch 가 reject 해도 성공 응답이고 목록은 직전 캐시", async () => {
    const t = setup();
    await t.ids();
    t.state.local = () => Promise.reject(new Error("down"));
    const handlers = buildModelHandlers({ modelProfiles: [], logger, locale: "ko", profilesAccessor: t.accessor });
    const result = (await handlers["models.list"]!({ refreshLocal: true })) as { models: ModelProfileEntry[] };
    expect(result.models.map((m) => m.profileId)).toEqual(["r1", "r2", "l1"]);
    expect(existsSync(cachePath)).toBe(true);
  });
});
