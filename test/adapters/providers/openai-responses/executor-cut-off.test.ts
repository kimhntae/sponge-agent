import { describe, expect, it, vi } from "vitest";
import {
  call, completed, incomplete, itemEvents, message, reasoning, turn, type StreamEvent,
} from "../../../fixtures/mock-openai-responses-stream.js";
import { create, runAttempt } from "./harness.js";

// T-2107 — the streamed text, and how a stream that did not fail ends.

vi.mock("openai", () => ({
  default: class {
    responses = { create: (params: unknown, options: unknown) => create(params, options) };
  },
}));

describe("OpenAIResponsesAttemptExecutor — 스트림과 종료 (T-2107)", () => {
  it("RS-C1 조각마다 onChunk, 전문 이벤트로 글이 두 번 나오지 않는다", async () => {
    const chunks: string[] = [];
    const item = message("가나다");
    const { output } = await runAttempt([[...itemEvents(item, 0, ["가", "나", "다"]), completed([item])]], {
      onChunk: (text) => chunks.push(text),
    });
    expect(chunks).toEqual(["가", "나", "다"]);
    expect(output).toMatchObject({ assistantText: "가나다" });
    expect(output?.cutOff).toBeUndefined();
  });

  it("RS-C2 출력 한도: 받은 글은 남고 cutOff output-limit, 경고 1건", async () => {
    const { output, warnings } = await runAttempt([
      [...itemEvents(message("Hello wor"), 0), incomplete({ reason: "max_output_tokens" })],
    ]);
    expect(output).toMatchObject({ assistantText: "Hello wor", cutOff: "output-limit" });
    expect(warnings("openai.executor.output-limit")).toHaveLength(1);
  });

  it.each([["max_output_tokens", "output-limit"], ["content_filter", "refusal"]] as const)(
    "RS-C3 호출이 왔어도 incomplete %s 면 실행하지 않는다 → %s",
    async (reason, cutOff) => {
      const { output, ran, requests } = await runAttempt([[...itemEvents(call("call_1"), 0), incomplete({ reason })]]);
      expect(ran).toEqual([]);
      expect(requests).toHaveLength(1);
      expect(output?.cutOff).toBe(cutOff);
    },
  );

  it("RS-C4 끝 이벤트 없이 끊기면 incomplete-stream, 버린 호출 1", async () => {
    const { output, ran, warnings } = await runAttempt([itemEvents(call("call_1", { k: "a" }), 0).slice(0, 2)]);
    expect(ran).toEqual([]);
    expect(output?.cutOff).toBe("incomplete-stream");
    const [warning] = warnings("openai.executor.incomplete-stream");
    expect(JSON.stringify(warning)).toContain('"droppedToolCalls":1');
  });

  it("RS-C5 거절 글만 온 답은 empty (openai-chat 과 같다)", async () => {
    const at = { item_id: "msg_1", output_index: 0, content_index: 0, sequence_number: 0 };
    const { output } = await runAttempt([[
      { type: "response.refusal.delta", delta: "I can't", ...at },
      { type: "response.refusal.done", refusal: "I can't", ...at },
      completed(),
    ]]);
    expect(output).toMatchObject({ assistantText: "", cutOff: "empty" });
  });

  it("RS-C6 추론 요약과 모르는 이벤트는 무시한다", async () => {
    const summary: StreamEvent = {
      type: "response.reasoning_summary_text.delta", delta: "속생각", item_id: "rs_1", output_index: 0, summary_index: 0, sequence_number: 0,
    };
    // An event this SDK has no type for.
    const unknown = { type: "response.unknown.new", sequence_number: 0 } as unknown as StreamEvent;
    const { output, error } = await runAttempt([[summary, unknown, ...turn([reasoning(1), message("답")])]]);
    expect(error).toBeUndefined();
    expect(output?.assistantText).toBe("답");
    expect(output?.cutOff).toBeUndefined();
  });
});
