import { describe, expect, it, vi } from "vitest";
import { OpenAIResponsesAttemptExecutor } from "../../../../src/adapters/providers/openai-responses/executor.js";
import { truncateToolResult } from "../../../../src/adapters/providers/_common/tool-result-truncator.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { call, completed, itemEvents, message, reasoning, turn } from "../../../fixtures/mock-openai-responses-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";
import { answer, attemptInput, create, echoRegistry, runAttempt } from "./harness.js";

// T-2107 — a tool round trip: the model's own output goes back as it came, its results after it.

vi.mock("openai", () => ({
  default: class {
    responses = { create: (params: unknown, options: unknown) => create(params, options) };
  },
}));

const done = turn([message("done")]);
const result = (callId: string, output: unknown = "ok") => ({ type: "function_call_output", call_id: callId, output });

describe("OpenAIResponsesAttemptExecutor — 도구 왕복 (T-2107)", () => {
  it("RS-R1·R4 받은 항목을 추론까지 그대로 되돌리고 call_id 로 결과를 잇는다", async () => {
    const output = [reasoning(1), message("볼게요", "commentary"), call("call_1", { k: "a" })];
    const { requests, ran } = await runAttempt([turn(output), done]);
    expect(ran).toEqual([{ k: "a" }]);
    expect(requests[1]!.input).toEqual([...requests[0]!.input, ...output, result("call_1")]);
  });

  const parallel = [reasoning(1), call("call_1", { k: "a" }), reasoning(2), call("call_2", { k: "b" })];

  it("RS-R2 병렬 호출: 항목은 받은 순서, 결과는 모두 그 뒤에 호출 순서로", async () => {
    const { requests } = await runAttempt([turn(parallel), done]);
    expect(requests[1]!.input.slice(1)).toEqual([...parallel, result("call_1"), result("call_2")]);
  });

  it("RS-R3 완성 이벤트가 뒤섞여 와도 output_index 순서", async () => {
    const events = [3, 1, 0, 2].flatMap((index) => itemEvents(parallel[index]!, index));
    const { requests } = await runAttempt([[...events, completed(parallel)], done]);
    expect(requests[1]!.input.slice(1)).toEqual([...parallel, result("call_1"), result("call_2")]);
  });

  it("RS-R5 두 단계: 셋째 요청의 앞부분이 둘째 요청과 같다", async () => {
    const { requests } = await runAttempt([
      turn([reasoning(1), call("call_1")]), turn([reasoning(2), call("call_2")]), done,
    ]);
    expect(requests[2]!.input.slice(0, requests[1]!.input.length)).toEqual(requests[1]!.input);
    expect(requests[2]!.input.slice(requests[1]!.input.length)).toEqual([reasoning(2), call("call_2"), result("call_2")]);
  });

  it("RS-R6 다음 실행의 첫 요청에 앞 실행의 추론이 없다", async () => {
    const requests = answer(turn([reasoning(1), call("call_1")]), done, done);
    const executor = new OpenAIResponsesAttemptExecutor({
      apiKey: "k", model: "m", toolPolicy: allowAllPolicy(), toolRegistry: echoRegistry(),
    });
    await executor.execute(attemptInput());
    await executor.execute(attemptInput());
    expect(requests[2]!.input).toEqual([{ role: "user", content: "hello" }]);
  });

  it("RS-R7 빈 인자는 인자 없는 호출로 실행된다", async () => {
    expect((await runAttempt([turn([call("call_1", "")]), done])).ran).toEqual([{}]);
  });

  it.each(["{bad", "[1]"])("RS-R8 읽을 수 없는 인자 %s: 실행하지 않고, 받은 글 그대로 되돌리며 오류로 답한다", async (args) => {
    const { requests, ran, warnings } = await runAttempt([turn([call("call_1", args)]), done]);
    expect(ran).toEqual([]);
    const [returned, answered] = requests[1]!.input.slice(-2);
    expect(returned!["arguments"]).toBe(args);
    expect(answered).toMatchObject({ type: "function_call_output", call_id: "call_1" });
    expect(String(answered!["output"]).startsWith("[Tool execution error:")).toBe(true);
    expect(warnings("openai.executor.tool-args-unparsed")).toHaveLength(1);
  });

  it("RS-R9 도구가 던지거나 registry 가 없으면 오류 글을 보내고 계속한다", async () => {
    const thrown = await runAttempt([turn([call("call_1", { k: "boom" })]), done]);
    expect(String(thrown.requests[1]!.input.at(-1)!["output"])).toContain("boom");
    expect(thrown.output?.assistantText).toBe("done");

    const none = await runAttempt([turn([call("call_1")]), done], {}, { toolRegistry: undefined });
    expect(String(none.requests[1]!.input.at(-1)!["output"])).toContain("[No tool registry");
  });

  it("RS-R10 긴 결과는 공용 루프가 자른 글과 같다", async () => {
    const big = "z".repeat(250_000);
    const { requests } = await runAttempt([turn([call("call_1")]), done], {
      toolRegistry: {
        listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
        executeTool: async () => big,
      },
    });
    expect(requests[1]!.input.at(-1)).toEqual(result("call_1", truncateToolResult(big, "echo")));
  });
});
