import { describe, it, expect, vi, beforeEach } from "vitest";
import { turnWithProjectContext } from "../../../../src/adapters/providers/_common/project-context-turn.js";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import { OpenAIAttemptExecutor } from "../../../../src/adapters/providers/openai/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-1150 — onPromptSent reports the system message and messages the SDK actually received, once per attempt.

type Captured = { messages: Array<{ role: string; content: unknown }> };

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

const toolTurn = () =>
  chunksOf([{ tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "echo", arguments: "{}" } }] }], "tool_calls");
const textTurn = () => chunksOf([{ content: "done" }], "stop");

const registry: ToolRegistry = {
  listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
  executeTool: async () => "ok",
};

async function run(overrides: Partial<AttemptInput>, streams: AsyncIterable<unknown>[]) {
  const sent: SentPrompt[] = [];
  const requests: Captured[] = [];
  const order: string[] = [];
  const lengthsAtCallback: number[] = [];
  mockCreate.mockImplementation(async (params: Captured) => {
    order.push("model");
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
    onPromptSent: (value) => {
      order.push("sent");
      sent.push(value);
      if (value.kind === "messages") lengthsAtCallback.push(value.messages.length);
    },
    ...overrides,
  };
  await new OpenAIAttemptExecutor({ apiKey: "sk-test", model: "gpt-4o", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute(input);
  return { sent, requests, order, lengthsAtCallback };
}

describe("OpenAIAttemptExecutor — onPromptSent (T-1150)", () => {
  beforeEach(() => mockCreate.mockReset());

  it("T-1366 system 메시지 1개(stable 만)와 나머지 messages 가 SDK 가 받은 요청과 같다 — variable 은 이번 턴 앞에", async () => {
    const { sent, requests } = await run(
      {
        systemContext: { stable: "STABLE", variable: "VARIABLE" },
        history: [
          { role: "user", content: "earlier" },
          { role: "assistant", content: "reply" },
        ],
      },
      [textTurn()],
    );
    expect(sent).toHaveLength(1);
    const [systemMessage, ...rest] = requests[0]!.messages;
    expect(systemMessage!.role).toBe("system");
    expect(sent[0]).toEqual({
      kind: "messages",
      system: [systemMessage!.content],
      messages: rest.map((m) => ({ role: m.role, content: m.content })),
    });
    expect(sent[0]).toMatchObject({ system: ["STABLE"] });
    expect(sent[0]!.kind === "messages" && sent[0]!.messages).toEqual([
      { role: "user", content: "earlier" },
      { role: "assistant", content: "reply" },
      { role: "user", content: turnWithProjectContext("hello", "VARIABLE") },
    ]);
  });

  it("systemContext 가 없으면 sent.system 은 []", async () => {
    const { sent, requests } = await run({}, [textTurn()]);
    expect(requests[0]!.messages.some((m) => m.role === "system")).toBe(false);
    expect(sent[0]).toMatchObject({ kind: "messages", system: [] });
  });

  it("도구 루프가 돌아도 한 번만, 첫 모델 호출 전에 — 받아 둔 messages 는 루프가 늘려도 그대로", async () => {
    const { sent, order, lengthsAtCallback } = await run({}, [toolTurn(), textTurn()]);
    expect(sent).toHaveLength(1);
    expect(order).toEqual(["sent", "model", "model"]);
    expect(sent[0]!.kind === "messages" && sent[0]!.messages.length).toBe(lengthsAtCallback[0]);
  });

  it("T-1181 도구 정의의 자리표시는 맨 이름으로 채워져 요청에 실린다", async () => {
    const toolRegistry: ToolRegistry = {
      listTools: async () => [
        defineTool(
          "edit_file",
          "use {{tool:write_file}}",
          Type.Object({ p: Type.Optional(Type.String({ description: "see {{tool:glob}}" })) }), TEST_TOOL_SECURITY
        ),
      ],
      executeTool: async () => "ok",
    };
    const { requests } = await run({ toolRegistry }, [textTurn()]);
    const tools = JSON.stringify((requests[0] as { tools?: unknown }).tools);
    expect(tools).toContain("use write_file");
    expect(tools).toContain("see glob");
    expect(tools).not.toContain("{{tool:");
    expect(tools).not.toContain("mcp__sponge__");
  });
});
