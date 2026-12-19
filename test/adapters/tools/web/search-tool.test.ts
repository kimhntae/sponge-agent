/**
 * web_search 오케스트레이션 — 체인·폴백·명시 모드·캐시.
 * Brave 의 HTTP 는 주입한 `httpFetch` 로, claude-native 는 필요한 곳에서 가짜 backend 로 바꾼다
 * (전역 fetch 를 갈아 끼우지 않는다 — A3).
 */
import { CITE_SOURCES_HINT } from "../../../../src/adapters/tools/web/shared.js";
import { describe, it, expect, vi } from "vitest";
import { webSearchTool } from "../../../../src/adapters/tools/web/search-tool.js";
import { listedToolForTest, type TestToolRegistry } from "../../../helpers/test-tool-registry.js";
import { createBraveBackend } from "../../../../src/adapters/tools/web/search-providers/brave.js";
import { createSearchBackends, type HttpFetch, type SearchBackend, type SearchOutcome, type SpawnFn } from "../../../../src/adapters/tools/web/search-providers/index.js";
import { TtlCache } from "../../../../src/adapters/tools/web/cache.js";
import type { WebSearchPayload } from "../../../../src/adapters/tools/web/search-providers/index.js";
import type { WebToolKeys } from "../../../../src/platform/config/env.js";
import { makeLogger } from "../../../helpers/logger.js";
import { claudecode } from "../../../helpers/web-tool-deps.js";
import { MCP_BRIDGE_PROVIDER_ID } from "../../../../src/contracts/providers/descriptor.js";
import { searchFolder } from "../../../helpers/work-folders.js";

const BRAVE_RESPONSE = {
  web: {
    results: [
      { title: "Result 1", url: "https://example.com/1", description: "First result" },
      { title: "Result 2", url: "https://example.com/2", description: "Second result" },
    ],
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Brave 로 가는 HTTP — 매 호출 새 Response(본문은 한 번만 읽힌다). */
/** These tests never reach the claude-native backend's process; a spawn here is a test bug. */
const noSpawn: SpawnFn = () => {
  throw new Error("search-tool test: claude-native spawn is not expected");
};

function braveHttp(body: unknown = BRAVE_RESPONSE, status = 200) {
  return vi.fn<HttpFetch>(async () => jsonResponse(body, status));
}

/** claude CLI 를 띄우지 않는 claude-native 대역. 가용성 판정은 실제와 같다(켜진 provider 에 claudecode). */
function fakeClaudeNative(outcome: SearchOutcome = { ok: true, results: [{ title: "N", url: "https://native.example/1" }] }) {
  const run = vi.fn(async () => outcome);
  const backend: SearchBackend = {
    id: "claude-native",
    extraArgs: new Map(),
    nativeDomainFilter: true,
    isAvailable: (_cfg, ctx) => ctx.enabledProviders.has(MCP_BRIDGE_PROVIDER_ID),
    run,
  };
  return { backend, run };
}

type Options = {
  claude?: boolean;
  httpFetch?: HttpFetch;
  backends?: readonly SearchBackend[];
  envKeys?: WebToolKeys;
  logger?: ReturnType<typeof makeLogger>;
};

function registry(config: unknown, options: Options = {}) {
  const backends = options.backends ?? createSearchBackends({ httpFetch: options.httpFetch ?? braveHttp(), spawn: noSpawn, claudeNativeWorkFolder: searchFolder("/tmp/sponge-test-web-search-work") });
  const { tool, listed } = webSearchTool(config, options.logger, claudecode(options.claude ?? true), {
    backends,
    cache: new TtlCache<WebSearchPayload>({ maxEntries: 100 }),
    ...(options.envKeys ? { envKeys: options.envKeys } : {}),
  });
  return listedToolForTest(listed ? [tool] : [], tool);
}

const search = (s: Record<string, unknown>) => ({ tools: { web: { search: s } } });
const signal = new AbortController().signal;
async function run(reg: TestToolRegistry, input: Record<string, unknown>) {
  return (await reg.executeTool("web_search", input, signal)) as Record<string, unknown>;
}

// T-1255: a failed search throws the JSON of its error object; parse it back so the old assertions stay.
async function runFailed(reg: TestToolRegistry, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    await reg.executeTool("web_search", input, signal);
  } catch (error) {
    if (error instanceof Error) return JSON.parse(error.message) as Record<string, unknown>;
    throw error;
  }
  throw new Error("expected the tool to reject");
}

function propertiesOf(tool: { inputSchema: Record<string, unknown> } | undefined): Record<string, unknown> {
  const props = tool?.inputSchema["properties"];
  return typeof props === "object" && props !== null ? { ...props } : {};
}

describe("WebSearchToolRegistry.listTools", () => {
  it("claude-native 가용(claudeCodeEnabled) 시 web_search 도구 반환", async () => {
    const tools = await registry({}).listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe("web_search");
  });

  it("description이 출처 URL 인용을 안내한다 (backend 무관)", async () => {
    for (const [config, claude] of [[{}, true], [search({ provider: "brave", brave: { apiKey: "k" } }), false]] as const) {
      const tools = await registry(config, { claude }).listTools();
      expect(tools[0]?.description).toContain(CITE_SOURCES_HINT);
    }
  });

  it("아무 backend도 가용하지 않으면(claudeCodeEnabled=false, 키 없음) 도구가 노출되지 않는다", async () => {
    expect(await registry({}, { claude: false }).listTools()).toHaveLength(0);
  });

  it("비활성화 설정 시 빈 배열 반환", async () => {
    expect(await registry(search({ enabled: false })).listTools()).toHaveLength(0);
  });

  it("1순위 backend가 brave면 freshness/country 등을 설명서에 노출한다", async () => {
    const tools = await registry(search({ provider: "brave", brave: { apiKey: "brave-key" } }), { claude: false }).listTools();
    const props = propertiesOf(tools[0]);
    expect(props["freshness"]).toBeDefined();
    expect(props["allowed_domains"]).toBeDefined();
  });

  it("S5 광고 필드 집합 — brave 는 기본 4 + extra 4, claude-native 는 기본 4 (T-1258)", async () => {
    const base = ["query", "count", "allowed_domains", "blocked_domains"];
    const brave = await registry(search({ provider: "brave", brave: { apiKey: "brave-key" } }), { claude: false }).listTools();
    expect(Object.keys(propertiesOf(brave[0])).sort()).toEqual([...base, "freshness", "country", "search_lang", "ui_lang"].sort());
    expect(brave[0]?.parseInput).toBeTypeOf("function");
    expect(Object.keys(propertiesOf((await registry({}).listTools())[0]))).toEqual(base);
  });

  it("1순위 backend가 claude-native면 freshness를 설명서에 노출하지 않는다", async () => {
    const props = propertiesOf((await registry({}).listTools())[0]);
    expect(props["freshness"]).toBeUndefined();
    expect(props["allowed_domains"]).toBeDefined();
  });
});

describe("설정 계약", () => {
  it("C9 provider 가 문자열이 아니면 web_search.config.invalid 경고 + 도구 꺼짐", async () => {
    const logger = makeLogger();
    const reg = registry(search({ provider: 42 }), { logger });
    expect(logger.warn).toHaveBeenCalledWith("web_search.config.invalid", expect.objectContaining({ issues: expect.any(Array) }));
    expect(await reg.listTools()).toHaveLength(0);
    expect((await runFailed(reg, { query: "x" })).error).toContain("disabled");
  });

  it.each(["duckduckgo", "perplexity", "grok"])("C5 provider: %s 는 모르는 값 경고 1건을 남기고 auto 로 동작한다 (T-1731)", async (provider) => {
    const logger = makeLogger();
    const native = fakeClaudeNative();
    const reg = registry(search({ provider }), { logger, backends: [native.backend, createBraveBackend(braveHttp())] });
    const warned = logger.warn.mock.calls.filter(([event]) => event === "config.deprecated");
    expect(warned).toEqual([["config.deprecated", expect.objectContaining({ field: "tools.web.search.provider", hint: expect.stringContaining(`"${provider}"`) })]]);
    expect(logger.info).toHaveBeenCalledWith("web_search.chain", { mode: "auto", chain: ["claude-native"] });
    expect((await run(reg, { query: `c5-${provider}` })).backend).toBe("claude-native");
  });

  it("C6 모르는 provider 는 경고 1건(backend 목록 안내) + auto", () => {
    const logger = makeLogger();
    registry(search({ provider: "bing" }), { logger });
    const deprecated = logger.warn.mock.calls.filter(([event]) => event === "config.deprecated");
    expect(deprecated).toHaveLength(1);
    expect(deprecated[0]?.[1]).toEqual({ field: "tools.web.search.provider", hint: expect.stringContaining("claude-native, brave") });
    expect(logger.info).toHaveBeenCalledWith("web_search.chain", expect.objectContaining({ mode: "auto" }));
  });

  it("web-removed-keys-pass search.perplexity·search.grok 섹션이 남아 있어도 경고 없이 나머지 설정이 유효", async () => {
    const logger = makeLogger();
    const http = braveHttp();
    const reg = registry(search({ provider: "brave", brave: { apiKey: "k" }, perplexity: { apiKey: "p" }, grok: { apiKey: "g" } }), { logger, httpFetch: http });
    expect(logger.warn.mock.calls.filter(([event]) => event === "config.deprecated")).toEqual([]);
    expect((await run(reg, { query: "c4" })).backend).toBe("brave");
  });
});

describe("WebSearchToolRegistry.executeTool — 검증", () => {
  // T-1258 D4: the body's own error object is gone — a mismatched input throws the shared invalid-input sentence.
  it("query 없을 때 invalidInputText 문장으로 throw", async () => {
    await expect(registry({}).executeTool("web_search", {}, signal)).rejects.toThrow(/^web_search: invalid input — .*\/query/);
  });

  it("W4 광고 안 된 extra 의 타입도 본문이 전체 스키마로 본다 (claude-native 1순위)", async () => {
    await expect(registry({}).executeTool("web_search", { query: "x", freshness: 123 }, signal)).rejects.toThrow(
      /web_search: invalid input — .*\/freshness/,
    );
  });

  it("S6 비활성·backend 없음이면 틀린 입력도 검증 전에 그 결과", async () => {
    expect((await runFailed(registry(search({ enabled: false })), {})).error).toContain("disabled");
    expect((await runFailed(registry({}, { claude: false }), {})).error).toBe("web_search_unavailable");
  });

  it("알 수 없는 도구 이름 → 던진다", async () => {
    await expect(registry({}).executeTool("other_tool", { query: "test" }, signal)).rejects.toThrow("unknown tool");
  });

  it("비활성화 시 비활성화 문장으로 던진다", async () => {
    expect((await runFailed(registry(search({ enabled: false })), { query: "test" })).error).toContain("disabled");
  });

  it("가용 backend가 없으면 web_search_unavailable 반환", async () => {
    expect((await runFailed(registry({}, { claude: false }), { query: "test" })).error).toBe("web_search_unavailable");
  });

  it("allowed_domains와 blocked_domains를 동시에 주면 에러", async () => {
    const result = await runFailed(registry({}), { query: "test", allowed_domains: ["a.com"], blocked_domains: ["b.com"] });
    expect(result.error).toBe("invalid_domain_filter");
  });
});

describe("명시 모드 — 고른 backend 만, 폴백 없음 (D13)", () => {
  it("Q3 명시 brave 에 키가 없으면 즉시 web_search_failed — claude-native·HTTP 호출 0회", async () => {
    const http = braveHttp();
    const native = fakeClaudeNative();
    const reg = registry(search({ provider: "brave" }), { backends: [native.backend, createBraveBackend(http)] });
    const result = await runFailed(reg, { query: "q3" });
    expect(result.error).toBe("web_search_failed");
    expect(result.backend).toBe("brave");
    expect(http).not.toHaveBeenCalled();
    expect(native.run).not.toHaveBeenCalled();
  });

  it("Q4 명시 claude-native + freshness → 즉시 unsupported_argument, brave HTTP 0회", async () => {
    const http = braveHttp();
    const reg = registry(search({ provider: "claude-native", brave: { apiKey: "brave-key" } }), { httpFetch: http });
    const result = await runFailed(reg, { query: "q4", freshness: "pw" });
    expect(result.error).toBe("unsupported_argument");
    expect(http).not.toHaveBeenCalled();
  });

  it("Q5 명시 brave 가 500 이면 오류로 던진다 — claude-native 호출 0회", async () => {
    const native = fakeClaudeNative();
    const reg = registry(search({ provider: "brave", brave: { apiKey: "k" } }), { backends: [native.backend, createBraveBackend(braveHttp({ error: "x" }, 500))] });
    const result = await runFailed(reg, { query: "q5" });
    expect(result.error).toBe("web_search_failed");
    expect(result.backend).toBe("brave");
    expect(native.run).not.toHaveBeenCalled();
  });
});

describe("Brave (명시 모드)", () => {
  it("유효한 Brave 검색 결과 반환 (backend 필드로 식별)", async () => {
    const reg = registry(search({ provider: "brave", brave: { apiKey: "brave-test-key" } }));
    const result = await run(reg, { query: "test query" });
    expect(result.backend).toBe("brave");
    expect(result.results).toHaveLength(2);
  });

  it("Q6 결과 페이로드에 answer 키가 없다", async () => {
    const result = await run(registry(search({ provider: "brave", brave: { apiKey: "k" } })), { query: "q6" });
    expect(result).not.toHaveProperty("answer");
  });

  it("두 번째 호출 시 캐시된 결과 반환 (selector 기준 캐시 키)", async () => {
    const http = braveHttp();
    const reg = registry(search({ provider: "brave", brave: { apiKey: "brave-key" } }), { httpFetch: http });
    await run(reg, { query: "cached query" });
    const second = await run(reg, { query: "cached query" });
    expect(http).toHaveBeenCalledTimes(1);
    expect(second.cached).toBe(true);
  });

  it("allowed_domains 후처리 필터 적용 (nativeDomainFilter:false)", async () => {
    const reg = registry(search({ provider: "brave", brave: { apiKey: "brave-key" } }));
    expect((await run(reg, { query: "test", allowed_domains: ["example.com"] })).results).toHaveLength(2);
    expect((await run(reg, { query: "test2", allowed_domains: ["other.com"] })).results).toHaveLength(0);
  });
});

describe("인자 검사와 캐시 키 (T-244)", () => {
  const braveConfig = (extra: Record<string, unknown> = {}) => search({ brave: { apiKey: "brave-key" }, ...extra });

  it("S1 명시 claude-native + country → unsupported_argument, 메시지에 country", async () => {
    const http = braveHttp();
    const reg = registry(braveConfig({ provider: "claude-native" }), { httpFetch: http });
    const result = await runFailed(reg, { query: "s1", country: "KR" });
    expect(result.error).toBe("unsupported_argument");
    expect(String(result.message)).toContain("country");
    expect(String(result.message)).not.toContain("freshness");
    expect(http).not.toHaveBeenCalled();
  });

  it("S2 명시 brave + 잘못된 freshness → invalid_argument, 인자 이름 포함, HTTP 0회", async () => {
    const http = braveHttp();
    const reg = registry(braveConfig({ provider: "brave" }), { httpFetch: http });
    const result = await runFailed(reg, { query: "s2", freshness: "lastweek" });
    expect(result.error).toBe("invalid_argument");
    expect(String(result.message)).toContain("freshness");
    expect(http).not.toHaveBeenCalled();
  });

  it("S3 auto 에서 잘못된 freshness 는 폴백 없이 즉시 invalid_argument", async () => {
    const http = braveHttp();
    const reg = registry(braveConfig(), { httpFetch: http });
    const result = await runFailed(reg, { query: "s3", freshness: "lastweek" });
    expect(result.error).toBe("invalid_argument");
    expect(http).not.toHaveBeenCalled();
  });

  it("S4 명시 brave + 정상 freshness(대문자) 는 정규화된 값이 전송 URL 에 실린다", async () => {
    const http = braveHttp();
    const reg = registry(braveConfig({ provider: "brave" }), { httpFetch: http });
    expect((await run(reg, { query: "s4", freshness: "PW" })).error).toBeUndefined();
    expect(new URL(String(http.mock.calls[0]?.[0])).searchParams.get("freshness")).toBe("pw");
  });

  it.each(["search_lang", "ui_lang"] as const)("K1·K2 %s 만 달라도 캐시를 공유하지 않는다", async (arg) => {
    const http = braveHttp();
    const reg = registry(braveConfig({ provider: "brave" }), { httpFetch: http });
    await run(reg, { query: "k", [arg]: "ko" });
    const second = await run(reg, { query: "k", [arg]: "en" });
    expect(http).toHaveBeenCalledTimes(2);
    expect(second.cached).toBeUndefined();
  });

  it("K3 네 인자가 모두 같으면 캐시 적중", async () => {
    const http = braveHttp();
    const reg = registry(braveConfig({ provider: "brave" }), { httpFetch: http });
    const input = { query: "k3", country: "KR", search_lang: "ko", ui_lang: "ko-KR", freshness: "pw" };
    await run(reg, input);
    expect((await run(reg, input)).cached).toBe(true);
    expect(http).toHaveBeenCalledTimes(1);
  });
});

describe("auto 모드 폴백", () => {
  it("Q1 claude-native·brave 모두 가능하면 체인은 claude-native → brave", () => {
    const logger = makeLogger();
    registry(search({ brave: { apiKey: "k" } }), { logger, backends: [fakeClaudeNative().backend, createBraveBackend(braveHttp())] });
    expect(logger.info).toHaveBeenCalledWith("web_search.chain", { mode: "auto", chain: ["claude-native", "brave"] });
  });

  it("Q1 실제 backend 목록으로도 순서가 같다", () => {
    const logger = makeLogger();
    registry(search({ brave: { apiKey: "k" } }), { logger });
    expect(logger.info).toHaveBeenCalledWith("web_search.chain", { mode: "auto", chain: ["claude-native", "brave"] });
  });

  it("Q2 claude-native 가 실패하면 web_search.fallback 뒤 brave 결과", async () => {
    const logger = makeLogger();
    const native = fakeClaudeNative({ ok: false, reason: "unavailable", message: "cli missing" });
    const http = braveHttp();
    const reg = registry(search({ brave: { apiKey: "k" } }), { logger, backends: [native.backend, createBraveBackend(http)] });
    const result = await run(reg, { query: "q2" });
    expect(native.run).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("web_search.fallback", expect.objectContaining({ from: "claude-native", reason: "unavailable" }));
    expect(result.backend).toBe("brave");
    expect(result.fallbackFrom).toEqual(["claude-native"]);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it("OW-16b T-1884 작업 폴더 없이 만든 claude-native 는 띄우지 않고 사유와 함께 넘어가며 brave 결과가 나온다", async () => {
    const logger = makeLogger();
    const spawn = vi.fn();
    const http = braveHttp();
    const backends = createSearchBackends({ httpFetch: http, spawn: spawn as never });
    const reg = registry(search({ brave: { apiKey: "k" } }), { logger, backends });
    const result = await run(reg, { query: "ow16b" });
    expect(spawn).not.toHaveBeenCalled();
    expect(result.backend).toBe("brave");
    expect(result.fallbackFrom).toEqual(["claude-native"]);
    expect(logger.warn).toHaveBeenCalledWith(
      "web_search.fallback",
      expect.objectContaining({ from: "claude-native", reason: "unavailable", message: expect.stringMatching(/\S/) }),
    );
  });

  it("모든 backend 실패 → web_search_failed + tried 목록", async () => {
    const native = fakeClaudeNative({ ok: false, reason: "timeout", message: "slow" });
    const reg = registry(search({ brave: { apiKey: "k" } }), { backends: [native.backend, createBraveBackend(braveHttp({ error: "x" }, 500))] });
    const result = await runFailed(reg, { query: "all-fail" });
    expect(result.error).toBe("web_search_failed");
    expect(result.tried).toEqual([
      { backend: "claude-native", reason: "timeout" },
      { backend: "brave", reason: "bad_response" },
    ]);
  });

  it("결과 0건은 폴백하지 않고 그대로 성공 반환한다 — 차단이 아니라 검색어를 바꾸라는 안내만 덧붙인다 (T-1478)", async () => {
    const http = braveHttp({ web: { results: [] } });
    const reg = registry(search({ brave: { apiKey: "k" } }), { claude: false, httpFetch: http });
    const result = await run(reg, { query: "zero" });
    expect(result.backend).toBe("brave");
    expect(result.results).toEqual([]);
    expect(http).toHaveBeenCalledTimes(1);
    expect(result.blocked).toBeUndefined();
    expect(result.blockSignal).toBeUndefined();
    expect(String(result.notice)).toContain("Change the query");
    expect(String(result.notice)).not.toContain("blocked by the site");
  });

  it("결과가 있으면 blocked 표식이 없다", async () => {
    const result = await run(registry(search({ brave: { apiKey: "k" } }), { claude: false }), { query: "has-results" });
    expect(result.blocked).toBeUndefined();
  });

  it("auto 모드에서 freshness 미지원 backend(claude-native)는 건너뛰고 다음 후보를 시도한다", async () => {
    const native = fakeClaudeNative();
    const reg = registry(search({ brave: { apiKey: "k" } }), { backends: [native.backend, createBraveBackend(braveHttp())] });
    const result = await run(reg, { query: "auto-freshness", freshness: "pw" });
    expect(native.run).not.toHaveBeenCalled();
    expect(result.backend).toBe("brave");
  });

  it("T-222 C14 auto 에서 search_lang 미지원 claude-native 는 실행하지 않고 tried 에 unsupported_args, brave 가 그 인자로 실행", async () => {
    const native = fakeClaudeNative({ ok: false, reason: "timeout", message: "x" });
    const http = braveHttp({ error: "x" }, 500);
    const reg = registry(search({ brave: { apiKey: "k" } }), { backends: [native.backend, createBraveBackend(http)] });
    const result = await runFailed(reg, { query: "c14", search_lang: "ko" });
    expect(native.run).not.toHaveBeenCalled();
    expect(new URL(String(http.mock.calls[0]?.[0])).searchParams.get("search_lang")).toBe("ko");
    expect(result.tried).toEqual([
      { backend: "claude-native", reason: "unsupported_args" },
      { backend: "brave", reason: "bad_response" },
    ]);
  });

  it("T-222 C15 auto 체인에 그 인자를 받는 backend 가 없으면 어느 run 도 불리지 않고 tried 가 전부 unsupported_args", async () => {
    const native = fakeClaudeNative();
    const reg = registry(search({}), { backends: [native.backend] });
    const result = await runFailed(reg, { query: "c15", country: "KR" });
    expect(native.run).not.toHaveBeenCalled();
    expect(result.error).toBe("web_search_failed");
    expect(result.tried).toEqual([{ backend: "claude-native", reason: "unsupported_args" }]);
  });
});

describe("Brave 키 칸 (T-222 D2)", () => {
  it("C1 search.brave.apiKey 로 Brave 가 켜지고 그 키로 요청한다", async () => {
    const http = braveHttp();
    const reg = registry(search({ brave: { apiKey: "k" } }), { claude: false, httpFetch: http });
    const result = await run(reg, { query: "c1" });
    expect(result.backend).toBe("brave");
    expect(http.mock.calls[0]?.[1]?.headers["X-Subscription-Token"]).toBe("k");
  });

  it("C2 예전 search.apiKey 는 효과가 없다 — 키 없을 때와 같은 결과", async () => {
    const http = braveHttp();
    const old = await runFailed(registry(search({ apiKey: "k" }), { claude: false, httpFetch: http }), { query: "c2" });
    const none = await runFailed(registry(search({}), { claude: false, httpFetch: http }), { query: "c2" });
    expect(old).toEqual(none);
    expect(old.error).toBe("web_search_unavailable");
    expect(http).not.toHaveBeenCalled();
  });
});
