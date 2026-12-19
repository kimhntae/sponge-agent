/**
 * T-2044 E8~E11 — 빈 답으로 끝난 run 이 남은 기록을 네 프로바이더가 실제로 보내는 요청 모양에서 본다.
 * 입력은 `buildHistoryMessages` 의 출력이다: 이미 빈 줄이 저장된 대화를 다시 연 것과 같다.
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { AttemptInput } from "../../../src/contracts/execution.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { AnthropicAttemptExecutor } from "../../../src/adapters/providers/anthropic/executor.js";
import { ClaudeCodeAttemptExecutor } from "../../../src/adapters/providers/claudecode/executor.js";
import { GeminiAttemptExecutor } from "../../../src/adapters/providers/gemini/executor.js";
import { OpenAIAttemptExecutor } from "../../../src/adapters/providers/openai/executor.js";
import { OpenAIResponsesAttemptExecutor } from "../../../src/adapters/providers/openai-responses/executor.js";
import { buildHistoryMessages } from "../../../src/app/agent/transcript-history.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { makeTextStream } from "../../fixtures/mock-anthropic-stream.js";
import { makeTextStream as openaiText } from "../../fixtures/mock-openai-stream.js";
import { message, streamOf, turn } from "../../fixtures/mock-openai-responses-stream.js";
import { allowAllPolicy } from "../../helpers/allow-all-policy.js";
import { stubMcp } from "../../helpers/claudecode-mcp.js";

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
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";

const NOTICE = MODEL_COPY.messages.emptyAnswer.notice;
const common = {
  apiKey: "k",
  model: "m",
  toolPolicy: allowAllPolicy(),
  toolRegistry: { listTools: async () => [], executeTool: async () => "ok" },
};

function input(provider: string, overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "r9", sessionId: "s1", attempt: 1, provider, model: "m",
    history: buildHistoryMessages(
      [
        { role: "user", text: "q1", runId: "r1" },
        { role: "assistant", text: "", runId: "r1" },
        { role: "user", text: "q2", runId: "r2" },
        { role: "assistant", text: " \n", runId: "r2", cutOff: "refusal" },
      ],
      null,
    ),
    turn: "q3",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    workingDir: "/tmp",
    ...overrides,
  };
}

type Wire = { role: string; content: string | Array<{ text?: string }> };
const textOf = ({ content }: Wire): string => (typeof content === "string" ? content : content.map((block) => block.text ?? "").join(""));
const shapeOf = (messages: Wire[]) => messages.map((message) => [message.role, textOf(message)]);
const expected = (assistant: string) => [
  ["user", "q1"],
  [assistant, NOTICE],
  ["user", MODEL_COPY.messages.refusedRun.notice],
  [assistant, NOTICE],
  ["user", "q3"],
];

describe("빈 답이 남은 대화의 다음 요청 (T-2044)", () => {
  it("E8 Anthropic", async () => {
    anthropicCall.mockReturnValueOnce(makeTextStream(["ok"]));
    await new AnthropicAttemptExecutor(common).execute(input("anthropic"));
    expect(shapeOf((anthropicCall.mock.calls[0]![0] as { messages: Wire[] }).messages)).toEqual(expected("assistant"));
  });

  it("E9 OpenAI", async () => {
    openaiCall.mockResolvedValueOnce(openaiText(["ok"]));
    await new OpenAIAttemptExecutor(common).execute(input("openai"));
    const { messages } = openaiCall.mock.calls[0]![0] as { messages: Wire[] };
    expect(shapeOf(messages.filter((message) => message.role !== "system"))).toEqual(expected("assistant"));
  });

  it("RS-Q8 OpenAI Responses", async () => {
    responsesCall.mockResolvedValueOnce(streamOf(turn([message("ok")])));
    await new OpenAIResponsesAttemptExecutor(common).execute(input("openai"));
    expect(shapeOf((responsesCall.mock.calls[0]![0] as { input: Wire[] }).input)).toEqual(expected("assistant"));
  });

  it("E10 Gemini", async () => {
    geminiCall.mockResolvedValueOnce({
      stream: (async function* () {
        yield { text: () => "ok", functionCalls: () => undefined, candidates: [{ finishReason: "STOP" }] };
      })(),
      response: Promise.resolve({}),
    });
    await new GeminiAttemptExecutor(common).execute(input("gemini"));
    const { contents } = geminiCall.mock.calls[0]![0] as { contents: Array<{ role: string; parts: Array<{ text?: string }> }> };
    expect(shapeOf(contents.map(({ role, parts }) => ({ role, content: parts })))).toEqual(expected("model"));
  });

  it("E11 claudecode", async () => {
    const write = vi.fn();
    vi.mocked(spawn).mockImplementation((() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: { write, end: vi.fn(), on: vi.fn() },
        pid: 1,
        kill: vi.fn(),
      });
      setImmediate(() => {
        for (const line of [
          { type: "system", subtype: "init", tools: [], mcp_servers: [] },
          { type: "result", subtype: "success", result: "ok", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } },
        ]) child.stdout.emit("data", Buffer.from(`${JSON.stringify(line)}\n`, "utf8"));
        child.emit("close", 0);
      });
      return child;
    }) as never);
    await new ClaudeCodeAttemptExecutor({ mcp: stubMcp(), locale: "ko" }).execute(input("claudecode", { model: "cc-haiku", toolsDisabled: true }));
    const sent = write.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(sent).toContain(`Human: q1\n\nAssistant: ${NOTICE}\n\nHuman: ${MODEL_COPY.messages.refusedRun.notice}\n\nAssistant: ${NOTICE}\n\nHuman: q3`);
    expect(sent).not.toMatch(/Assistant:\s*(\n|$)/);
  });
});
