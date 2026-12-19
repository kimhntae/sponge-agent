import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AttemptExecutor, AttemptInput } from "../../../src/contracts/execution.js";
import { AnthropicAttemptExecutor } from "../../../src/adapters/providers/anthropic/executor.js";
import { OpenAIAttemptExecutor } from "../../../src/adapters/providers/openai/executor.js";
import { OpenAIResponsesAttemptExecutor } from "../../../src/adapters/providers/openai-responses/executor.js";
import { GeminiAttemptExecutor } from "../../../src/adapters/providers/gemini/executor.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";
import { allowAllPolicy } from "../../helpers/allow-all-policy.js";
import { makeTextStream, makeToolUseStream } from "../../fixtures/mock-anthropic-stream.js";
import { makeTextStream as openaiText, makeToolCallStream } from "../../fixtures/mock-openai-stream.js";
import { call, message, streamOf, turn } from "../../fixtures/mock-openai-responses-stream.js";
import { lastTextOf } from "../../../src/core/text/last-turn-excerpt.js";

// T-1995 — API 실행기 넷: 흘린 조각을 이은 글 == 돌려주는 글, 모델에게 다시 보내는 앞 턴의 글은 모델이 쓴 그대로.

const anthropicCall = vi.fn();
const openaiCall = vi.fn();
const responsesCall = vi.fn();
const geminiCall = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function () { return { messages: { stream: anthropicCall } }; }),
}));
vi.mock("openai", () => ({
  default: vi.fn().mockImplementation(function () {
    return { chat: { completions: { create: openaiCall } }, responses: { create: responsesCall } };
  }),
}));
vi.mock("@google/generative-ai", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  GoogleGenerativeAI: vi.fn().mockImplementation(function () {
    return { getGenerativeModel: () => ({ generateContentStream: geminiCall }) };
  }),
}));

const SAID = "계속 내려보겠습니다.";
const ANSWER = ["## 21", "페이지"];
const tool = { id: "t1", name: "echo", input: {} };
const common = {
  apiKey: "k",
  model: "m",
  toolPolicy: allowAllPolicy(),
  toolRegistry: { listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)], executeTool: async () => "ok" },
};

async function* openaiToolTurn() {
  // 글 조각 뒤 종료 조각은 빼고 도구 조각을 잇는다 — 한 턴이 글과 호출을 함께 낸다.
  for await (const chunk of openaiText([SAID])) if (chunk.choices[0]?.finish_reason == null) yield chunk;
  yield* makeToolCallStream([tool]);
}

function geminiTurn(texts: string[], withTool: boolean) {
  return {
    stream: (async function* () {
      for (const text of texts) yield { text: () => text, functionCalls: () => undefined, candidates: [{}] };
      yield { text: () => "", functionCalls: () => (withTool ? [{ name: "echo", args: {} }] : undefined), candidates: [{ finishReason: "STOP" }] };
    })(),
    response: Promise.resolve({}),
  };
}

type Provider = { call: ReturnType<typeof vi.fn>; queue: () => void; make: () => AttemptExecutor; sent: (request: unknown) => unknown[] };
const PROVIDERS: Record<string, Provider> = {
  anthropic: {
    call: anthropicCall,
    queue: () => anthropicCall.mockReturnValueOnce(makeToolUseStream([tool], SAID)).mockReturnValueOnce(makeTextStream(ANSWER)),
    make: () => new AnthropicAttemptExecutor(common).execute,
    sent: (request) => (request as { messages: unknown[] }).messages,
  },
  openai: {
    call: openaiCall,
    queue: () => openaiCall.mockResolvedValueOnce(openaiToolTurn()).mockResolvedValueOnce(openaiText(ANSWER)),
    make: () => new OpenAIAttemptExecutor(common).execute,
    sent: (request) => (request as { messages: unknown[] }).messages,
  },
  "openai-responses": {
    call: responsesCall,
    queue: () =>
      responsesCall
        .mockResolvedValueOnce(streamOf(turn([message(SAID), call("call_1")])))
        .mockResolvedValueOnce(streamOf(turn([message(ANSWER.join(""))]))),
    make: () => new OpenAIResponsesAttemptExecutor(common).execute,
    // The executor keeps adding to its input; the call got its own copy.
    sent: (request) => (request as { input: unknown[] }).input,
  },
  gemini: {
    call: geminiCall,
    queue: () => geminiCall.mockResolvedValueOnce(geminiTurn([SAID], true)).mockResolvedValueOnce(geminiTurn(ANSWER, false)),
    make: () => new GeminiAttemptExecutor(common).execute,
    sent: (request) => (request as { contents: unknown[] }).contents,
  },
};

describe.each(Object.entries(PROVIDERS))("%s — 턴 사이의 글 (T-1995)", (name, provider) => {
  beforeEach(() => {
    provider.call.mockReset();
  });

  it("화면 조각과 돌려주는 글이 같고, 다시 보내는 앞 턴에는 구분이 없다", async () => {
    provider.queue();
    const chunks: string[] = [];
    const input: AttemptInput = {
      runId: "r1", sessionId: "s1", attempt: 1, provider: name, model: "m", history: [], turn: "hello",
      sessionKey: normalizeStoreSessionKey("project:main:test"), abortSignal: new AbortController().signal, workingDir: "/tmp",
      onChunk: (text) => chunks.push(text),
    };
    const output = await provider.make()(input);
    expect(output.assistantText).toBe(`${SAID}\n\n${ANSWER.join("")}`);
    expect(chunks.join("")).toBe(output.assistantText);
    expect(lastTextOf(output.assistantText ?? "", output.lastTextStart)).toBe(ANSWER.join("")); // T-2002 E2

    expect(provider.call).toHaveBeenCalledTimes(2);
    const resent = JSON.stringify(provider.sent(provider.call.mock.calls[1]![0]));
    expect(resent).toContain(JSON.stringify(SAID));
    expect(resent).not.toContain("\\n\\n");
  });
});
