import { describe, it, expect, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { AnthropicAttemptExecutor } from "../../../../src/adapters/providers/anthropic/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { makeTextStream } from "../../../fixtures/mock-anthropic-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { recordToolCallbacks } from "../../../helpers/tool-callback-recorder.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-1481 — anthropic 은 그림이 있는 도구 결과만 tool_result 블록 배열 [글, 안내, image] 로 싣는다.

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

const stripCache = (blocks: unknown): Array<Record<string, unknown>> =>
  (blocks as Array<Record<string, unknown>>).map(({ cache_control: _cc, ...rest }) => rest);

describe("AnthropicAttemptExecutor — 그림 (T-1481)", () => {
  it("A-P1 그림 있는 결과는 [글, 안내, image] · 그림 없는 결과는 문자열 그대로 · 기록에는 글만", async () => {
    const results: Record<string, unknown> = {
      shot: new PictureToolResult("Saved to /p/x.png", [{ mimeType: "image/jpeg", data: "SU1HREFUQQ==" }]),
      plain: "plain",
    };
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async (_name, input) => results[(input as { k: string }).k],
    };
    const requests: Captured[] = [];
    const streams = [toolStream([{ id: "t1", k: "shot" }, { id: "t2", k: "plain" }]), makeTextStream(["done"])];
    mockStream.mockReset();
    mockStream.mockImplementation((params: Captured) => {
      requests.push(structuredClone(params));
      return streams.shift();
    });
    const tools = recordToolCallbacks();
    await new AnthropicAttemptExecutor({ apiKey: "sk-test", model: "claude-sonnet-5", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute({
      runId: "r1",
      sessionId: "s1",
      attempt: 1,
      provider: "anthropic",
      model: "claude-sonnet-5",
      history: [],
      turn: "hello",
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      abortSignal: new AbortController().signal,
      ...tools.callbacks,
    });

    const [first, second] = stripCache(requests[1]!.messages.at(-1)!.content);
    expect(first!.tool_use_id).toBe("t1");
    const content = stripCache(first!.content);
    expect(content).toHaveLength(3);
    expect(content[0]).toEqual({ type: "text", text: "Saved to /p/x.png" });
    expect(content[1]!.type).toBe("text");
    expect(content[1]!.text).toContain("echo");
    expect(content[1]!.text).toContain("not checked");
    expect(content[2]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "SU1HREFUQQ==" } });
    expect(second).toEqual({ type: "tool_result", tool_use_id: "t2", content: "plain" });
    expect(JSON.stringify(tools.calls)).not.toContain("SU1HREFUQQ==");
    expect(tools.calls[0]!.result).toBe("Saved to /p/x.png");
  });

  it("A-P2 캐시 표시는 마지막 메시지의 마지막 블록 하나에만", async () => {
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async () => new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QQ==" }]),
    };
    const requests: Captured[] = [];
    const streams = [toolStream([{ id: "t1", k: "x" }]), makeTextStream(["done"])];
    mockStream.mockReset();
    mockStream.mockImplementation((params: Captured) => {
      requests.push(structuredClone(params));
      return streams.shift();
    });
    await new AnthropicAttemptExecutor({ apiKey: "sk-test", model: "claude-sonnet-5", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute({
      runId: "r1",
      sessionId: "s1",
      attempt: 1,
      provider: "anthropic",
      model: "claude-sonnet-5",
      history: [],
      turn: "hello",
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      abortSignal: new AbortController().signal,
    });
    const serialized = JSON.stringify(requests[1]!.messages.at(-1));
    expect(serialized.match(/cache_control/g)).toHaveLength(1);
    const blocks = requests[1]!.messages.at(-1)!.content as Array<Record<string, unknown>>;
    expect(blocks.at(-1)!.cache_control).toBeDefined();
  });
});

// T-1870 — 그림 뒤 요청이 400 이면 tool_result 메시지를 걷고 글로 다시 넣는다: image 블록이 없고 글 블록에 대신 줄 글.
describe("AnthropicAttemptExecutor — 그림 거절 뒤 글로 (T-1870)", () => {
  it("A-R1 다시 보낸 요청의 tool_result 는 글 하나(대신 줄 글 포함) · image 없음 · 메시지 수는 그대로", async () => {
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async () => new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "SU1HREFUQQ==" }], async () => "PAGE-AS-TEXT"),
    };
    async function* refused(): AsyncIterable<RawEvent> {
      yield* [];
      throw Object.assign(new Error("image input is not supported"), { status: 400 });
    }
    const requests: Captured[] = [];
    const streams = [toolStream([{ id: "t1", k: "x" }]), refused(), makeTextStream(["done"])];
    mockStream.mockReset();
    mockStream.mockImplementation((params: Captured) => {
      requests.push(structuredClone(params));
      return streams.shift();
    });
    const output = await new AnthropicAttemptExecutor({ apiKey: "sk-test", model: "claude-sonnet-5", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute({
      runId: "r1",
      sessionId: "s1",
      attempt: 1,
      provider: "anthropic",
      model: "claude-sonnet-5",
      history: [],
      turn: "hello",
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      abortSignal: new AbortController().signal,
    });
    expect(output.assistantText).toBe("done");
    expect(requests).toHaveLength(3);
    const resent = requests[2]!.messages;
    expect(resent).toHaveLength(requests[1]!.messages.length);
    expect(resent.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    const [result] = stripCache(resent.at(-1)!.content);
    expect(result!.tool_use_id).toBe("t1");
    expect(typeof result!.content).toBe("string");
    expect(result!.content).toContain("Saved");
    expect(result!.content).toContain("PAGE-AS-TEXT");
    expect(JSON.stringify(resent)).not.toContain("SU1HREFUQQ==");
  });
});

