import { describe, it, expect, vi, beforeEach } from "vitest";
import { turnWithProjectContext } from "../../../../src/adapters/providers/_common/project-context-turn.js";
import type Anthropic from "@anthropic-ai/sdk";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import { AnthropicAttemptExecutor } from "../../../../src/adapters/providers/anthropic/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { makeTextStream } from "../../../fixtures/mock-anthropic-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-1150 — onPromptSent reports the system blocks and messages the SDK actually received, once per attempt.

type RawEvent = Anthropic.Messages.RawMessageStreamEvent;
type Captured = {
  system?: Array<{ text: string }>;
  messages: Array<{ role: string; content: unknown }>;
};

const mockStream = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function () {
    return { messages: { stream: mockStream } };
  }),
}));

async function* toolStream(): AsyncIterable<RawEvent> {
  yield { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "echo", input: {} } } as RawEvent;
  yield { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } } as RawEvent;
  yield { type: "content_block_stop", index: 0 } as RawEvent;
  yield { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } } as RawEvent;
}

const registry: ToolRegistry = {
  listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
  executeTool: async () => "ok",
};

/** Text content of a captured message, ignoring the cache markers the SDK request carries. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return (content as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
}

async function run(
  overrides: Partial<AttemptInput>,
  streams: AsyncIterable<RawEvent>[],
): Promise<{ sent: SentPrompt[]; requests: Captured[]; order: string[]; lengthsAtCallback: number[] }> {
  const sent: SentPrompt[] = [];
  const requests: Captured[] = [];
  const order: string[] = [];
  const lengthsAtCallback: number[] = [];
  mockStream.mockImplementation((params: Captured) => {
    order.push("model");
    requests.push(structuredClone(params));
    return streams.shift();
  });
  const input: AttemptInput = {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "anthropic",
    model: "claude-sonnet-5",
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
  await new AnthropicAttemptExecutor({
    apiKey: "sk-test",
    model: "claude-sonnet-5",
    toolPolicy: allowAllPolicy(),
    toolRegistry: registry,
  }).execute(input);
  return { sent, requests, order, lengthsAtCallback };
}

describe("AnthropicAttemptExecutor — onPromptSent (T-1150)", () => {
  beforeEach(() => mockStream.mockReset());

  it("T-1366 system 은 stable 한 블록, variable 은 이번 턴 앞에 — messages 가 SDK 가 받은 요청과 같다", async () => {
    const { sent, requests } = await run(
      {
        systemContext: { stable: "STABLE", variable: "VARIABLE" },
        history: [
          { role: "user", content: "earlier" },
          { role: "assistant", content: "reply" },
        ],
      },
      [makeTextStream(["done"])],
    );
    expect(sent).toHaveLength(1);
    const first = requests[0]!;
    expect(sent[0]).toEqual({
      kind: "messages",
      system: first.system!.map((b) => b.text),
      messages: first.messages.map((m) => ({ role: m.role, content: textOf(m.content) })),
    });
    expect(sent[0]).toMatchObject({ system: ["STABLE"] });
    expect(sent[0]!.kind === "messages" && sent[0]!.messages).toEqual([
      { role: "user", content: "earlier" },
      { role: "assistant", content: "reply" },
      { role: "user", content: turnWithProjectContext("hello", "VARIABLE") },
    ]);
  });

  it("stable 이 비면 요청에도 system 이 없고 sent.system 은 []", async () => {
    const { sent, requests } = await run({ systemContext: { stable: "", variable: "VARIABLE" } }, [makeTextStream(["done"])]);
    expect(requests[0]!.system).toBeUndefined();
    expect(sent[0]).toMatchObject({ kind: "messages", system: [] });
  });

  it("도구 루프가 돌아도 한 번만, 첫 모델 호출 전에 — 받아 둔 messages 는 루프가 늘려도 그대로", async () => {
    const { sent, order, lengthsAtCallback } = await run({}, [toolStream(), makeTextStream(["done"])]);
    expect(sent).toHaveLength(1);
    expect(order).toEqual(["sent", "model", "model"]);
    expect(sent[0]!.kind === "messages" && sent[0]!.messages.length).toBe(lengthsAtCallback[0]);
  });

  it("onPromptSent 가 없어도 그대로 돈다", async () => {
    await expect(run({ onPromptSent: undefined }, [makeTextStream(["done"])])).resolves.toBeDefined();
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
    const { requests } = await run({ toolRegistry }, [makeTextStream(["done"])]);
    const tools = JSON.stringify((requests[0] as { tools?: unknown }).tools);
    expect(tools).toContain("use write_file");
    expect(tools).toContain("see glob");
    expect(tools).not.toContain("{{tool:");
    expect(tools).not.toContain("mcp__sponge__");
  });
});
