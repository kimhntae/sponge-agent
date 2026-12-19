/**
 * 웹 도구 설정 계약 — 지금 쓰이는 설정은 그대로 통과하고(C1~C3), 지운 기능의 키는 경고 대상으로(C4·C5),
 * 타입이 틀린 섹션은 거부한다(C7~C9 — 호출자가 그 도구를 끈다).
 */
import { describe, expect, it } from "vitest";
import {
  configuredSearchApiKey,
  KEYED_SEARCH_BACKENDS,
  parseWebFetchConfig,
  parseWebSearchConfig,
  searchKeyEnvNames,
} from "../../../src/contracts/tools/web-config.js";

const web = (section: Record<string, unknown>) => ({ tools: { web: section } });

describe("parseWebFetchConfig", () => {
  it("C1 문서 예시 설정은 경고 없이 값 그대로", () => {
    const fetch = { enabled: true, maxChars: 50_000, timeoutSeconds: 20, cacheTtlMinutes: 10, readability: true, userAgent: "my-agent/1" };
    expect(parseWebFetchConfig(web({ fetch }))).toEqual({ ok: true, config: fetch });
  });

  it("C1 contentPolicy·ogp·한도 필드도 통과", () => {
    const fetch = {
      maxCharsCap: 100_000,
      maxResponseBytes: 2_000_000,
      maxRedirects: 3,
      contentPolicy: { allowedDomains: ["example.com"], maxContentBytes: 1_000 },
      ogp: { enabled: false },
    };
    expect(parseWebFetchConfig(web({ fetch }))).toEqual({ ok: true, config: fetch });
  });

  it.each([[undefined], [{}], [{ tools: {} }], [{ tools: { web: {} } }]])("C2 섹션이 없으면 빈 설정, 경고 0건 (%j)", (config) => {
    expect(parseWebFetchConfig(config)).toEqual({ ok: true, config: {} });
  });

  it("C3 모르는 추가 속성은 거부하지 않고 경고도 없다", () => {
    const result = parseWebFetchConfig(web({ fetch: { maxChars: 10, someFutureKey: { a: 1 } } }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.maxChars).toBe(10);
    }
  });

  it.each([
    { maxChars: 10, firecrawl: { apiKey: "k" } },
    { maxChars: 10, contentPolicy: { scanForInjection: true } },
  ])("web-removed-keys-pass 지운 키가 든 fetch 설정은 그대로 통과한다 (%j)", (fetch) => {
    const result = parseWebFetchConfig(web({ fetch }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.maxChars).toBe(10);
  });

  it("C7 알려진 필드의 타입이 틀리면 거부 — 어느 경로인지 알려 준다", () => {
    const result = parseWebFetchConfig(web({ fetch: { maxChars: "lots" } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((issue) => issue.path).join(" ")).toContain("maxChars");
  });

  it("C8 enabled:false 와 틀린 필드가 함께 있어도 '유효한 기본값'이 되지 않는다 (거부)", () => {
    expect(parseWebFetchConfig(web({ fetch: { enabled: false, timeoutSeconds: "x" } })).ok).toBe(false);
  });

  it("섹션 자체가 객체가 아니면 거부", () => {
    expect(parseWebFetchConfig(web({ fetch: "on" })).ok).toBe(false);
  });
});

describe("parseWebSearchConfig", () => {
  it("C1 문서 예시 설정은 경고 없이 값 그대로", () => {
    const search = { enabled: true, provider: "brave", apiKey: "k", maxResults: 5, claudeNative: { model: "haiku", timeoutSeconds: 30 } };
    expect(parseWebSearchConfig(web({ search }))).toEqual({ ok: true, config: search });
  });

  it("C2 섹션이 없으면 빈 설정", () => {
    expect(parseWebSearchConfig({})).toEqual({ ok: true, config: {} });
  });

  it("C3 모르는 추가 속성은 거부하지 않는다", () => {
    expect(parseWebSearchConfig(web({ search: { provider: "auto", future: 1 } })).ok).toBe(true);
  });

  it("web-removed-keys-pass search.perplexity·search.grok 섹션이 있어도 통과한다", () => {
    const result = parseWebSearchConfig(web({ search: { provider: "brave", perplexity: { apiKey: "p" }, grok: { apiKey: "g" } } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.provider).toBe("brave");
  });

  it.each(["perplexity", "grok", "duckduckgo", " DuckDuckGo "])("C5 지운 provider %j 도 모르는 값처럼 그대로 통과한다", (provider) => {
    expect(parseWebSearchConfig(web({ search: { provider } }))).toEqual({ ok: true, config: { provider } });
  });

  it("C6 모르는 provider 는 계약에서 거부하지 않는다 — 어떤 backend 가 있는지는 검색 도구가 판단", () => {
    expect(parseWebSearchConfig(web({ search: { provider: "bing" } }))).toEqual({ ok: true, config: { provider: "bing" } });
  });

  it("C9 provider 가 문자열이 아니면 거부", () => {
    const result = parseWebSearchConfig(web({ search: { provider: 42 } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((issue) => issue.path).join(" ")).toContain("provider");
  });
});

describe("키가 필요한 검색 backend 표 (T-222 D1·D2)", () => {
  it("C2 예전 search.apiKey 는 검사를 통과한다 — 읽는 곳이 없을 뿐", () => {
    const result = parseWebSearchConfig(web({ search: { apiKey: "k" } }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(configuredSearchApiKey(result.config, "brave")).toBeUndefined();
  });

  it.each([
    [{ apiKey: "  k  " }, "k"],
    [{ apiKey: "   " }, undefined],
    [{}, undefined],
  ])("C3 표의 모든 id 에 대해 칸 %j → %j (trim, 빈 값은 없음)", (section, expected) => {
    for (const { id } of KEYED_SEARCH_BACKENDS) {
      const result = parseWebSearchConfig(web({ search: { [id]: section } }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(configuredSearchApiKey(result.config, id)).toBe(expected);
    }
  });

  it("C3 칸의 apiKey 가 문자열이 아니면 거부한다", () => {
    expect(parseWebSearchConfig(web({ search: { brave: { apiKey: 1 } } })).ok).toBe(false);
  });

  it("표의 환경변수 이름 목록은 표 순서 그대로", () => {
    expect(searchKeyEnvNames()).toEqual(KEYED_SEARCH_BACKENDS.map((row) => row.envVar));
    expect(searchKeyEnvNames()).toContain("BRAVE_API_KEY");
  });
});
