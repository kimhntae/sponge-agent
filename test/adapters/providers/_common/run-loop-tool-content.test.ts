import { describe, it, expect, vi } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { runToolLoop, type ToolLoopExecutedResult } from "../../../../src/adapters/providers/_common/run-loop.js";
import { turnOf, type TurnSpec } from "../../../helpers/tool-loop-turn.js";
import { truncateToolResult } from "../../../../src/adapters/providers/_common/tool-result-truncator.js";
import type { ExecutorDeps } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { bareToolName, renderToolNames } from "../../../../src/core/tools/tool-name-placeholder.js";

// T-546 — 모델에게 보낼 도구 결과(content)를 공용 루프가 한 번 만든다. transcript 의 result 는 원본 그대로.

async function runWith(results: Record<string, unknown>, firstTurn: TurnSpec, recordedRef?: string) {
  const submitted: ToolLoopExecutedResult[][] = [];
  // What the runtime receives (and records in the transcript): the original result, not the model's content.
  const reported: unknown[] = [];
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("noop", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (_name, input) => results[(input as { k: string }).k],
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
    onToolResult: (_id, value) => {
      reported.push(value);
      return recordedRef;
    },
  };
  const logger = new InMemoryStructuredLogger();
  const result = await runToolLoop({
    input,
    deps: { toolPolicy: allowAllPolicy(), toolRegistry: registry, logger } as unknown as ExecutorDeps,
    model: "m1",
    providerName: "fake",
    logger,
    callModel: async (turn) => turnOf(turn === 0 ? firstTurn : { text: "done", toolCalls: [] }),
    replaceTurn: () => undefined,
    withdrawToolResults: () => undefined,
    submitToolResults: (executed) => {
      submitted.push(executed);
    },
  });
  return { result, submitted, reported, logger };
}

const call = (id: string, k: string) => ({ id, name: "noop", input: { k } });

describe("runToolLoop — 모델에게 보낼 도구 결과 (T-546)", () => {
  it("R1 객체 결과: content 는 JSON 문자열, onToolResult 의 result 는 객체 원본", async () => {
    const obj = { files: ["a", "b"], count: 2 };
    const r = await runWith({ a: obj }, { text: "", toolCalls: [call("c1", "a")] });
    expect(r.submitted[0]![0]!.content).toBe(JSON.stringify(obj));
    expect(r.reported[0]).toEqual(obj);
    expect(r.submitted[0]![0]!.result).toBe(r.reported[0]);
  });

  it("R2 한도를 넘는 결과: content 는 절단본, onToolResult 의 result 는 원본 길이", async () => {
    const big = "x".repeat(250_000);
    const r = await runWith({ a: big }, { text: "", toolCalls: [call("c1", "a")] });
    const content = r.submitted[0]![0]!.content;
    expect(content).toBe(truncateToolResult(big, "noop"));
    expect(content.length).toBeLessThan(big.length);
    expect(content).toContain("chars omitted");
    expect((r.reported[0] as string).length).toBe(big.length);
  });

  it("R3 한 턴에 호출 2개: content 가 각자 자기 결과와 짝지어진다", async () => {
    const r = await runWith({ a: "first", b: { second: true } }, {
      text: "",
      toolCalls: [call("c1", "a"), call("c2", "b")],
    });
    const sent = r.submitted[0]!;
    expect(sent.map((e) => [e.call.id, e.content])).toEqual([
      ["c1", "first"],
      ["c2", JSON.stringify({ second: true })],
    ]);
  });
});

/** T-1217 — 글 만들기·자르기는 `executeToolCall` 한 곳에서 한다. 루프는 그 결과를 싣기만 한다. */
describe("runToolLoop — ToolOutcome 을 싣는다 (T-1217)", () => {
  it("L1 도구가 undefined 를 돌려주면 content 는 문자열 \"undefined\", result 는 undefined", async () => {
    const r = await runWith({}, { text: "", toolCalls: [call("c1", "missing")] });
    expect(r.submitted[0]![0]!.content).toBe("undefined");
    expect(r.reported).toHaveLength(1);
    expect(r.reported[0]).toBeUndefined();
  });

  it("L2 인자 JSON 파싱 실패 → 실행하지 않고 오류 content · isError true · 다른 호출과 짝이 섞이지 않는다", async () => {
    const onToolResult = vi.fn();
    const executeTool = vi.fn(async () => "ran");
    const submitted: ToolLoopExecutedResult[][] = [];
    await runToolLoop({
      input: {
        runId: "r1", sessionId: "s1", attempt: 1, provider: "fake", model: "m1", history: [], turn: "hi",
        sessionKey: normalizeStoreSessionKey("project:main:test"),
        abortSignal: new AbortController().signal, workingDir: "/tmp", onToolResult,
      },
      deps: { toolPolicy: allowAllPolicy(), toolRegistry: { listTools: async () => [defineTool("noop", "", Type.Unknown(), TEST_TOOL_SECURITY)], executeTool } } as unknown as ExecutorDeps,
      model: "m1",
      providerName: "fake",
      callModel: async (turn) =>
        turnOf(
          turn === 0
            ? { text: "", toolCalls: [{ id: "bad", name: "noop", input: {}, argsError: "Unexpected token" }, call("good", "a")] }
            : { text: "done", toolCalls: [] },
        ),
      replaceTurn: () => undefined,
      withdrawToolResults: () => undefined,
      submitToolResults: (executed) => {
        submitted.push(executed);
      },
    });
    const [bad, good] = submitted[0]!;
    expect(bad!.call.id).toBe("bad");
    expect(bad!.content.startsWith("[Tool execution error")).toBe(true);
    expect(good!.call.id).toBe("good");
    expect(good!.content).toBe("ran");
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(onToolResult).toHaveBeenCalledWith("bad", expect.any(String), true);
  });

  it("L3 큰 결과의 절단 경고는 호출 하나에 한 번만 난다", async () => {
    const big = "x".repeat(250_000);
    const r = await runWith({ a: big }, { text: "", toolCalls: [call("c1", "a")] });
    expect(r.logger.snapshot().filter((e) => e.event === "tool_result_truncated")).toHaveLength(1);
  });
});

describe("runToolLoop — 기록한 줄의 참조로 자른 결과를 싣는다 (T-1933)", () => {
  it("F9 참조가 있으면 다음 요청의 tool_result 는 앞 4,800·가운데 표시·뒤 3,200 (T-1956), 기록 쪽은 원문 20,000자", async () => {
    const big = "q".repeat(20_000);
    const r = await runWith({ a: big }, { text: "", toolCalls: [call("c1", "a")] }, "abcd1234#1");
    const gap = renderToolNames(
      fillTemplate(MODEL_COPY.messages.toolHistory.gap, { omitted: 12_000, total: 20_000, ref: "abcd1234#1", offset: 4_800 }),
      bareToolName,
    );
    expect(r.submitted[0]![0]!.content).toBe(big.slice(0, 4_800) + "\n" + gap + "\n" + big.slice(16_800));
    expect((r.reported[0] as string).length).toBe(20_000);
  });
});
