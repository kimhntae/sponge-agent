import { describe, it, expect, vi } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-1481 — gemini: 그림은 functionResponse 들(호출 순서) 뒤, 같은 user 턴에 [안내 text, inlineData].

type GeminiRequest = { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
type Call = { name: string; args: Record<string, unknown> };

const mockGenerateContentStream = vi.fn();
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: vi.fn().mockImplementation(function () {
    return { getGenerativeModel: () => ({ generateContentStream: mockGenerateContentStream }) };
  }),
}));

function turnOf(calls: Call[], text = "") {
  return {
    stream: (async function* () {
      if (calls.length === 0) yield { text: () => text, functionCalls: () => undefined, candidates: [{ finishReason: "STOP" }] };
      else yield { text: () => "", functionCalls: () => calls, candidates: [{ finishReason: "STOP", content: { role: "model", parts: [] } }] };
    })(),
    response: Promise.resolve({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }),
  };
}

async function run(calls: Call[], results: Record<string, unknown>) {
  const reported: unknown[] = [];
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (_name, input) => results[(input as { k: string }).k],
  };
  mockGenerateContentStream.mockReset();
  mockGenerateContentStream.mockResolvedValueOnce(turnOf(calls));
  mockGenerateContentStream.mockResolvedValueOnce(turnOf([], "done"));
  const input: AttemptInput = {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "gemini",
    model: "gemini-2.0-flash",
    history: [],
    turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    onToolResult: (_id: string, value: unknown) => {
      reported.push(value);
    },
  };
  await new GeminiAttemptExecutor({ apiKey: "k", model: "gemini-2.0-flash", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute(input);
  const request = mockGenerateContentStream.mock.calls[1]![0] as GeminiRequest;
  return { tail: request.contents.at(-1)!, reported };
}

const echo = (k: string): Call => ({ name: "echo", args: { k } });

describe("GeminiAttemptExecutor — 그림 (T-1481)", () => {
  it("G-P1 같은 user 턴에 functionResponse 들(호출 순서) 뒤 [안내 text, inlineData] · 기록엔 글만", async () => {
    const { tail, reported } = await run([echo("shot"), echo("plain")], {
      shot: new PictureToolResult("Saved shot", [{ mimeType: "image/jpeg", data: "R0dH" }]),
      plain: "plain",
    });
    expect(tail.role).toBe("user");
    expect(tail.parts).toHaveLength(4);
    expect((tail.parts[0]!.functionResponse as { response: unknown }).response).toEqual({ result: "Saved shot" });
    expect((tail.parts[1]!.functionResponse as { response: unknown }).response).toEqual({ result: "plain" });
    expect(tail.parts[2]!.text).toContain("not checked");
    expect(tail.parts[3]).toEqual({ inlineData: { mimeType: "image/jpeg", data: "R0dH" } });
    expect(JSON.stringify(reported)).not.toContain("R0dH");
  });

  it("G-P2 그림이 없으면 parts 는 functionResponse 뿐", async () => {
    const { tail } = await run([echo("a")], { a: "ok" });
    expect(tail.parts).toHaveLength(1);
    expect("functionResponse" in tail.parts[0]!).toBe(true);
  });
});

// T-1870 — 그림 뒤 요청이 400 이면 model+user 쌍을 함께 걷고 글로 다시 넣는다: 쌍은 하나, inlineData 없음.
describe("GeminiAttemptExecutor — 그림 거절 뒤 글로 (T-1870)", () => {
  it("G-R1 다시 보낸 요청: model(functionCall) → user(functionResponse) 한 쌍으로 끝나고 inlineData 가 없다", async () => {
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async () => new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "R0dH" }], async () => "PAGE-AS-TEXT"),
    };
    mockGenerateContentStream.mockReset();
    mockGenerateContentStream.mockResolvedValueOnce(turnOf([echo("shot")]));
    mockGenerateContentStream.mockRejectedValueOnce(Object.assign(new Error("[400 Bad Request] image input not supported"), { status: 400 }));
    mockGenerateContentStream.mockResolvedValueOnce(turnOf([], "done"));
    const output = await new GeminiAttemptExecutor({ apiKey: "k", model: "gemini-2.0-flash", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute({
      runId: "r1",
      sessionId: "s1",
      attempt: 1,
      provider: "gemini",
      model: "gemini-2.0-flash",
      history: [],
      turn: "hello",
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      abortSignal: new AbortController().signal,
    });
    expect(output.assistantText).toBe("done");
    expect(mockGenerateContentStream).toHaveBeenCalledTimes(3);
    const refused = (mockGenerateContentStream.mock.calls[1]![0] as GeminiRequest).contents;
    const resent = (mockGenerateContentStream.mock.calls[2]![0] as GeminiRequest).contents;
    expect(resent).toHaveLength(refused.length);
    expect(resent.map((c) => c.role)).toEqual(["user", "model", "user"]);
    const tail = resent.at(-1)!;
    expect(tail.parts).toHaveLength(1);
    const result = (tail.parts[0]!.functionResponse as { response: { result: string } }).response.result;
    expect(result).toContain("Saved");
    expect(result).toContain("PAGE-AS-TEXT");
    expect(JSON.stringify(resent)).not.toContain("inlineData");
  });
});

