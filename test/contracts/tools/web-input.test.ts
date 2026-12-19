/**
 * web 도구 입력 계약 — web_search 의 백엔드별 광고 스키마와 본문의 전체 스키마 (T-1258 §5 W1~W4).
 */
import { describe, expect, it } from "vitest";
import {
  WEB_SEARCH_EXTRA_FIELDS,
  WebSearchInputSchema,
  parseWebSearchInput,
  webSearchInputSchemaFor,
} from "../../../src/contracts/tools/web-input.js";
import { parserFor } from "../../../src/contracts/parse.js";

const BASE = ["query", "count", "allowed_domains", "blocked_domains"];

describe("web_search 입력 스키마", () => {
  it("W1 webSearchInputSchemaFor — 기본 4 + 고른 extra, 준 순서대로", () => {
    expect(Object.keys(webSearchInputSchemaFor([]).properties)).toEqual(BASE);
    expect(Object.keys(webSearchInputSchemaFor(["freshness"]).properties)).toEqual([...BASE, "freshness"]);
    expect(Object.keys(webSearchInputSchemaFor(["ui_lang", "country"]).properties)).toEqual([...BASE, "ui_lang", "country"]);
  });

  it("W2 전체 스키마 = 기본 4 + extra 전부", () => {
    expect(Object.keys(WebSearchInputSchema.properties).sort()).toEqual([...BASE, ...Object.keys(WEB_SEARCH_EXTRA_FIELDS)].sort());
    for (const extra of Object.keys(WEB_SEARCH_EXTRA_FIELDS)) {
      const parsed = parseWebSearchInput({ query: "x", [extra]: 123 });
      expect(parsed.ok, extra).toBe(false);
      expect(parseWebSearchInput({ query: "x", [extra]: "v" }).ok, extra).toBe(true);
    }
  });

  it("W3 광고 스키마는 광고하지 않은 extra 를 거부하지 않는다 (D5)", () => {
    const advertised = parserFor(webSearchInputSchemaFor([]));
    expect(advertised({ query: "x", freshness: "pd" }).ok).toBe(true);
    expect("additionalProperties" in webSearchInputSchemaFor([])).toBe(false);
  });

  it("W4 광고 밖 extra 의 타입은 전체 스키마가 본다", () => {
    const advertised = parserFor(webSearchInputSchemaFor([]));
    expect(advertised({ query: "x", freshness: 123 }).ok).toBe(true);
    const full = parseWebSearchInput({ query: "x", freshness: 123 });
    expect(full.ok).toBe(false);
    if (full.ok) return;
    expect(full.issues.map((i) => i.path)).toContain("/freshness");
  });
});
