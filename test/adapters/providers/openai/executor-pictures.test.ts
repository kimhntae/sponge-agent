import { describe, it, expect, vi } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { OpenAIAttemptExecutor } from "../../../../src/adapters/providers/openai/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-1481 — openai 의 tool 메시지는 글뿐이고 한 턴의 tool 메시지는 이어져야 한다. 그림은 그 뒤 user 메시지 하나에 싣는다.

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

const inputOf = (): AttemptInput => ({
  runId: "r1",
  sessionId: "s1",
  attempt: 1,
  provider: "openai",
  model: "gpt-4o",
  history: [],
  turn: "hello",
  sessionKey: normalizeStoreSessionKey("project:main:test"),
  abortSignal: new AbortController().signal,
});

async function runWith(results: Record<string, unknown>, calls: string[]) {
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (_name, input) => results[(input as { k: string }).k],
  };
  const requests: Captured[] = [];
  const streams = [chunksOf(calls.map((k, i) => toolCall(i, `t${i + 1}`, k)), "tool_calls"), chunksOf([{ content: "done" }], "stop")];
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (params: Captured) => {
    requests.push(structuredClone(params));
    return streams.shift();
  });
  await new OpenAIAttemptExecutor({ apiKey: "sk-test", model: "gpt-4o", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute(inputOf());
  return requests[1]!.messages;
}

describe("OpenAIAttemptExecutor — 그림 (T-1481)", () => {
  it("O-P1 그림은 그 턴의 tool 메시지가 모두 붙은 뒤 user 하나에 [안내, image_url] — 호출 순서대로", async () => {
    const messages = await runWith(
      {
        a: "plain",
        b: new PictureToolResult("Saved b", [{ mimeType: "image/jpeg", data: "QkJC" }]),
        c: new PictureToolResult("Saved c", [{ mimeType: "image/png", data: "Q0ND" }]),
      },
      ["a", "b", "c"],
    );
    const tail = messages.slice(-4);
    expect(tail.map((m) => m.role)).toEqual(["tool", "tool", "tool", "user"]);
    expect(tail.slice(0, 3).map((m) => [m.tool_call_id, m.content])).toEqual([
      ["t1", "plain"],
      ["t2", "Saved b"],
      ["t3", "Saved c"],
    ]);
    const parts = tail[3]!.content as Array<Record<string, unknown>>;
    expect(parts.map((p) => p.type)).toEqual(["text", "image_url", "text", "image_url"]);
    expect(parts[0]!.text).toContain("not checked");
    expect(parts[1]).toEqual({ type: "image_url", image_url: { url: "data:image/jpeg;base64,QkJC" } });
    expect(parts[3]).toEqual({ type: "image_url", image_url: { url: "data:image/png;base64,Q0ND" } });
  });

  it("O-P2 그림이 없으면 tool 뒤에 user 메시지가 붙지 않는다", async () => {
    const messages = await runWith({ a: "plain" }, ["a"]);
    expect(messages.at(-1)!.role).toBe("tool");
  });
});

// T-1870 — 그림 뒤 요청이 400 이면 루프가 그 단계를 걷어 글로 다시 넣는다. 다시 보낸 요청엔 그림 user 메시지가 없다.
describe("OpenAIAttemptExecutor — 그림 거절 뒤 글로 (T-1870)", () => {
  it("O-R1 걷어낸 뒤 다시 보낸 요청: assistant(tool_calls) → tool(글+대신 줄 글) 로 끝나고 user 그림 메시지가 없다", async () => {
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async () => new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QkJC" }], async () => "PAGE-AS-TEXT"),
    };
    const requests: Captured[] = [];
    const answers: Array<() => unknown> = [
      () => chunksOf([toolCall(0, "t1", "a")], "tool_calls"),
      () => {
        throw Object.assign(new Error("image_url is only supported by certain models"), { status: 400 });
      },
      () => chunksOf([{ content: "done" }], "stop"),
    ];
    mockCreate.mockReset();
    mockCreate.mockImplementation(async (params: Captured) => {
      requests.push(structuredClone(params));
      return answers.shift()!();
    });
    const output = await new OpenAIAttemptExecutor({ apiKey: "sk-test", model: "gpt-4o", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute(
      inputOf(),
    );
    expect(output.assistantText).toBe("done");
    expect(requests).toHaveLength(3);
    expect(requests[1]!.messages.at(-1)!.role).toBe("user");
    const resent = requests[2]!.messages;
    expect(resent).toHaveLength(requests[1]!.messages.length - 1);
    expect(resent.slice(-2).map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(resent.at(-1)!.content).toContain("Saved");
    expect(resent.at(-1)!.content).toContain("PAGE-AS-TEXT");
    expect(JSON.stringify(resent)).not.toContain("image_url");
  });
});

