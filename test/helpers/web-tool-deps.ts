/**
 * 웹 도구 테스트용 의존성 — 실제 네트워크·DNS 에 닿지 않는다.
 *
 * 웹 도구는 전송(SSRF 가드가 쓰는 DNS 조회, Brave 가 쓰는 HTTP 클라이언트)을 조립 코드에서 주입받는다.
 * 여기서 만드는 기본값은 둘 다 호출되면 던진다 — 테스트가 모르는 사이에 실제 네트워크를 타면 바로 드러난다.
 * 필요한 테스트는 `resolve`·`httpFetch` 를 넘겨 갈아 끼운다.
 */
import { createWebToolDeps, type WebToolDeps } from "../../src/adapters/tools/web/index.js";
import type { ResolveHost } from "../../src/contracts/tools/resolve-host.js";
import type { HttpFetch, SpawnFn } from "../../src/adapters/tools/web/search-providers/index.js";
import type { WebToolKeys } from "../../src/platform/config/env.js";
import { MCP_BRIDGE_PROVIDER_ID, type ProviderId } from "../../src/contracts/providers/descriptor.js";
import { searchFolder } from "./work-folders.js";

export const offlineResolve: ResolveHost = async (hostname) => {
  throw new Error(`test: DNS is disabled (${hostname})`);
};

export const offlineHttpFetch: HttpFetch = async (url) => {
  throw new Error(`test: HTTP is disabled (${url})`);
};

/** claude-native 백엔드가 들어가도록 넘기는 작업 폴더 자리. 실제로 만들지 않는다. */
export const TEST_SEARCH_WORK_DIR = "/tmp/sponge-test-web-search-work";

export const offlineSpawn: SpawnFn = (command) => {
  throw new Error(`test: process spawn is disabled (${command})`);
};

export function testWebToolDeps(
  options: { keys?: WebToolKeys; resolve?: ResolveHost; httpFetch?: HttpFetch; spawn?: SpawnFn } = {},
): WebToolDeps {
  return createWebToolDeps(options.keys ?? {}, {
    resolve: options.resolve ?? offlineResolve,
    httpFetch: options.httpFetch ?? offlineHttpFetch,
    spawn: options.spawn ?? offlineSpawn,
    // 조립이 넘기는 claude-native 고정 작업 폴더 자리(T-1884) — 테스트 spawn 은 가짜라 폴더를 쓰지 않는다.
    searchWorkFolder: searchFolder(TEST_SEARCH_WORK_DIR),
  });
}

/** `createWebFetchTools` 의 세 번째 인자. */
export function fetchRegistryDeps(web: WebToolDeps = testWebToolDeps()) {
  return { guardedFetch: web.guardedFetch, extractPage: web.extractPage, cache: web.caches.fetch };
}

/**
 * `createWebSearchTools`·`createWebTools` 의 켜진 provider 집합 — claude-native 가용성은 이 집합에
 * claudecode 가 있는지로 정해진다. `claudecode(true)` 는 claudecode 만 켠 집합, `false` 는 빈 집합.
 */
export function claudecode(on: boolean): ReadonlySet<ProviderId> {
  return new Set<ProviderId>(on ? [MCP_BRIDGE_PROVIDER_ID] : []);
}

/** `createWebSearchTools` 의 네 번째 인자. */
export function searchRegistryDeps(web: WebToolDeps = testWebToolDeps()) {
  return { backends: web.searchBackends, cache: web.caches.search, envKeys: web.keys };
}
