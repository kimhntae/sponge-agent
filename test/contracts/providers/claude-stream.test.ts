import { describe, it, expect } from "vitest";
import { claudeCliErrorText, parseClaudeInit, parseClaudeInitMarker } from "../../../src/contracts/providers/claude-stream.js";
import { MALFORMED_INIT_TOOLS } from "../../helpers/claudecode-mcp.js";

// T-1800 — 올바른 `init` 은 `tools` 가 배열이고 모든 항목이 문자열인 것이다.
// 모양이 틀려도 종류는 `init` 이다 — "init 이 아닌 줄"로 읽히면 격리 검사를 건너뛴다.

const init = (fields: Record<string, unknown>) => ({ type: "system", subtype: "init", ...fields });

describe("claude init 줄의 모양 (T-1800)", () => {
  const TOOLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["빈 배열", { tools: [] }],
    ["문자열 1개", { tools: ["WebSearch"] }],
    ["문자열 여러 개 + 모르는 필드", { tools: ["a", "b"], session_id: "s", extra: { x: 1 } }],
  ];
  const SERVERS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["없음", {}],
    ["배열", { mcp_servers: [{ name: "sponge", status: "connected" }] }],
    ["문자열", { mcp_servers: "none" }],
    ["객체", { mcp_servers: {} }],
  ];
  it.each(TOOLS.flatMap(([tools, t]) => SERVERS.map(([servers, s]) => ({ tools, servers, line: init({ ...t, ...s }) }))))(
    "IG-S1 올바른 init — tools $tools · mcp_servers $servers",
    ({ line }) => {
      expect(parseClaudeInitMarker(line).ok).toBe(true);
      expect(parseClaudeInit(line)).toEqual({ ok: true, value: line });
    },
  );

  it.each(MALFORMED_INIT_TOOLS)("IG-S2 종류는 init 이지만 모양이 틀리다 — tools %s", (_label, tools) => {
    // Through JSON, as a real line comes: an undefined field is an absent one.
    const line: unknown = JSON.parse(JSON.stringify(init({ tools })));
    expect(parseClaudeInitMarker(line).ok).toBe(true);
    expect(parseClaudeInit(line).ok).toBe(false);
  });

  it.each([
    ["system 의 다른 subtype", { type: "system", subtype: "status", tools: [] }],
    ["subtype 없는 system", { type: "system", tools: [] }],
    ["type 이 다르고 subtype 이 init", { type: "assistant", subtype: "init", tools: [] }],
  ])("IG-S3 init 이 아니다 — %s", (_label, line) => {
    expect(parseClaudeInitMarker(line).ok).toBe(false);
    expect(parseClaudeInit(line).ok).toBe(false);
  });
});

// T-1991 — CLI 가 스스로 쓴 오류 줄은 CLI 가 준 두 칸(`<synthetic>`·`is_api_error_message`)으로만 알아본다.
describe("CLI 가 쓴 오류 줄 (T-1991)", () => {
  const errorLine = (over: Record<string, unknown> = {}, message: Record<string, unknown> = {}) => ({
    type: "assistant",
    message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: 400 boom" }], ...message },
    is_api_error_message: true,
    ...over,
  });

  it.each(["API Error: 400 boom", "Prompt is too long · the request is ~210000 tokens"])("P1 오류 줄의 글을 돌려준다: %s", (text) => {
    expect(claudeCliErrorText(errorLine({}, { content: [{ type: "text", text }] }))).toBe(text);
  });

  it.each([[undefined], [false], ["true"], [1]])("P2 synthetic 이어도 is_api_error_message 가 %j 면 아니다", (flag) => {
    expect(claudeCliErrorText(JSON.parse(JSON.stringify(errorLine({ is_api_error_message: flag }))))).toBeUndefined();
  });

  it.each([
    ["model 없음", errorLine({}, { model: undefined })],
    ["진짜 모델 이름", errorLine({}, { model: "claude-sonnet-5-5" })],
    ["type user", errorLine({ type: "user" })],
    ["type result", errorLine({ type: "result" })],
  ])("P3 다른 칸이 맞지 않으면 아니다 — %s", (_label, line) => {
    expect(claudeCliErrorText(JSON.parse(JSON.stringify(line)))).toBeUndefined();
  });

  it.each([
    ["message 없음", { type: "assistant", is_api_error_message: true }],
    ["message null", errorLine({ message: null })],
    ["message 문자열", errorLine({ message: "API Error" })],
    ["줄이 null", null],
    ["줄이 배열", []],
  ])("P4 모양이 깨진 줄은 던지지 않고 아니다 — %s", (_label, line) => {
    expect(claudeCliErrorText(line)).toBeUndefined();
  });

  it.each([
    ["빈 배열", [], ""],
    ["content 없음", undefined, ""],
    ["text 아닌 블록이 섞임", [{ type: "tool_use", id: "t" }, null, { type: "text", text: "boom" }], "boom"],
  ])("P5 두 칸이 맞으면 content 와 상관없이 오류 줄이다 — %s", (_label, content, text) => {
    expect(claudeCliErrorText(errorLine({}, { content }))).toBe(text);
  });
});
