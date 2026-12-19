import { describe, it, expect, vi } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { OpenAIAttemptExecutor } from "../../../../src/adapters/providers/openai/executor.js";
import { truncateToolResult } from "../../../../src/adapters/providers/_common/tool-result-truncator.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-546 — openai 는 공용 루프가 만든 content 를 role:tool 메시지에 그대로 싣는다(자체 절단 없음).

type Captured = { messages: Array<Record<string, unknown>> };

const mockCreate = vi.fn();
vi.mock("openai", () => ({
  default: vi.fn().mockImplementation(function () {
    return { chat: { completions: { create: mockCreate } } };
  }),
}));

async function* chunksOf(deltas: Array<Record<string, unknown>>, finish: string): AsyncIterable<unknown> {
  for (const delta of deltas) {
    yield { id: "x", object: "chat.completion.chunk", created: 0, model: "gpt-4o", choices: [{ index: 0, delta, finish_reason: null, logprobs: null }] };
  }
  yield {
    id: "x",
    object: "chat.completion.chunk",
    created: 0,
    model: "gpt-4o",
    choices: [{ index: 0, delta: {}, finish_reason: finish, logprobs: null }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  };
}

const toolCall = (index: number, id: string, k: string) => ({
  tool_calls: [{ index, id, type: "function", function: { name: "echo", arguments: JSON.stringify({ k }) } }],
});

describe("OpenAIAttemptExecutor — 도구 결과 (T-546)", () => {
  it("O1 한도 초과·짧은 결과: role:tool content 가 공용 루프 content 와 같다", async () => {
    const big = "z".repeat(250_000);
    const results: Record<string, string> = { big, small: "short" };
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async (_name, input) => results[(input as { k: string }).k],
    };
    const requests: Captured[] = [];
    const streams = [
      chunksOf([toolCall(0, "t1", "big"), toolCall(1, "t2", "small")], "tool_calls"),
      chunksOf([{ content: "done" }], "stop"),
    ];
    mockCreate.mockReset();
    mockCreate.mockImplementation(async (params: Captured) => {
      requests.push(structuredClone(params));
      return streams.shift();
    });

    const input: AttemptInput = {
      runId: "r1",
      sessionId: "s1",
      attempt: 1,
      provider: "openai",
      model: "gpt-4o",
      history: [], turn: "hello",
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      abortSignal: new AbortController().signal,
    };
    await new OpenAIAttemptExecutor({ apiKey: "sk-test", model: "gpt-4o", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute(input);

    const toolMessages = requests[1]!.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toEqual([
      { role: "tool", tool_call_id: "t1", content: truncateToolResult(big, "echo") },
      { role: "tool", tool_call_id: "t2", content: "short" },
    ]);
  });
});
