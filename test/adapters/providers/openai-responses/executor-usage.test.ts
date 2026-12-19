import { describe, expect, it, vi } from "vitest";
import { call, completed, incomplete, message, responseOf, turn, type StreamEvent } from "../../../fixtures/mock-openai-responses-stream.js";
import { create, runAttempt } from "./harness.js";

// T-2107 — token counts: the cached part leaves the input, reasoning stays inside the output.

vi.mock("openai", () => ({
  default: class {
    responses = { create: (params: unknown, options: unknown) => create(params, options) };
  },
}));

describe("OpenAIResponsesAttemptExecutor — usage (T-2107)", () => {
  it("RS-U1 캐시는 입력에서 나누고 추론은 출력에 더하지 않는다", async () => {
    const { output } = await runAttempt([turn([message("hi")], { input: 100, cached: 30, output: 50, reasoning: 40 })]);
    expect(output?.usage).toMatchObject({ inputTokens: 70, cacheReadTokens: 30, outputTokens: 50, contextOccupiedTokens: 100 });
  });

  it("RS-U2 세부 칸이나 usage 가 없어도 된다", async () => {
    const bare = { input_tokens: 5, output_tokens: 2, total_tokens: 7 };
    // The details are required by the SDK type; this is a server that leaves them out.
    const event = { type: "response.completed", sequence_number: 0, response: { ...responseOf(), usage: bare } } as unknown as StreamEvent;
    expect((await runAttempt([[event]])).output?.usage).toMatchObject({ inputTokens: 5, cacheReadTokens: 0, outputTokens: 2 });
    expect((await runAttempt([turn([message("hi")])])).output?.usage).toBeUndefined();
  });

  it("RS-U3 캐시가 입력보다 크게 와도 음수가 되지 않는다", async () => {
    const { output } = await runAttempt([[completed([], { input: 10, cached: 25, output: 1 })]]);
    expect(output?.usage).toMatchObject({ inputTokens: 0, cacheReadTokens: 10 });
  });

  it("RS-U4 턴마다 한 번, 잘린 턴의 것도 기록한다", async () => {
    const record = vi.fn();
    const { output } = await runAttempt(
      [turn([call("call_1")], { input: 10, output: 2 }), [incomplete({ reason: "max_output_tokens" }, { input: 20, output: 3 })]],
      {},
      { usageAggregator: { record } as never },
    );
    expect(record.mock.calls.map(([r]) => [r.inputTokens, r.outputTokens])).toEqual([[10, 2], [20, 3]]);
    expect(output?.usage).toMatchObject({ inputTokens: 30, outputTokens: 5, contextOccupiedTokens: 20 });
  });
});
