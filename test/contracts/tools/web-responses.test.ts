/**
 * 외부 응답 계약 — 실제보다 엄격하면 정상 응답이 bad_response 가 된다. 선택 필드 누락·추가 필드는 통과해야 한다.
 */
import { describe, expect, it } from "vitest";
import { parseBraveSearchResponse, parseClaudeSearchHit, parseClaudeWebSearchLink } from "../../../src/contracts/tools/web-responses.js";

describe("parseBraveSearchResponse", () => {
  it("P1 추가 필드(extra_snippets·profile·…)가 있어도 결과를 읽는다", () => {
    const body = {
      type: "search",
      query: { original: "q" },
      web: {
        type: "search",
        results: [
          { title: "A", url: "https://a.example/", description: "d", age: "2 days ago", extra_snippets: ["x"], profile: { name: "A" } },
          { title: "B", url: "https://b.example/", description: "e", language: "en" },
        ],
      },
      mixed: {},
    };
    const parsed = parseBraveSearchResponse(body);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.web?.results?.map((r) => r.url)).toEqual(["https://a.example/", "https://b.example/"]);
  });

  it("P2 age·description 이 없는 결과도 통과", () => {
    const parsed = parseBraveSearchResponse({ web: { results: [{ title: "A", url: "https://a.example/" }] } });
    expect(parsed.ok).toBe(true);
  });

  it("P2 web 키가 없는 응답도 통과 (결과 0건)", () => {
    const parsed = parseBraveSearchResponse({ type: "search" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.web).toBeUndefined();
  });

  it.each([[{ web: { results: "oops" } }], [null], ["not an object"], [{ web: { results: [{ title: 1, url: "x" }] } }]])(
    "P3 모양이 틀린 응답은 거부 (%j)",
    (body) => {
      expect(parseBraveSearchResponse(body).ok).toBe(false);
    },
  );
});

describe("claude stream-json 조각", () => {
  it("P5 링크·검색 결과는 추가 필드를 허용한다", () => {
    expect(parseClaudeWebSearchLink({ url: "https://a.example/", title: "A", extra: 1 }).ok).toBe(true);
    expect(parseClaudeSearchHit({ title: "A", url: "https://a.example/", snippet: "s", more: true }).ok).toBe(true);
  });

  it("P5 url 이 없는 링크는 거부", () => {
    expect(parseClaudeWebSearchLink({ title: "A" }).ok).toBe(false);
  });
});
