import { describe, it, expect, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { AnthropicAttemptExecutor } from "../../../../src/adapters/providers/anthropic/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { makeTextStream } from "../../../fixtures/mock-anthropic-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-2035 — anthropic: 언어 줄은 같은 user 메시지의 모든 tool_result 뒤 text 블록이다.

type RawEvent = Anthropic.Messages.RawMessageStreamEvent;
type Block = Record<string, unknown>;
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

const LINE = { type: "text", text: "X" };
const stripCache = (content: unknown): Block[] => (content as Block[]).map(({ cache_control: _cc, ...rest }) => rest);

type Endpoint = { baseUrl?: string; providerId?: string };

async function run(steps: string[][], line: string | undefined, endpoint: Endpoint = {}) {
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (_name, input) => {
      const k = (input as { k: string }).k;
      if (k === "boom") throw new Error("boom");
      return k === "shot" ? new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QQ==" }]) : "ok";
    },
  };
  const requests: Captured[] = [];
  const streams = [
    ...steps.map((ks, s) => toolStream(ks.map((k, i) => ({ id: `t${s}_${i}`, k })))),
    makeTextStream(["done"]),
  ];
  mockStream.mockReset();
  mockStream.mockImplementation((params: Captured) => {
    requests.push(structuredClone(params));
    return streams.shift();
  });
  const chunks: string[] = [];
  const output = await new AnthropicAttemptExecutor({
    apiKey: "sk-test",
    model: "claude-sonnet-5",
    toolPolicy: allowAllPolicy(),
    toolRegistry: registry,
    ...endpoint,
  }).execute({
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "anthropic",
    model: "claude-sonnet-5",
    history: [],
    turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    onChunk: (text) => chunks.push(typeof text === "string" ? text : JSON.stringify(text)),
    systemContext: { stable: "S", ...(line !== undefined ? { afterToolResults: line } : {}) },
  });
  return { requests, output, chunks };
}

const lastContent = (request: Captured): Block[] => stripCache(request.messages.at(-1)!.content);

describe("AnthropicAttemptExecutor — 도구 결과 뒤의 줄 (T-2035)", () => {
  it("LA-A1 tool_result 뒤에 text 블록", async () => {
    const { requests } = await run([["a"]], "X");
    expect(lastContent(requests[1]!)).toEqual([{ type: "tool_result", tool_use_id: "t0_0", content: "ok" }, LINE]);
  });

  it("LA-A2·LA-A4 병렬·그림·실패가 섞여도 모든 tool_result 뒤에 한 번", async () => {
    const { requests } = await run([["shot", "boom", "a"]], "X");
    const content = lastContent(requests[1]!);
    expect(content.map((b) => b.type)).toEqual(["tool_result", "tool_result", "tool_result", "text"]);
    expect(content.at(-1)).toEqual(LINE);
  });

  it("LA-A3·LA-A5 단계마다 남아 쌓이고, 캐시 표시는 마지막 메시지의 마지막 블록에만", async () => {
    const { requests } = await run([["a"], ["a"]], "X");
    const users = requests[2]!.messages.filter((m) => m.role === "user" && Array.isArray(m.content)).slice(-2);
    expect(users.map((m) => stripCache(m.content).at(-1))).toEqual([LINE, LINE]);
    expect((users[0]!.content as Block[]).some((b) => b.cache_control !== undefined)).toBe(false);
    const last = users[1]!.content as Block[];
    expect(last.map((b) => b.cache_control !== undefined)).toEqual([false, true]);
    // The request only grows: the first step's messages are sent again unchanged.
    const before = requests[1]!.messages.map((m) => (Array.isArray(m.content) ? stripCache(m.content) : m.content));
    const after = requests[2]!.messages.slice(0, before.length).map((m) => (Array.isArray(m.content) ? stripCache(m.content) : m.content));
    expect(after).toEqual(before);
  });

  it("LA-A6 줄이 없으면 tool_result 뿐", async () => {
    const { requests } = await run([["a"]], undefined);
    expect(lastContent(requests[1]!)).toEqual([{ type: "tool_result", tool_use_id: "t0_0", content: "ok" }]);
  });

  it("LA-A7 줄은 답과 스트림에 새지 않는다", async () => {
    const { output, chunks } = await run([["a"]], "X");
    expect(output.assistantText).toBe("done");
    expect(chunks.join("")).not.toContain("X");
  });
});

// T-2051 — 호환 서버는 메시지를 나눠 옮기며 tool_result 뒤의 글을 거절할 수 있다. 요청은 T-2035 전과 같다.
describe("AnthropicAttemptExecutor — baseUrl 을 둔 서버에는 싣지 않는다 (T-2051)", () => {
  const COMPATIBLE: Endpoint = { baseUrl: "https://api.minimax.io/anthropic", providerId: "minimax" };
  const LINE_TEXT = "REPLY-IN-KOREAN";

  it("LA-A8 글 결과: tool_result 뿐이고, 요청 전체가 줄 없는 실행과 같다", async () => {
    const { requests } = await run([["a"]], LINE_TEXT, COMPATIBLE);
    expect(lastContent(requests[1]!)).toEqual([{ type: "tool_result", tool_use_id: "t0_0", content: "ok" }]);
    expect(requests).toEqual((await run([["a"]], undefined, COMPATIBLE)).requests);
  });

  it("LA-A9 병렬·그림·실패가 섞여도 줄이 없다", async () => {
    const { requests } = await run([["shot", "boom", "a"]], LINE_TEXT, COMPATIBLE);
    expect(lastContent(requests[1]!).map((b) => b.type)).toEqual(["tool_result", "tool_result", "tool_result"]);
    expect(requests).toEqual((await run([["shot", "boom", "a"]], undefined, COMPATIBLE)).requests);
  });

  it("LA-A10·LA-A12 여러 단계 어디에도 줄이 없고, 캐시 표시 위치는 줄 없는 실행과 같다", async () => {
    const steps = [["a"], ["a"], ["a"]];
    const { requests } = await run(steps, LINE_TEXT, COMPATIBLE);
    expect(requests).toHaveLength(4);
    for (const request of requests) expect(JSON.stringify(request)).not.toContain(LINE_TEXT);
    expect(requests).toEqual((await run(steps, undefined, COMPATIBLE)).requests);
    const last = requests[3]!.messages.at(-1)!.content as Block[];
    expect(last.map((b) => b.cache_control !== undefined)).toEqual([true]);
  });

  it("LA-A11 가르는 것은 업체 이름이 아니라 baseUrl 이다", async () => {
    const proxied = await run([["a"]], "X", { baseUrl: "https://proxy.test", providerId: "anthropic" });
    expect(lastContent(proxied.requests[1]!).map((b) => b.type)).toEqual(["tool_result"]);
    for (const providerId of ["minimax", "kimi-coding"]) {
      const { requests } = await run([["a"]], "X", { providerId });
      expect(lastContent(requests[1]!).at(-1), providerId).toEqual(LINE);
    }
  });
});
