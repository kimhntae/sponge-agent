import { describe, it, expect } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { runToolLoop, type ToolLoopExecutedResult } from "../../../../src/adapters/providers/_common/run-loop.js";
import { turnOf, type TurnSpec } from "../../../helpers/tool-loop-turn.js";
import type { ExecutorDeps } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-538 — 잘린 답(출력 한도·턴 상한)과 읽을 수 없는 도구 인자를 공용 루프가 어떻게 다루는가.

const MAX_TURNS = 40;

type Harness = {
  executed: string[];
  toolCalls: string[];
  toolResults: Array<{ id: string; result: unknown; isError: boolean }>;
  submitted: ToolLoopExecutedResult[][];
  logger: InMemoryStructuredLogger;
};

async function runTurns(turns: (turn: number) => TurnSpec) {
  const h: Harness = { executed: [], toolCalls: [], toolResults: [], submitted: [], logger: new InMemoryStructuredLogger() };
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("noop", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name) => {
      h.executed.push(name);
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
    onToolCall: (id: string) => {
      h.toolCalls.push(id);
    },
    onToolResult: (id: string, result: unknown, isError: boolean) => {
      h.toolResults.push({ id, result, isError });
    },
  };
  let calls = 0;
  const result = await runToolLoop({
    input,
    deps: { toolPolicy: allowAllPolicy(), toolRegistry: registry, logger: h.logger } as unknown as ExecutorDeps,
    model: "m1",
    providerName: "fake",
    logger: h.logger,
    callModel: async (turn) => {
      calls += 1;
      return turnOf(turns(turn));
    },
    replaceTurn: () => undefined,
    withdrawToolResults: () => undefined,
    submitToolResults: (executed) => {
      h.submitted.push(executed);
    },
  });
  return { result, calls, ...h };
}

function warns(logger: InMemoryStructuredLogger, event: string) {
  return logger.snapshot().filter((e) => e.level === "warn" && e.event === event);
}

const call = (id: string, extra: Partial<{ argsError: string }> = {}) => ({ id, name: "noop", input: {}, ...extra });

describe("runToolLoop — 잘린 답 (T-538)", () => {
  it("L1 회귀: 도구 없는 한 턴은 cutOff 없이 끝나고 경고가 없다", async () => {
    const r = await runTurns(() => ({ text: "done", toolCalls: [] }));
    expect(r.calls).toBe(1);
    expect(r.result.assistantText).toBe("done");
    expect(r.result.cutOff).toBeUndefined();
    expect(r.logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(0);
  });

  it("L2 회귀: 도구 턴 뒤 텍스트 턴 — 도구 1회 실행, 결과가 다음 턴 전에 제출된다", async () => {
    const r = await runTurns((t) => (t === 0 ? { text: "", toolCalls: [call("c1")] } : { text: "fin", toolCalls: [] }));
    expect(r.executed).toEqual(["noop"]);
    expect(r.submitted).toHaveLength(1);
    expect(r.submitted[0]![0]!.result).toBe("ok");
    expect(r.result.cutOff).toBeUndefined();
  });

  it("L3 출력 한도 + 도구 호출 → 도구를 실행하지 않고 끝내며 output-limit 경고 1회", async () => {
    const r = await runTurns(() => ({ text: "partial", toolCalls: [call("c1")], cutOff: "output-limit" }));
    expect(r.calls).toBe(1);
    expect(r.executed).toHaveLength(0);
    expect(r.toolCalls).toHaveLength(0);
    expect(r.result.assistantText).toBe("partial");
    expect(r.result.cutOff).toBe("output-limit");
    expect(warns(r.logger, "fake.executor.output-limit")).toHaveLength(1);
  });

  it("L4 출력 한도, 텍스트만 → 같은 결과·로그", async () => {
    const r = await runTurns(() => ({ text: "partial", toolCalls: [], cutOff: "output-limit" }));
    expect(r.result.cutOff).toBe("output-limit");
    expect(r.result.assistantText).toBe("partial");
    expect(warns(r.logger, "fake.executor.output-limit")).toHaveLength(1);
  });

  it("L5 도구 턴 뒤 출력 한도 → 앞 턴 도구는 실행되고 둘째 턴에서 끝난다", async () => {
    const r = await runTurns((t) =>
      t === 0 ? { text: "", toolCalls: [call("c1")] } : { text: "cut", toolCalls: [], cutOff: "output-limit" },
    );
    expect(r.calls).toBe(2);
    expect(r.executed).toEqual(["noop"]);
    expect(r.result.cutOff).toBe("output-limit");
  });

  it("L6 턴 상한 소진 → 40회 + 마무리 1회 호출, turn-limit 경고 1회, 예외 없음", async () => {
    const r = await runTurns((t) => ({ text: "", toolCalls: [call(`c${t}`)] }));
    expect(r.calls).toBe(MAX_TURNS + 1);
    expect(r.result.cutOff).toBe("turn-limit");
    expect(warns(r.logger, "fake.executor.turn-limit")).toHaveLength(1);
  });

  it("L7 턴 상한 경계: 39턴 도구 뒤 40번째 턴이 텍스트만이면 cutOff 없음", async () => {
    const r = await runTurns((t) => (t < MAX_TURNS - 1 ? { text: "", toolCalls: [call(`c${t}`)] } : { text: "fin", toolCalls: [] }));
    expect(r.calls).toBe(MAX_TURNS);
    expect(r.result.cutOff).toBeUndefined();
    expect(warns(r.logger, "fake.executor.turn-limit")).toHaveLength(0);
  });

  it("T-2025 옛 상한(20)을 넘긴 21번째 턴도 마무리 없이 이어 간다", async () => {
    const r = await runTurns((t) => (t < 20 ? { text: "", toolCalls: [call(`c${t}`)] } : { text: "fin", toolCalls: [] }));
    expect(r.calls).toBe(21);
    expect(r.result.cutOff).toBeUndefined();
    expect(warns(r.logger, "fake.executor.turn-limit")).toHaveLength(0);
  });

  it("L8 인자 파싱 실패 호출은 실행하지 않고 도구 오류로 돌려준다 — 정상 호출은 실행, 루프는 계속", async () => {
    const r = await runTurns((t) =>
      t === 0
        ? { text: "", toolCalls: [call("a", { argsError: "Unexpected end of JSON input" }), call("b")] }
        : { text: "fin", toolCalls: [] },
    );
    expect(r.calls).toBe(2);
    expect(r.executed).toEqual(["noop"]); // only b
    expect(r.toolCalls).toContain("a");
    const aResult = r.toolResults.find((x) => x.id === "a")!;
    expect(aResult.isError).toBe(true);
    const submittedA = r.submitted[0]!.find((x) => x.call.id === "a")!;
    expect(String(submittedA.result).startsWith("[Tool execution error:")).toBe(true);
    expect(warns(r.logger, "fake.executor.tool-args-unparsed")).toHaveLength(1);
    expect(r.result.cutOff).toBeUndefined();
  });

  it("L9 마지막 턴이 출력 한도 + 도구 호출이면 output-limit 이 이긴다", async () => {
    const r = await runTurns((t) =>
      t < MAX_TURNS - 1
        ? { text: "", toolCalls: [call(`c${t}`)] }
        : { text: "cut", toolCalls: [call("last")], cutOff: "output-limit" },
    );
    expect(r.result.cutOff).toBe("output-limit");
    expect(warns(r.logger, "fake.executor.output-limit")).toHaveLength(1);
    expect(warns(r.logger, "fake.executor.turn-limit")).toHaveLength(0);
  });
});

// T-1197 — 안전 거절은 출력 한도와 같은 길로 루프를 끝내고 결과에 실린다.
describe("runToolLoop — 안전 거절 (T-1197)", () => {
  it("L10 첫 턴 refusal → cutOff refusal, 경고 1건, 한 턴으로 끝", async () => {
    const r = await runTurns(() => ({ text: "", toolCalls: [], cutOff: "refusal" }));
    expect(r.calls).toBe(1);
    expect(r.result.cutOff).toBe("refusal");
    expect(warns(r.logger, "fake.executor.refusal")).toHaveLength(1);
    expect(warns(r.logger, "fake.executor.output-limit")).toHaveLength(0);
  });

  it("L11 도구 턴 뒤 refusal → 앞 턴 텍스트·도구 기록 보존, 셋째 턴 없음", async () => {
    const r = await runTurns((t) =>
      t === 0 ? { text: "looking", toolCalls: [call("c1")] } : { text: "", toolCalls: [], cutOff: "refusal" },
    );
    expect(r.calls).toBe(2);
    expect(r.executed).toEqual(["noop"]);
    expect(r.result.assistantText).toBe("looking");
    expect(r.result.cutOff).toBe("refusal");
  });

  it("L12 refusal 턴에 도구 호출이 함께 있어도 실행하지 않는다", async () => {
    const r = await runTurns(() => ({ text: "", toolCalls: [call("c1")], cutOff: "refusal" }));
    expect(r.executed).toHaveLength(0);
    expect(r.submitted).toHaveLength(0);
    expect(r.result.cutOff).toBe("refusal");
  });
});
