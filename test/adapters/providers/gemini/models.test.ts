import { afterEach, describe, expect, it, vi } from "vitest";
import { listGeminiModels } from "../../../../src/adapters/providers/gemini/models.js";
import { providerDescriptor } from "../../../../src/contracts/providers/descriptor.js";
import type { ModelProfileEntry } from "../../../../src/contracts/gateway/payloads.js";

// Moved from test/platform/models/model-fetcher.test.ts (T-130): the listing now lives in the gemini family
// adapter; the old `(apiKey, fallback)` call is this helper.
const fetchGoogleModelProfiles = (apiKey: string, fallback: ModelProfileEntry[]) =>
  listGeminiModels({
    providerId: "google",
    apiKey,
    baseUrl: null,
    fallback,
    defaultContextWindow: providerDescriptor("google").defaultContextWindow,
    timeoutMs: 5_000,
  });

const fallback: ModelProfileEntry[] = [
  { profileId: "gemini-2.5-flash", provider: "google", model: "gemini-2.5-flash", isDefault: false, contextWindow: 1_048_576 },
];

function jsonResponse(body: unknown, ok = true): Response {
  return {
    ok,
    json: async () => body,
  } as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchGoogleModelProfiles()", () => {
  it("gemini-* + generateContent 지원 모델만 채택, inputTokenLimit을 contextWindow로 사용", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          models: [
            {
              name: "models/gemini-2.5-flash",
              inputTokenLimit: 1_048_576,
              supportedGenerationMethods: ["generateContent", "countTokens"],
            },
            {
              name: "models/gemini-3.1-pro-preview",
              inputTokenLimit: 2_000_000,
              supportedGenerationMethods: ["generateContent"],
            },
          ],
        }),
      ),
    );

    const result = await fetchGoogleModelProfiles("test-key", fallback);

    expect(result).toEqual([
      { profileId: "gemini-2.5-flash", provider: "google", model: "gemini-2.5-flash", isDefault: false, contextWindow: 1_048_576 },
      { profileId: "gemini-3.1-pro-preview", provider: "google", model: "gemini-3.1-pro-preview", isDefault: false, contextWindow: 2_000_000 },
    ]);
  });

  it("TTS·이미지·로보틱스·computer-use·customtools 변형은 제외", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          models: [
            { name: "models/gemini-2.5-flash", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-2.5-flash-preview-tts", inputTokenLimit: 8192, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3-pro-image-preview", inputTokenLimit: 131_072, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-robotics-er-1.5-preview", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-2.5-computer-use-preview-10-2025", inputTokenLimit: 131_072, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3.1-pro-preview-customtools", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
          ],
        }),
      ),
    );

    const result = await fetchGoogleModelProfiles("test-key", fallback);

    expect(result.map((p) => p.profileId)).toEqual(["gemini-2.5-flash"]);
  });

  it("generateContent 미지원 모델은 제외 (e.g. embedding)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          models: [
            { name: "models/gemini-embedding-001", inputTokenLimit: 2048, supportedGenerationMethods: ["embedContent"] },
          ],
        }),
      ),
    );

    const result = await fetchGoogleModelProfiles("test-key", fallback);

    expect(result).toEqual(fallback);
  });

  it("gemini- 접두사가 아닌 모델은 제외", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          models: [
            { name: "models/text-embedding-004", inputTokenLimit: 2048, supportedGenerationMethods: ["generateContent"] },
          ],
        }),
      ),
    );

    const result = await fetchGoogleModelProfiles("test-key", fallback);

    expect(result).toEqual(fallback);
  });

  it("inputTokenLimit 누락 시 기본 컨텍스트 윈도우(1,048,576)로 대체", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }],
        }),
      ),
    );

    const result = await fetchGoogleModelProfiles("test-key", fallback);

    expect(result[0]?.contextWindow).toBe(1_048_576);
  });

  it("HTTP 실패(res.ok=false) 시 fallback 반환", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({}, false)));

    const result = await fetchGoogleModelProfiles("test-key", fallback);

    expect(result).toEqual(fallback);
  });

  it("네트워크 예외(fetch reject) 시 fallback 반환", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));

    const result = await fetchGoogleModelProfiles("test-key", fallback);

    expect(result).toEqual(fallback);
  });

  it("gemini-* 매칭 모델이 0개면 fallback 반환", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ models: [] })));

    const result = await fetchGoogleModelProfiles("test-key", fallback);

    expect(result).toEqual(fallback);
  });

  it("최신 2개 세대만 유지 — 구세대(2.x)는 3.x가 있으면 제외", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          models: [
            { name: "models/gemini-2.5-flash", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-2.5-pro", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-2.0-flash", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3-flash-preview", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3.1-pro-preview", inputTokenLimit: 2_000_000, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-3.5-flash", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
          ],
        }),
      ),
    );

    const result = await fetchGoogleModelProfiles("test-key", fallback);

    // 최신 2세대(3.5, 3.1)만 남고 3.0·2.5·2.0은 제외.
    expect(result.map((p) => p.profileId).sort()).toEqual(["gemini-3.1-pro-preview", "gemini-3.5-flash"]);
  });

  it("버전 없는 -latest 별칭은 노이즈로 간주해 제외", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          models: [
            { name: "models/gemini-2.5-flash", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-flash-latest", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-pro-latest", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
          ],
        }),
      ),
    );

    const result = await fetchGoogleModelProfiles("test-key", fallback);

    expect(result.map((p) => p.profileId)).toEqual(["gemini-2.5-flash"]);
  });

  it("apiKey를 쿼리스트링에 URL-encode해 전달", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ models: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchGoogleModelProfiles("key with spaces", fallback);

    const calledUrl = fetchMock.mock.calls[0]?.[0] as string;
    expect(calledUrl).toContain("key=key%20with%20spaces");
    expect(calledUrl).toContain("generativelanguage.googleapis.com/v1beta/models");
  });

  // T-1547 — 응답은 contracts 의 parseGoogleListModels 로 읽는다.
  it("G5 모양이 틀린 응답은 fallback, 실패 사유는 parse(network 아님)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ models: [{}] })));
    const failures: unknown[] = [];
    const result = await listGeminiModels({
      providerId: "google",
      apiKey: "k",
      baseUrl: null,
      fallback,
      defaultContextWindow: providerDescriptor("google").defaultContextWindow,
    timeoutMs: 5_000,
      onFailure: (failure) => failures.push(failure),
    });
    expect(result).toBe(fallback);
    expect(failures).toEqual([{ reason: "parse" }]);
  });

  it("G6 models 가 없는 응답은 모양이 맞다 — 0개라 fallback, 사유는 empty", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({})));
    const failures: unknown[] = [];
    const result = await listGeminiModels({
      providerId: "google",
      apiKey: "k",
      baseUrl: null,
      fallback,
      defaultContextWindow: providerDescriptor("google").defaultContextWindow,
    timeoutMs: 5_000,
      onFailure: (failure) => failures.push(failure),
    });
    expect(result).toBe(fallback);
    expect(failures).toEqual([{ reason: "empty" }]);
  });
});

describe("listGeminiModels — 요청 URL (T-1553)", () => {
  const list = (baseUrl: string | null) =>
    listGeminiModels({ providerId: "google", apiKey: "k", baseUrl, fallback, defaultContextWindow: 1, timeoutMs: 5_000 });

  it("T-1553 M-U1 baseUrl 이 없으면 Google 기본 루트 + v1beta/models", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ models: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await list(null);
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\?key=k&pageSize=200$/);
  });

  it("T-1553 M-U2 baseUrl 은 버전을 뺀 루트 — 목록이 버전을 붙인다", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ models: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await list("http://127.0.0.1:9/gw");
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url.startsWith("http://127.0.0.1:9/gw/v1beta/models")).toBe(true);
    expect(url).not.toContain("v1beta/v1beta");
  });
});

describe("T-2111 호출자가 아는 창", () => {
  it("C6·C8 응답의 inputTokenLimit → knownContextWindow → defaultContextWindow 순서", async () => {
    const methods = { supportedGenerationMethods: ["generateContent"] };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          models: [
            { name: "models/gemini-3.5-flash", inputTokenLimit: 5, ...methods },
            { name: "models/gemini-3.1-pro-preview", ...methods },
            { name: "models/gemini-3.5-new", ...methods },
          ],
        }),
      ),
    );
    const result = await listGeminiModels({
      providerId: "google", apiKey: "k", baseUrl: null, fallback, defaultContextWindow: 77, timeoutMs: 5_000,
      knownContextWindow: (model) => (model === "gemini-3.5-new" ? undefined : 999),
    });
    expect(Object.fromEntries(result.map((p) => [p.model, p.contextWindow]))).toEqual({
      "gemini-3.5-flash": 5,
      "gemini-3.1-pro-preview": 999,
      "gemini-3.5-new": 77,
    });
  });
});

describe("T-2166 부 번호 10 이상인 세대", () => {
  it.each([
    ["G1 3.10 이 가장 최신", ["gemini-3.8-flash", "gemini-3.9-flash", "gemini-3.10-flash"], ["gemini-3.9-flash", "gemini-3.10-flash"]],
    ["G2 3.1 과 3.10 은 다른 세대", ["gemini-3.1-pro", "gemini-3.9-flash", "gemini-3.10-flash"], ["gemini-3.9-flash", "gemini-3.10-flash"]],
    ["G3 부 번호 없는 세대", ["gemini-3-flash-preview", "gemini-2.5-pro", "gemini-2.0-flash"], ["gemini-3-flash-preview", "gemini-2.5-pro"]],
  ])("%s", async (_case, listed, kept) => {
    const models = listed.map((id) => ({
      name: `models/${id}`,
      inputTokenLimit: 1_048_576,
      supportedGenerationMethods: ["generateContent"],
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ models })));
    const result = await fetchGoogleModelProfiles("test-key", fallback);
    expect(result.map((p) => p.profileId)).toEqual(kept);
  });
});

describe("T-2247 최신 두 세대 + 내장 목록", () => {
  it.each([
    [
      "L1 최신 두 세대에 서버가 주는 내장 모델을 더한다(서버 순서)",
      ["gemini-2.5-flash", "gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-helium", "gemini-4-neon"],
      ["gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-helium", "gemini-4-neon"],
    ],
    ["L2 내장이 아닌 별칭은 빠진다", ["gemini-flash-latest", "gemini-helium", "gemini-4-neon"], ["gemini-helium", "gemini-4-neon"]],
    ["L3 서버가 주지 않은 내장 모델은 더하지 않는다", ["gemini-3.6-flash"], ["gemini-3.6-flash"]],
    ["L4 번호 있는 모델이 없어도 내장은 남는다", ["gemini-helium", "gemini-flash-latest"], ["gemini-helium"]],
    ["L5 남는 게 없으면 전부", ["gemini-flash-latest", "gemini-pro-latest"], ["gemini-flash-latest", "gemini-pro-latest"]],
  ])("%s", async (_case, listed, kept) => {
    const models = listed.map((id) => ({
      name: `models/${id}`,
      inputTokenLimit: 1_048_576,
      supportedGenerationMethods: ["generateContent"],
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ models })));
    const result = await fetchGoogleModelProfiles("test-key", fallback);
    expect(result.map((p) => p.model)).toEqual(kept);
  });
});
