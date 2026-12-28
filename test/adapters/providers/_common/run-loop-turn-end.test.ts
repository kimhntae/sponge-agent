import { describe, it, expect } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import {
  runToolLoop,
  type ToolLoopCall,
  type ToolLoopExecutedResult,
  type ToolLoopTurn,
} from "../../../../src/adapters/providers/_common/run-loop.js";
import type { ExecutorDeps } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-1226 — 루프가 닫힌 턴 끝(TurnEnd)을 읽는다: 빈 마지막 턴은 empty, 매 턴 provider.turn_end, 객체 아닌 인자는 실행 안 함.

const MAX_TURNS = 40;

async function runTurns(turns: (turn: number) => ToolLoopTurn) {
  const executed: Array<{ name: string; input: unknown }> = [];
  const submitted: ToolLoopExecutedResult[][] = [];
  const logger = new InMemoryStructuredLogger();
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("noop", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name, input) => {
      executed.push({ name, input });
      return "ok";
    },
  };
  const input: AttemptInput = {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "fake",
    model: "m1",
    history: [], turn: "hi",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    workingDir: "/tmp",
  };
  let calls = 0;
  const result = await runToolLoop({
    input,
    deps: { toolPolicy: allowAllPolicy(), toolRegistry: registry, logger } as unknown as ExecutorDeps,
    model: "m1",
    providerName: "fake",
    logger,
    callModel: async (turn) => {
      calls += 1;
      return turns(turn);
    },
    replaceTurn: () => undefined,
    withdrawToolResults: () => undefined,
    submitToolResults: (e) => {
      submitted.push(e);
    },
  });
  return { result, calls, executed, submitted, logger };
}

const call = (id: string, input: unknown = {}, argsError?: string): ToolLoopCall => ({
  id,
  name: "noop",
  input,
  ...(argsError !== undefined ? { argsError } : {}),
});
const final = (text: string, wire: string | null = "end"): ToolLoopTurn => ({ text, wire, end: { kind: "final" } });
const tools = (text: string, first: ToolLoopCall, wire: string | null = "tool"): ToolLoopTurn => ({
  text,
  wire,
  end: { kind: "tools", calls: [first] },
});
const warns = (logger: InMemoryStructuredLogger, event: string) =>
  logger.snapshot().filter((e) => e.level === "warn" && e.event === event);

describe("runToolLoop — 턴 끝 (T-1226)", () => {
  it("L1 final + 글 → cutOff 없음", async () => {
    const r = await runTurns(() => final("안녕"));
    expect(r.result.cutOff).toBeUndefined();
    expect(r.result.assistantText).toBe("안녕");
  });

  it("L2 final + 공백뿐 → cutOff empty, empty 경고 1건", async () => {
    const r = await runTurns(() => final("  \n\t"));
    expect(r.result.cutOff).toBe("empty");
    expect(warns(r.logger, "fake.executor.empty")).toHaveLength(1);
  });

  it("L3 도구 턴(글 있음) 뒤 빈 final → empty (T-1203 모양), 도구 1회", async () => {
    const r = await runTurns((t) => (t === 0 ? tools("찾아볼게요", call("c1")) : final("")));
    expect(r.result.cutOff).toBe("empty");
    expect(r.result.assistantText).toBe("찾아볼게요");
    expect(r.executed).toHaveLength(1);
  });

  it("L4 도구 턴 뒤 글 있는 final → cutOff 없음", async () => {
    const r = await runTurns((t) => (t === 0 ? tools("", call("c1")) : final("끝")));
    expect(r.result.cutOff).toBeUndefined();
  });

  it("L5 앞뒤 공백 + 글자 → cutOff 없음", async () => {
    const r = await runTurns(() => final(" x "));
    expect(r.result.cutOff).toBeUndefined();
  });

  it("L6 cut output-limit dropped 2 → 도구 0회, 경고에 droppedToolCalls 2", async () => {
    const r = await runTurns(() => ({ text: "p", wire: "len", end: { kind: "cut", why: "output-limit", dropped: 2 } }));
    expect(r.result.cutOff).toBe("output-limit");
    expect(r.executed).toHaveLength(0);
    const w = warns(r.logger, "fake.executor.output-limit");
    expect(w).toHaveLength(1);
    expect(w[0]!["droppedToolCalls"]).toBe(2);
  });

  it("L7 cut incomplete-stream → cutOff incomplete-stream, 경고 1건", async () => {
    const r = await runTurns(() => ({ text: "", wire: null, end: { kind: "cut", why: "incomplete-stream", dropped: 0 } }));
    expect(r.result.cutOff).toBe("incomplete-stream");
    expect(warns(r.logger, "fake.executor.incomplete-stream")).toHaveLength(1);
    expect(warns(r.logger, "fake.executor.empty")).toHaveLength(0);
  });

  it("L8 cut refusal dropped 1 → 도구 0회", async () => {
    const r = await runTurns(() => ({ text: "", wire: "x", end: { kind: "cut", why: "refusal", dropped: 1 } }));
    expect(r.result.cutOff).toBe("refusal");
    expect(r.executed).toHaveLength(0);
    expect(r.submitted).toHaveLength(0);
  });

  it("L9 provider.turn_end debug 가 턴마다 provider·wire·kind 로", async () => {
    const r = await runTurns((t) => (t === 0 ? tools("", call("c1"), "tool_use") : final("fin", "end_turn")));
    const ends = r.logger.snapshot().filter((e) => e.event === "provider.turn_end");
    expect(ends.map((e) => [e.level, e["provider"], e["wire"], e["kind"]])).toEqual([
      ["debug", "fake", "tool_use", "tools"],
      ["debug", "fake", "end_turn", "final"],
    ]);
  });

  it("L10 wire null 은 null 그대로 기록", async () => {
    const r = await runTurns(() => ({ text: "", wire: null, end: { kind: "cut", why: "incomplete-stream", dropped: 0 } }));
    const ends = r.logger.snapshot().filter((e) => e.event === "provider.turn_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]!["wire"]).toBeNull();
  });

  it("L11 턴 상한 → turn-limit 그대로, empty 로 덮이지 않음", async () => {
    const r = await runTurns((t) => tools("", call(`c${t}`)));
    expect(r.calls).toBe(MAX_TURNS + 1); // 마무리 호출 1회 (T-1978)
    expect(r.result.cutOff).toBe("turn-limit");
    expect(warns(r.logger, "fake.executor.turn-limit")).toHaveLength(1);
    expect(warns(r.logger, "fake.executor.empty")).toHaveLength(0);
  });
});

describe("runToolLoop — 도구 인자는 객체여야 실행된다 (T-1226)", () => {
  it.each([
    ["배열", [1, 2]],
    ["문자열", "s"],
    ["숫자", 42],
    ["null", null],
  ])("A1 %s 인자 → 실행 안 함, 도구 오류, 루프는 계속", async (_label, args) => {
    const r = await runTurns((t) => (t === 0 ? tools("", call("a", args)) : final("fin")));
    expect(r.executed).toHaveLength(0);
    expect(r.calls).toBe(2);
    const sent = r.submitted[0]![0]!;
    expect(String(sent.result).startsWith("[Tool execution error:")).toBe(true);
    expect(warns(r.logger, "fake.executor.tool-args-unparsed")).toHaveLength(1);
  });

  it("A2 객체 인자 → 그대로 1회 실행", async () => {
    const r = await runTurns((t) => (t === 0 ? tools("", call("a", { a: 1 })) : final("fin")));
    expect(r.executed).toEqual([{ name: "noop", input: { a: 1 } }]);
  });

  it("A3 빈 객체 → 1회 실행", async () => {
    const r = await runTurns((t) => (t === 0 ? tools("", call("a", {})) : final("fin")));
    expect(r.executed).toEqual([{ name: "noop", input: {} }]);
  });

  it("A4 회귀: argsError → 실행 안 함, 같은 도구 오류", async () => {
    const r = await runTurns((t) => (t === 0 ? tools("", call("a", {}, "Unexpected token")) : final("fin")));
    expect(r.executed).toHaveLength(0);
    expect(String(r.submitted[0]![0]!.result)).toContain("Unexpected token");
  });
});
