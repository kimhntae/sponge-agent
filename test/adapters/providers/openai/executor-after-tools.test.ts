import { describe, it, expect, vi } from "vitest";
import { OpenAIAttemptExecutor } from "../../../../src/adapters/providers/openai/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-2045 — openai-chat: 언어 줄은 어느 요청에도 싣지 않는다. 공식 OpenAI 의 행(LA-O1~O5)은 openai-responses 의 RS-L1~L4 로 옮겼다(T-2107).

type Captured = { messages: Array<Record<string, unknown>> };

const mockCreate = vi.fn();
vi.mock("openai", () => ({
  default: vi.fn().mockImplementation(function () {
    return { chat: { completions: { create: mockCreate } } };
  }),
}));

async function* chunksOf(delta: Record<string, unknown>, finish: string): AsyncIterable<unknown> {
  yield { choices: [{ index: 0, delta, finish_reason: null }] };
  yield { choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 3, completion_tokens: 2 } };
}

const callsDelta = (step: number, ks: string[]) => ({
  tool_calls: ks.map((k, index) => ({
    index,
    id: `t${step}_${index}`,
    type: "function",
    function: { name: "echo", arguments: JSON.stringify({ k }) },
  })),
});

async function run(steps: string[][], line: string | undefined, server: { baseUrl?: string; providerId?: string } = {}) {
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (_name, input) => {
      const k = (input as { k: string }).k;
      if (k === "boom") throw new Error("boom");
      return k === "shot" ? new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QQ==" }]) : "ok";
    },
  };
  const requests: Captured[] = [];
  const streams = [...steps.map((ks, s) => chunksOf(callsDelta(s, ks), "tool_calls")), chunksOf({ content: "done" }, "stop")];
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (params: Captured) => {
    requests.push(structuredClone(params));
    return streams.shift();
  });
  await new OpenAIAttemptExecutor({ apiKey: "sk-test", model: "gpt-4o", toolPolicy: allowAllPolicy(), toolRegistry: registry, ...server }).execute({
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "openai",
    model: "gpt-4o",
    history: [],
    turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    systemContext: { stable: "S", ...(line !== undefined ? { afterToolResults: line } : {}) },
  });
  return requests;
}

const roles = (request: Captured) => request.messages.map((m) => m.role);

describe("OpenAIAttemptExecutor — 도구 결과 뒤의 줄을 싣지 않는다 (T-2045)", () => {
  const server = { baseUrl: "http://127.0.0.1:11434/v1", providerId: "ollama" };
  // What the request looked like before the line existed: the same run without it.
  const messagesOf = async (steps: string[][], line: string | undefined) =>
    (await run(steps, line, server)).map((request) => JSON.stringify(request.messages));

  it("LA-O6 글 결과: tool 메시지로 끝나고 요청이 줄 없을 때와 글자까지 같다", async () => {
    const requests = await run([["a"]], "X", server);
    expect(roles(requests[1]!).at(-1)).toBe("tool");
    expect(await messagesOf([["a"]], "X")).toEqual(await messagesOf([["a"]], undefined));
  });

  it("LA-O7 그림 있는 턴: 그림 user 메시지에도 덧붙지 않는다", async () => {
    const parts = (await run([["shot", "a"]], "X", server))[1]!.messages.at(-1)!.content as Array<Record<string, unknown>>;
    expect(parts.map((p) => p.type)).toEqual(["text", "image_url"]);
    expect(await messagesOf([["shot", "a"]], "X")).toEqual(await messagesOf([["shot", "a"]], undefined));
  });

  it("LA-O8 여러 단계에서도 어느 요청에도 없다", async () => {
    expect(await messagesOf([["a"], ["shot"], ["a"]], "X")).toEqual(await messagesOf([["a"], ["shot"], ["a"]], undefined));
  });

  it("RS-K1 이 계열에는 공식 주소 갈래가 없다 — baseUrl 없이 만들어도 줄이 없고 max_tokens 만 보낸다", async () => {
    const request = (await run([["a"]], "X"))[1]!;
    expect(roles(request).at(-1)).toBe("tool");
    expect(request).toMatchObject({ max_tokens: 4096 });
    expect("max_completion_tokens" in request).toBe(false);
  });
});
