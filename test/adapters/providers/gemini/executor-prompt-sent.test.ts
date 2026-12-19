import { describe, it, expect, vi, beforeEach } from "vitest";
import { turnWithProjectContext } from "../../../../src/adapters/providers/_common/project-context-turn.js";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-1150 — onPromptSent reports the systemInstruction and contents the SDK actually received, once per attempt.

type GeminiRequest = { contents: Array<{ role: string; parts: Array<{ text?: string }> }> };

const mockGenerateContentStream = vi.fn();
const mockGetGenerativeModel = vi.fn();
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: vi.fn().mockImplementation(function () {
    return { getGenerativeModel: mockGetGenerativeModel };
  }),
}));

function turnOf(calls: Array<{ name: string; args: Record<string, unknown> }>, text = "") {
  return {
    stream: (async function* () {
      yield {
        text: () => text,
        functionCalls: () => (calls.length > 0 ? calls : undefined),
        candidates: [{ finishReason: "STOP", content: { role: "model", parts: [] } }],
      };
    })(),
    response: Promise.resolve({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }),
  };
}

const registry: ToolRegistry = {
  listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
  executeTool: async () => "ok",
};

async function run(overrides: Partial<AttemptInput>, turns: ReturnType<typeof turnOf>[]) {
  const sent: SentPrompt[] = [];
  const order: string[] = [];
  const lengthsAtCallback: number[] = [];
  mockGenerateContentStream.mockImplementation(async () => {
    order.push("model");
    return turns.shift();
  });
  mockGetGenerativeModel.mockImplementation(() => ({ generateContentStream: mockGenerateContentStream }));
  const input: AttemptInput = {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "gemini",
    model: "gemini-2.0-flash",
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
  await new GeminiAttemptExecutor({ apiKey: "k", model: "gemini-2.0-flash", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute(input);
  return { sent, order, lengthsAtCallback };
}

describe("GeminiAttemptExecutor — onPromptSent (T-1150)", () => {
  beforeEach(() => {
    mockGenerateContentStream.mockReset();
    mockGetGenerativeModel.mockReset();
  });

  it("T-1366 systemInstruction(stable 만)과 contents 가 SDK 가 받은 요청과 같다 — model 역할은 assistant 로, variable 은 이번 턴 앞에", async () => {
    const { sent } = await run(
      {
        systemContext: { stable: "STABLE", variable: "VARIABLE" },
        history: [
          { role: "user", content: "earlier" },
          { role: "assistant", content: "reply" },
        ],
      },
      [turnOf([], "done")],
    );
    expect(sent).toHaveLength(1);
    const { systemInstruction } = mockGetGenerativeModel.mock.calls[0]![0] as { systemInstruction?: string };
    const request = mockGenerateContentStream.mock.calls[0]![0] as GeminiRequest;
    expect(sent[0]).toEqual({
      kind: "messages",
      system: [systemInstruction],
      messages: request.contents.map((c) => ({
        role: c.role === "model" ? "assistant" : "user",
        content: c.parts.map((p) => p.text ?? "").join(""),
      })),
    });
    expect(sent[0]).toMatchObject({ system: ["STABLE"] });
    expect(sent[0]!.kind === "messages" && sent[0]!.messages).toEqual([
      { role: "user", content: "earlier" },
      { role: "assistant", content: "reply" },
      { role: "user", content: turnWithProjectContext("hello", "VARIABLE") },
    ]);
  });

  it("systemContext 가 없으면 sent.system 은 []", async () => {
    const { sent } = await run({}, [turnOf([], "done")]);
    expect(sent[0]).toMatchObject({ kind: "messages", system: [] });
  });

  it("도구 루프가 돌아도 한 번만, 첫 모델 호출 전에 — 받아 둔 messages 는 루프가 늘려도 그대로", async () => {
    const { sent, order, lengthsAtCallback } = await run({}, [turnOf([{ name: "echo", args: {} }]), turnOf([], "done")]);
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
    await run({ toolRegistry }, [turnOf([], "done")]);
    const request = mockGenerateContentStream.mock.calls[0]?.[0] as { tools?: unknown };
    const tools = JSON.stringify(request.tools);
    expect(tools).toContain("use write_file");
    expect(tools).toContain("see glob");
    expect(tools).not.toContain("{{tool:");
    expect(tools).not.toContain("mcp__sponge__");
  });
});
