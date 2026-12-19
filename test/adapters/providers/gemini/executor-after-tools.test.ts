import { describe, it, expect, vi } from "vitest";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-2035 — gemini: 언어 줄은 functionResponse(와 그림) 와 같은 user content 의 마지막 text part 다.

type Request = { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };

const mockGenerate = vi.fn();
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: vi.fn().mockImplementation(function () {
    return { getGenerativeModel: () => ({ generateContentStream: mockGenerate }) };
  }),
}));

function turnOf(ks: string[]) {
  const calls = ks.map((k) => ({ name: "echo", args: { k } }));
  return {
    stream: (async function* () {
      if (calls.length === 0) yield { text: () => "done", functionCalls: () => undefined, candidates: [{ finishReason: "STOP" }] };
      else yield { text: () => "", functionCalls: () => calls, candidates: [{ finishReason: "STOP", content: { role: "model", parts: [] } }] };
    })(),
    response: Promise.resolve({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }),
  };
}

async function run(steps: string[][], line: string | undefined) {
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (_name, input) => {
      const k = (input as { k: string }).k;
      if (k === "boom") throw new Error("boom");
      return k === "shot" ? new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QQ==" }]) : "ok";
    },
  };
  const requests: Request[] = [];
  const turns = [...steps.map(turnOf), turnOf([])];
  mockGenerate.mockReset();
  mockGenerate.mockImplementation(async (request: Request) => {
    requests.push(structuredClone(request));
    return turns.shift();
  });
  await new GeminiAttemptExecutor({ apiKey: "k", model: "gemini-2.0-flash", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute({
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "gemini",
    model: "gemini-2.0-flash",
    history: [],
    turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    ...(line !== undefined ? { systemContext: { stable: "S", afterToolResults: line } } : {}),
  });
  return requests;
}

const kinds = (parts: Array<Record<string, unknown>>) => parts.map((p) => Object.keys(p)[0]);

describe("GeminiAttemptExecutor — 도구 결과 뒤의 줄 (T-2035)", () => {
  it("LA-G1 functionResponse 뒤 text part", async () => {
    const tail = (await run([["a"]], "X"))[1]!.contents.at(-1)!;
    expect(tail.role).toBe("user");
    expect(kinds(tail.parts)).toEqual(["functionResponse", "text"]);
    expect(tail.parts.at(-1)).toEqual({ text: "X" });
  });

  it("LA-G2·LA-G4 병렬·그림·실패: 모든 응답·그림 뒤 마지막 part, content 는 갈리지 않는다", async () => {
    const requests = await run([["shot", "boom", "a"]], "X");
    const tail = requests[1]!.contents.at(-1)!;
    expect(kinds(tail.parts)).toEqual(["functionResponse", "functionResponse", "functionResponse", "text", "inlineData", "text"]);
    expect(tail.parts.at(-1)).toEqual({ text: "X" });
    expect(requests[1]!.contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
  });

  it("LA-G3 단계마다 남아 쌓인다", async () => {
    const requests = await run([["a"], ["a"]], "X");
    expect(requests[2]!.contents.map((c) => c.role)).toEqual(["user", "model", "user", "model", "user"]);
    expect(requests[2]!.contents.slice(0, requests[1]!.contents.length)).toEqual(requests[1]!.contents);
  });

  it("LA-G5 줄이 없으면 parts 는 functionResponse 뿐", async () => {
    const tail = (await run([["a"]], undefined))[1]!.contents.at(-1)!;
    expect(kinds(tail.parts)).toEqual(["functionResponse"]);
  });
});
