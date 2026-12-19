import { describe, it, expect, vi } from "vitest";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-1978 — 턴 상한 뒤 마무리 요청: 도구 선언은 그대로 두고 functionCallingConfig NONE, 청하는 글은 도구 결과와 같은 user 턴의 맨 뒤.

type Captured = { tools: unknown; toolConfig?: unknown; contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };

const WRAP_UP = MODEL_COPY.messages.turnLimit.wrapUp;
const mockStream = vi.fn();
vi.mock("@google/generative-ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@google/generative-ai")>()),
  GoogleGenerativeAI: vi.fn().mockImplementation(function () {
    return { getGenerativeModel: () => ({ generateContentStream: mockStream }) };
  }),
}));

function answer(text: string) {
  return {
    stream: (async function* () {
      yield text === ""
        ? { text: () => "", functionCalls: () => [{ name: "echo", args: {} }], candidates: [{ finishReason: "STOP", content: { role: "model", parts: [] } }] }
        : { text: () => text, functionCalls: () => undefined, candidates: [{ finishReason: "STOP" }] };
    })(),
    response: Promise.resolve({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }),
  };
}

const done = () => answer("W");
const refused = (): never => {
  throw Object.assign(new Error("[400 Bad Request] no images"), { status: 400 });
};

async function runWith(toolTurns: number, after: Array<() => unknown>, picture: boolean) {
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async () =>
      picture ? new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QQ==" }], async () => "PAGE-AS-TEXT") : "plain",
  };
  const requests: Captured[] = [];
  mockStream.mockReset();
  mockStream.mockImplementation(async (params: Captured) => {
    const index = requests.length;
    requests.push(structuredClone(params));
    return index < toolTurns ? answer("") : after[index - toolTurns]!();
  });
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
  return { requests, output };
}

const NONE = { functionCallingConfig: { mode: "NONE" } };

describe("GeminiAttemptExecutor — 턴 상한의 마무리 요청 (T-1978)", () => {
  it("X1 보통 턴의 요청에는 도구 끔도 청하는 글도 없다", async () => {
    const { requests } = await runWith(1, [done], false);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect("toolConfig" in request).toBe(false);
      expect(JSON.stringify(request)).not.toContain(WRAP_UP);
    }
  });

  it.each([false, true])("X4 41번째 요청: 도구 선언 그대로 + NONE, 마지막 user 턴이 결과와 청하는 글을 함께 싣는다 (그림 %s)", async (picture) => {
    const { requests, output } = await runWith(40, [done], picture);
    expect(requests).toHaveLength(41);
    const last = requests[40]!;
    expect("toolConfig" in requests[39]!).toBe(false);
    expect(last.toolConfig).toEqual(NONE);
    expect(last.tools).toEqual(requests[39]!.tools);
    expect(last.contents.slice(-2).map((c) => c.role)).toEqual(["model", "user"]);
    const parts = last.contents.at(-1)!.parts;
    expect("functionResponse" in parts[0]!).toBe(true);
    expect(parts.some((p) => "inlineData" in p)).toBe(picture);
    expect(parts.at(-1)).toEqual({ text: WRAP_UP });
    expect(output.assistantText).toBe("W");
    expect(output.cutOff).toBe("turn-limit");
  });

  it("X6 그림 거절 뒤 다시 보낸 마무리 요청: 마지막 결과에 그림이 없고 청하는 글은 한 번, 도구 끔은 그대로", async () => {
    const { requests, output } = await runWith(40, [refused, done], true);
    expect(requests).toHaveLength(42);
    const resent = requests[41]!;
    expect(resent.toolConfig).toEqual(NONE);
    expect(JSON.stringify(resent).split(WRAP_UP)).toHaveLength(2);
    const tail = resent.contents.at(-1)!;
    expect(tail.parts.some((p) => "inlineData" in p)).toBe(false);
    expect(JSON.stringify(tail)).toContain("PAGE-AS-TEXT");
    expect(output.assistantText).toBe("W");
  });
});
