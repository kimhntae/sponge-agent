import { describe, it, expect } from "vitest";
import { hasSizeArgument } from "../../../src/core/tools/size-argument.js";
import { WebFetchInputSchema, WebSearchInputSchema } from "../../../src/contracts/tools/web-input.js";
import {
  BrowserClickInputSchema,
  BrowserOpenInputSchema,
  BrowserReadInputSchema,
  BrowserTypeInputSchema,
} from "../../../src/contracts/tools/browser.js";
import { GlobInputSchema, GrepInputSchema, ReadFileInputSchema } from "../../../src/contracts/tools/fs-input.js";
import { BashInputSchema } from "../../../src/contracts/tools/bash-input.js";

/** T-1957 — 크기 인자(`maxChars`·`limit`)가 최상위 입력에 있는 도구만 "크기를 스스로 정하는 도구"다. */
describe("hasSizeArgument (T-1957)", () => {
  it.each([
    ["S1 maxChars", { properties: { maxChars: {} } }, true],
    ["S2 limit", { properties: { limit: {} } }, true],
    ["S3 둘 다 없음", { properties: { path: {} } }, false],
    ["S4 properties 없음", {}, false],
    ["S5 properties null", { properties: null }, false],
    ["S5 properties 배열", { properties: [] }, false],
    ["S5 properties 문자열", { properties: "x" }, false],
    ["S6 중첩된 limit 은 세지 않는다", { properties: { opts: { properties: { limit: {} } } } }, false],
    ["S7 둘 다 있음", { properties: { maxChars: {}, limit: {} } }, true],
  ] as const)("%s", (_label, schema, expected) => {
    expect(hasSizeArgument(schema as Record<string, unknown>)).toBe(expected);
  });

  it("S8 실제 도구 스키마 — web_fetch·browser_open·browser_read·browser_click·browser_type·read_file·glob·grep 은 크기 인자 있음, bash·web_search 는 없음 (T-1971)", () => {
    const table: Array<[string, unknown, boolean]> = [
      ["web_fetch", WebFetchInputSchema, true],
      ["browser_read", BrowserReadInputSchema, true],
      ["read_file", ReadFileInputSchema, true],
      ["glob", GlobInputSchema, true],
      ["grep", GrepInputSchema, true],
      ["bash", BashInputSchema, false],
      ["web_search", WebSearchInputSchema, false],
      ["browser_open", BrowserOpenInputSchema, true],
      ["browser_click", BrowserClickInputSchema, true],
      ["browser_type", BrowserTypeInputSchema, true],
    ];
    for (const [name, schema, expected] of table) {
      expect(hasSizeArgument(schema as Record<string, unknown>), name).toBe(expected);
    }
  });
});
