import { describe, it, expect, vi } from "vitest";
import { createClaudeStreamGate } from "../../../src/core/mcp/claude-stream-gate.js";
import type { ClaudeInit } from "../../../src/contracts/providers/claude-stream.js";

// T-1800 — 관문의 상태표. `waiting` → `open` 또는 `closed`, `closed` 는 되돌아가지 않는다.

type Line = Record<string, unknown>;

const validInit: Line = { type: "system", subtype: "init", tools: ["mcp__sponge__bash"], mcp_servers: [] };
const malformedInit: Line = { type: "system", subtype: "init", tools: [{}] };
const assistant = (content?: unknown): Line => ({ type: "assistant", message: content === undefined ? {} : { content } });
const user = (content: unknown): Line => ({ type: "user", message: { content } });
const success: Line = { type: "result", subtype: "success", is_error: false, result: "ok" };
const failure: Line = { type: "result", subtype: "error_during_execution", is_error: true };
const other: Line = { type: "rate_limit_event" };

const accept = () => vi.fn((_init: ClaudeInit): string | undefined => undefined);
const refuse = () => vi.fn((_init: ClaudeInit): string | undefined => "refused");
const PASS = { kind: "pass" };
const DROP = { kind: "drop" };
const stop = (cause: string, extra: object = {}) => ({ kind: "stop", stop: { cause, ...extra } });

describe("createClaudeStreamGate (T-1800)", () => {
  it("IG-G1 올바른 init 뒤의 줄은 모두 통과하고, checkInit 은 검증된 init 으로 한 번 불린다", () => {
    const check = accept();
    const gate = createClaudeStreamGate(check);
    expect(gate.isWaiting()).toBe(true);
    for (const line of [validInit, assistant([{ type: "text", text: "a" }]), user([]), success]) {
      expect(gate.read(line)).toEqual(PASS);
    }
    expect(gate.isWaiting()).toBe(false);
    expect(check.mock.calls).toEqual([[validInit]]);
  });

  it.each<[string, Line]>([
    ["assistant 글", assistant([{ type: "text", text: "a" }])],
    ["assistant 도구 호출", assistant([{ type: "tool_use", id: "t", name: "Bash", input: {} }])],
    ["assistant 생각만", assistant([{ type: "thinking", thinking: "a" }])],
    ["assistant content 없음", assistant()],
    ["assistant 모르는 블록", assistant([{ type: "future_block" }])],
    ["user 도구 결과", user([{ type: "tool_result", tool_use_id: "t", content: "a" }])],
    ["user 글만", user([{ type: "text", text: "a" }])],
    ["성공 result", success],
  ])("IG-G2 init 전의 모델 출력은 멈춘다 — %s", (_label, line) => {
    const check = accept();
    const gate = createClaudeStreamGate(check);
    expect(gate.read(line)).toEqual(stop("output-before-init"));
    expect(gate.isWaiting()).toBe(false);
    expect(check).not.toHaveBeenCalled();
  });

  it.each<[string, Line]>([
    ["is_error + success", { type: "result", subtype: "success", is_error: true }],
    ["error_during_execution", failure],
    ["is_error + subtype 없음", { type: "result", is_error: true }],
  ])("IG-G3 init 전의 오류 result 는 통과하고 관문은 계속 기다린다 — %s", (_label, line) => {
    const opened = createClaudeStreamGate(accept());
    expect(opened.read(line)).toEqual(PASS);
    expect(opened.isWaiting()).toBe(true);
    expect(opened.read(validInit)).toEqual(PASS);
    expect(opened.read(assistant([]))).toEqual(PASS);

    const stopped = createClaudeStreamGate(accept());
    expect(stopped.read(line)).toEqual(PASS);
    expect(stopped.read(assistant([]))).toEqual(stop("output-before-init"));
  });

  it("IG-G4 그 밖의 줄은 init 전에도 통과하고 관문을 열거나 닫지 않는다", () => {
    const gate = createClaudeStreamGate(accept());
    for (const line of [{ type: "system", subtype: "status" }, other, { type: "mystery" }]) {
      expect(gate.read(line)).toEqual(PASS);
      expect(gate.isWaiting()).toBe(true);
    }
    expect(gate.read(validInit)).toEqual(PASS);
    expect(gate.read(success)).toEqual(PASS);
  });

  it.each([
    { cause: "output-before-init", line: success, make: accept, calls: 0 },
    { cause: "init-malformed", line: malformedInit, make: accept, calls: 0 },
    { cause: "init-rejected", line: validInit, make: refuse, calls: 1 },
  ])("IG-G5 닫힌 관문은 모든 줄을 버린다 — $cause", ({ cause, line, make, calls }) => {
    const check = make();
    const gate = createClaudeStreamGate(check);
    expect(gate.read(line)).toMatchObject({ kind: "stop", stop: { cause } });
    for (const later of [validInit, malformedInit, assistant([]), user([]), success, failure, other]) {
      expect(gate.read(later)).toEqual(DROP);
    }
    expect(gate.isWaiting()).toBe(false);
    expect(check).toHaveBeenCalledTimes(calls);
  });

  it("IG-G6 기다리는 중의 틀린 init 은 checkInit 없이 멈추고, 거부된 init 은 그 내용을 그대로 전한다", () => {
    const check = accept();
    expect(createClaudeStreamGate(check).read(malformedInit)).toEqual(stop("init-malformed"));
    expect(check).not.toHaveBeenCalled();
    expect(createClaudeStreamGate(refuse()).read(validInit)).toEqual(stop("init-rejected", { failure: "refused" }));
  });

  it("IG-G6 열린 뒤의 init 도 같은 검사를 받는다", () => {
    const check = accept();
    const malformed = createClaudeStreamGate(check);
    malformed.read(validInit);
    expect(malformed.read(malformedInit)).toEqual(stop("init-malformed"));
    expect(check).toHaveBeenCalledTimes(1);

    const second = vi.fn<(init: ClaudeInit) => string | undefined>().mockReturnValueOnce(undefined).mockReturnValueOnce("later");
    const rejected = createClaudeStreamGate(second);
    expect(rejected.read(validInit)).toEqual(PASS);
    expect(rejected.read(validInit)).toEqual(stop("init-rejected", { failure: "later" }));
  });

  it("IG-G7 관문은 프로세스마다 따로다", () => {
    const closed = createClaudeStreamGate(accept());
    const fresh = createClaudeStreamGate(accept());
    closed.read(success);
    expect(fresh.isWaiting()).toBe(true);
    expect(fresh.read(validInit)).toEqual(PASS);
    expect(fresh.read(success)).toEqual(PASS);
    expect(closed.read(validInit)).toEqual(DROP);
  });
});
