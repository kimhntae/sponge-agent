/**
 * The web tools take env-var keys, transport and caches by injection (design 20261018_ambient-state-rules D1·D2·D3).
 * - Keys: config wins over injected env keys.
 * - No hidden `process.env` reads: a key set only in `process.env` is not seen.
 * - Caches: sharing follows the `WebToolDeps` object — same deps share, different deps do not.
 * - No hidden defaults: `WebToolDeps` must carry the guarded fetch and both caches (A2).
 */
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { createWebSearchTools } from "../../../../src/adapters/tools/web/search-tool.js";
import { createWebTools, type WebToolDeps } from "../../../../src/adapters/tools/web/index.js";
import type { GuardedFetch } from "../../../../src/adapters/tools/web/fetch-guard.js";
import type { HttpFetch } from "../../../../src/adapters/tools/web/search-providers/index.js";
import { claudecode, searchRegistryDeps, testWebToolDeps } from "../../../helpers/web-tool-deps.js";
import type { WebToolKeys } from "../../../../src/platform/config/env.js";

const BRAVE_RESPONSE = { web: { results: [{ title: "R", url: "https://example.com/1", description: "d" }] } };

function braveHttp() {
  return vi.fn<HttpFetch>(async () => new Response(JSON.stringify(BRAVE_RESPONSE), { status: 200, headers: { "content-type": "application/json" } }));
}

const signal = new AbortController().signal;
const tokens = (http: ReturnType<typeof braveHttp>) => http.mock.calls.map(([, init]) => init.headers["X-Subscription-Token"]);

function searchConfig(search: Record<string, unknown>) {
  return { tools: { web: { search } } };
}

/** Auto mode lists `web_search` only when some backend is available — with claude-native off this tells whether the keys made brave available. */
async function autoModeAvailable(envKeys?: WebToolKeys): Promise<boolean> {
  const web = testWebToolDeps({ keys: envKeys ?? {} });
  const registry = new CompositeToolRegistry(createWebSearchTools({}, undefined, claudecode(false), searchRegistryDeps(web)));
  return (await registry.listTools()).length > 0;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("brave — 주입된 env 키", () => {
  it("B1 config 키가 없으면 envKeys.brave 로 가용하고 그 키로 요청한다", async () => {
    expect(await autoModeAvailable({ brave: "e" })).toBe(true);
    const http = braveHttp();
    const web = testWebToolDeps({ keys: { brave: "e" }, httpFetch: http });
    await new CompositeToolRegistry(createWebSearchTools(searchConfig({ provider: "brave" }), undefined, claudecode(false), searchRegistryDeps(web))).executeTool("web_search", { query: "b1" }, signal);
    expect(tokens(http)).toEqual(["e"]);
  });

  it("B2 config 키와 env 키가 둘 다 있으면 config 키를 쓴다 (config → env 우선순위 유지)", async () => {
    const http = braveHttp();
    const web = testWebToolDeps({ keys: { brave: "e" }, httpFetch: http });
    await new CompositeToolRegistry(createWebSearchTools(searchConfig({ provider: "brave", brave: { apiKey: "c" } }), undefined, claudecode(false), searchRegistryDeps(web))).executeTool("web_search", { query: "b2" }, signal);
    expect(tokens(http)).toEqual(["c"]);
  });

  it("B3 키가 process.env 에만 있으면 보지 않는다 (숨은 읽기 없음)", async () => {
    vi.stubEnv("BRAVE_API_KEY", "x");
    expect(await autoModeAvailable()).toBe(false);
    const http = braveHttp();
    const registry = new CompositeToolRegistry(createWebSearchTools(searchConfig({ provider: "brave" }), undefined, claudecode(false), searchRegistryDeps(testWebToolDeps({ httpFetch: http }))));
    // T-1255: the failure is thrown as the JSON of the error object.
    const failure = await registry.executeTool("web_search", { query: "b3" }, signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!(failure instanceof Error)) throw new Error("expected the tool to reject");
    const result = JSON.parse(failure.message) as Record<string, unknown>;
    expect(result.error).toBe("web_search_failed");
    expect(http).not.toHaveBeenCalled();
  });
});

/** A guarded fetch that answers every URL with the same Markdown page and counts requests. */
function countingGuardedFetch(): GuardedFetch & { calls: number } {
  const guard = {
    calls: 0,
    async fetch(request: { url: string }) {
      guard.calls += 1;
      const response = new Response("# doc", { status: 200, headers: { "content-type": "text/markdown" } });
      return { response, finalUrl: request.url };
    },
    async close() {},
  };
  return guard;
}

describe("검색·fetch 캐시 — 공유 범위는 deps 객체가 정한다", () => {
  const braveConfig = searchConfig({ provider: "brave", brave: { apiKey: "k" } });

  it("C1 같은 deps 로 만든 레지스트리 둘은 캐시를 공유한다 (세션 간 공유 보존)", async () => {
    const http = braveHttp();
    const deps = testWebToolDeps({ httpFetch: http });
    await new CompositeToolRegistry(createWebTools(braveConfig, undefined, claudecode(false), deps)).executeTool("web_search", { query: "shared" }, signal);
    const second = (await new CompositeToolRegistry(createWebTools(braveConfig, undefined, claudecode(false), deps)).executeTool("web_search", { query: "shared" }, signal)) as Record<string, unknown>;
    expect(second.cached).toBe(true);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it("C2 deps 가 다르면 공유하지 않는다", async () => {
    const http = braveHttp();
    await new CompositeToolRegistry(createWebTools(braveConfig, undefined, claudecode(false), testWebToolDeps({ httpFetch: http }))).executeTool("web_search", { query: "split" }, signal);
    const second = (await new CompositeToolRegistry(createWebTools(braveConfig, undefined, claudecode(false), testWebToolDeps({ httpFetch: http }))).executeTool("web_search", { query: "split" }, signal)) as Record<string, unknown>;
    expect(second.cached).toBeUndefined();
    expect(http).toHaveBeenCalledTimes(2);
  });

  it("K5 fetch 캐시도 같다 — 같은 deps 는 공유(web_fetch.cache.hit, 전송 1회), 다른 deps 는 따로", async () => {
    const guard = countingGuardedFetch();
    const deps: WebToolDeps = { ...testWebToolDeps(), guardedFetch: guard };
    await new CompositeToolRegistry(createWebTools({}, undefined, claudecode(false), deps)).executeTool("web_fetch", { url: "https://example.com/k5" }, signal);
    const shared = (await new CompositeToolRegistry(createWebTools({}, undefined, claudecode(false), deps)).executeTool("web_fetch", { url: "https://example.com/k5" }, signal)) as Record<string, unknown>;
    expect(shared.cached).toBe(true);
    expect(guard.calls).toBe(1);

    const other: WebToolDeps = { ...testWebToolDeps(), guardedFetch: guard };
    const fresh = (await new CompositeToolRegistry(createWebTools({}, undefined, claudecode(false), other)).executeTool("web_fetch", { url: "https://example.com/k5" }, signal)) as Record<string, unknown>;
    expect(fresh.cached).toBeUndefined();
    expect(guard.calls).toBe(2);
  });

  it("A1 한 deps 의 guarded fetch·캐시는 레지스트리를 몇 개 만들어도 같은 인스턴스다", () => {
    const deps = testWebToolDeps();
    const first = searchRegistryDeps(deps);
    const second = searchRegistryDeps(deps);
    expect(first.cache).toBe(second.cache);
    expect(first.backends).toBe(second.backends);
    expect(deps.guardedFetch).toBe(deps.guardedFetch);
  });
});

describe("A2 숨은 기본값 없음", () => {
  it("A2 WebToolDeps 에서 guarded fetch·캐시가 빠지면 타입 오류, createWebToolRegistry 는 deps 없이 부를 수 없다", () => {
    const { guardedFetch: _g, ...withoutGuard } = testWebToolDeps();
    // @ts-expect-error — guardedFetch 는 필수다
    const noGuard: WebToolDeps = withoutGuard;
    const { caches: _c, ...withoutCaches } = testWebToolDeps();
    // @ts-expect-error — caches 는 필수다
    const noCaches: WebToolDeps = withoutCaches;
    // @ts-expect-error — web deps 는 필수 인자다
    const call = () => new CompositeToolRegistry(createWebTools({}, undefined, false));
    expect([noGuard, noCaches, call]).toHaveLength(3);
  });
});
