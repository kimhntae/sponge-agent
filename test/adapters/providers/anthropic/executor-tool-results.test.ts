import { describe, it, expect, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { AnthropicAttemptExecutor } from "../../../../src/adapters/providers/anthropic/executor.js";
import { truncateToolResult } from "../../../../src/adapters/providers/_common/tool-result-truncator.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { makeTextStream } from "../../../fixtures/mock-anthropic-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { recordToolCallbacks } from "../../../helpers/tool-callback-recorder.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-546 — anthropic 은 공용 루프가 만든 content 를 tool_result 에 그대로 싣는다(자체 절단 없음).

type RawEvent = Anthropic.Messages.RawMessageStreamEvent;
type Captured = { messages: Array<{ role: string; content: unknown }> };

const mockStream = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function () {
    return { messages: { stream: mockStream } };
  }),
}));

async function* toolStream(tools: Array<{ id: string; k: string }>): AsyncIterable<RawEvent> {
  for (const [index, t] of tools.entries()) {
    yield { type: "content_block_start", index, content_block: { type: "tool_use", id: t.id, name: "echo", input: {} } } as RawEvent;
    yield { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify({ k: t.k }) } } as RawEvent;
    yield { type: "content_block_stop", index } as RawEvent;
  }
  yield { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } } as RawEvent;
}

describe("AnthropicAttemptExecutor — 도구 결과 (T-546)", () => {
  it("A1 한도 초과·짧은 결과: tool_result.content 가 공용 루프 content 와 같다", async () => {
    const big = "y".repeat(250_000);
    const results: Record<string, string> = { big, small: "short" };
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async (_name, input) => results[(input as { k: string }).k],
    };
    const requests: Captured[] = [];
    const streams = [toolStream([{ id: "t1", k: "big" }, { id: "t2", k: "small" }]), makeTextStream(["done"])];
    mockStream.mockReset();
    mockStream.mockImplementation((params: Captured) => {
      requests.push(structuredClone(params));
      return streams.shift();
    });

    const tools = recordToolCallbacks();
    const input: AttemptInput = {
      runId: "r1",
      sessionId: "s1",
      attempt: 1,
      provider: "anthropic",
      model: "claude-sonnet-5",
      history: [], turn: "hello",
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      abortSignal: new AbortController().signal,
      ...tools.callbacks,
    };
    await new AnthropicAttemptExecutor({
      apiKey: "sk-test",
      model: "claude-sonnet-5",
      toolPolicy: allowAllPolicy(),
      toolRegistry: registry,
    }).execute(input);

    const last = requests[1]!.messages.at(-1)!;
    expect(last.role).toBe("user");
    // The history cache marker on the last block is not part of this contract.
    const blocks = (last.content as Array<Record<string, unknown>>).map(({ cache_control: _cc, ...rest }) => rest);
    expect(blocks).toEqual([
      { type: "tool_result", tool_use_id: "t1", content: truncateToolResult(big, "echo") },
      { type: "tool_result", tool_use_id: "t2", content: "short" },
    ]);
    // The transcript keeps the full result.
    expect((tools.calls[0]!.result as string).length).toBe(big.length);
  });
});
