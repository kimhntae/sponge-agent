/**
 * Brave backend — 응답을 계약으로 읽고(P1~P3), 실패 상태를 분류한다(P4). HTTP 는 주입한 가짜다.
 */
import { describe, expect, it, vi } from "vitest";
import { createBraveBackend, type HttpFetch } from "../../../../../src/adapters/tools/web/search-providers/brave.js";
import type { StoredSecret } from "../../../../../src/contracts/secrets/secret-store.js";
import type { SearchRunParams } from "../../../../../src/adapters/tools/web/search-providers/types.js";

function params(overrides: Partial<SearchRunParams> = {}): SearchRunParams {
  return { cfg: { brave: { apiKey: "k" } }, query: "q", count: 5, timeoutSeconds: 5, extras: {}, signal: new AbortController().signal, ...overrides };
}

function answering(body: string, status = 200) {
  return vi.fn<HttpFetch>(async () => new Response(body, { status, headers: { "content-type": "application/json" } }));
}

describe("Brave backend", () => {
  it("P1 결과를 title·url·snippet·published 로 옮긴다 — 추가 필드는 무시", async () => {
    const body = { web: { results: [{ title: "A", url: "https://a.example/", description: "d", age: "1 day", extra_snippets: ["x"] }] } };
    const outcome = await createBraveBackend(answering(JSON.stringify(body))).run(params());
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.results[0]).toMatchObject({ title: "A", url: "https://a.example/", snippet: "d", published: "1 day" });
  });

  it("P2 web 키가 없으면 빈 결과 — 오류 아님", async () => {
    expect(await createBraveBackend(answering("{}")).run(params())).toEqual({ ok: true, results: [] });
  });

  it.each([['{"web":{"results":"oops"}}'], ["<html>not json</html>"]])("P3 모양이 틀린·JSON 아닌 응답은 bad_response (%s)", async (body) => {
    const outcome = await createBraveBackend(answering(body)).run(params());
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toBe("bad_response");
  });

  it.each([
    [401, "auth"],
    [403, "auth"],
    [429, "rate_limit"],
    [500, "bad_response"],
  ] as const)("P4 HTTP %i → %s", async (status, reason) => {
    const outcome = await createBraveBackend(answering('{"error":"x"}', status)).run(params());
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toBe(reason);
  });

  it("T-2430 B 저장소의 키가 설정·환경보다 먼저고, 못 읽으면 다음 자리, 아무 데도 없으면 그 사실을 말한다", async () => {
    const sentKey = async (answer: StoredSecret, overrides: Partial<SearchRunParams>) => {
      const http = answering("{}");
      const storedKeys = { read: async () => answer, peek: () => answer.kind };
      const outcome = await createBraveBackend(http).run(params({ storedKeys, ...overrides }));
      return http.mock.calls[0]?.[1]?.headers["X-Subscription-Token"] ?? (outcome.ok ? "" : outcome.message);
    };
    const locked: StoredSecret = { kind: "unreadable", reason: "locked" };
    const envKeys = { brave: "E" };
    expect(await sentKey({ kind: "found", value: "S" }, { envKeys })).toBe("S");
    expect(await sentKey({ kind: "none" }, { envKeys })).toBe("k");
    expect(await sentKey({ kind: "none" }, { cfg: {}, envKeys })).toBe("E");
    expect(await sentKey(locked, { envKeys })).toBe("k");
    expect(await sentKey(locked, { cfg: {}, envKeys })).toBe("E");
    expect(await sentKey(locked, { cfg: {} })).toContain("could not be read");
    expect(await sentKey({ kind: "none" }, { cfg: {} })).toContain("not configured");
  });

  it("T-2430 저장소에 있거나 못 읽는 키도 검색을 켠다", () => {
    const available = (kind: StoredSecret["kind"]) =>
      createBraveBackend(answering("{}")).isAvailable({}, {
        enabledProviders: new Set(),
        storedKeys: { read: async () => ({ kind: "none" }), peek: () => kind },
      });
    expect((["found", "unreadable", "missing", "none"] as const).map(available)).toEqual([true, true, false, false]);
  });

  it("요청에 키·쿼리·옵션이 실린다", async () => {
    const http = answering("{}");
    await createBraveBackend(http).run(params({ extras: { freshness: "pw", country: "KR" } }));
    const [url, init] = http.mock.calls[0] ?? [];
    expect(init?.headers["X-Subscription-Token"]).toBe("k");
    const sent = new URL(String(url));
    expect(sent.searchParams.get("q")).toBe("q");
    expect(sent.searchParams.get("freshness")).toBe("pw");
    expect(sent.searchParams.get("country")).toBe("KR");
  });

  it("T-222 C13 extras 네 인자가 지금과 같은 쿼리 키·값으로 실리고, 빈 extras 면 네 키 모두 없다", async () => {
    const extras = { country: "KR", search_lang: "ko", ui_lang: "ko-KR", freshness: "pw" };
    const full = answering("{}");
    await createBraveBackend(full).run(params({ extras }));
    const sent = new URL(String(full.mock.calls[0]?.[0])).searchParams;
    for (const [key, value] of Object.entries(extras)) expect(sent.get(key), key).toBe(value);

    const empty = answering("{}");
    await createBraveBackend(empty).run(params({ extras: {} }));
    const bare = new URL(String(empty.mock.calls[0]?.[0])).searchParams;
    for (const key of Object.keys(extras)) expect(bare.has(key), key).toBe(false);
  });

  it("T-222 extraArgs 는 네 인자를 그대로 노출한다", () => {
    expect([...createBraveBackend(answering("{}")).extraArgs.keys()].sort()).toEqual(
      ["country", "freshness", "search_lang", "ui_lang"],
    );
  });
});

describe("Brave extraArgs — 인자별 값 검사 (T-244)", () => {
  const freshness = createBraveBackend(answering("{}")).extraArgs.get("freshness");

  it.each(["pd", "pw", "pm", "py", "PW", " pd ", "2026-01-01to2026-02-01"])("B1·B2 freshness %s 는 받아들여진다", (value) => {
    expect(freshness?.normalize?.(value)).toEqual(expect.any(String));
  });

  it.each(["yesterday", "2026-02-01to2026-01-01", "", "2026-1-1to2026-2-1"])("B3 freshness %j 는 거부(undefined)된다", (value) => {
    expect(freshness?.normalize?.(value)).toBeUndefined();
  });

  it("B4 country·search_lang·ui_lang 은 값 검사 없이 같은 이름으로 실린다", () => {
    const { extraArgs } = createBraveBackend(answering("{}"));
    for (const arg of ["country", "search_lang", "ui_lang"] as const) {
      expect(extraArgs.get(arg)).toEqual({ param: arg });
    }
  });
});
