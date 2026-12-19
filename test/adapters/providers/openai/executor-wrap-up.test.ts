import { describe, it, expect, vi } from "vitest";
import { OpenAIAttemptExecutor } from "../../../../src/adapters/providers/openai/executor.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-1978 — 턴 상한 뒤 마무리 요청: 도구 목록은 그대로 두고 tool_choice "none", 청하는 글은 맨 뒤 user 메시지.

type Captured = { tools: unknown; tool_choice?: unknown; messages: Array<Record<string, unknown>> };

const WRAP_UP = MODEL_COPY.messages.turnLimit.wrapUp;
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

const done = () => chunksOf({ content: "W" }, "stop");
const refused = (): never => {
  throw Object.assign(new Error("no images"), { status: 400 });
};

async function runWith(toolTurns: number, after: Array<() => unknown>, picture: boolean) {
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async () =>
      picture ? new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QQ==" }], async () => "PAGE-AS-TEXT") : "plain",
  };
  const requests: Captured[] = [];
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (params: Captured) => {
    const index = requests.length;
    requests.push(structuredClone(params));
    if (index >= toolTurns) return after[index - toolTurns]!();
    return chunksOf({ tool_calls: [{ index: 0, id: `t${String(index)}`, type: "function", function: { name: "echo", arguments: "{}" } }] }, "tool_calls");
  });
  const output = await new OpenAIAttemptExecutor({ apiKey: "sk-test", model: "gpt-4o", toolPolicy: allowAllPolicy(), toolRegistry: registry }).execute({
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
  return { requests, output };
}

describe("OpenAIAttemptExecutor — 턴 상한의 마무리 요청 (T-1978)", () => {
  it("X1 보통 턴의 요청에는 도구 끔도 청하는 글도 없다", async () => {
    const { requests } = await runWith(1, [done], false);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect("tool_choice" in request).toBe(false);
      expect(JSON.stringify(request)).not.toContain(WRAP_UP);
    }
  });

  it.each([
    [false, ["assistant", "tool", "user"]],
    [true, ["tool", "user", "user"]],
  ])("X3 41번째 요청: 도구 목록 그대로 + tool_choice none, 마지막 결과 뒤 청하는 글 (그림 %s)", async (picture, roles) => {
    const { requests, output } = await runWith(40, [done], picture);
    expect(requests).toHaveLength(41);
    const last = requests[40]!;
    expect("tool_choice" in requests[39]!).toBe(false);
    expect(last.tool_choice).toBe("none");
    expect(last.tools).toEqual(requests[39]!.tools);
    expect(last.messages.slice(-3).map((m) => m["role"])).toEqual(roles);
    expect(last.messages.at(-1)).toEqual({ role: "user", content: WRAP_UP });
    expect(last.messages.filter((m) => m["role"] === "tool").at(-1)!["tool_call_id"]).toBe("t39");
    expect(output.assistantText).toBe("W");
    expect(output.cutOff).toBe("turn-limit");
  });

  it("X6 그림 거절 뒤 다시 보낸 마무리 요청: 마지막 결과에 그림이 없고 청하는 글은 한 번, 도구 끔은 그대로", async () => {
    const { requests, output } = await runWith(40, [refused, done], true);
    expect(requests).toHaveLength(42);
    const resent = requests[41]!;
    expect(resent.tool_choice).toBe("none");
    expect(JSON.stringify(resent).split(WRAP_UP)).toHaveLength(2);
    expect(resent.messages.slice(-2).map((m) => m["role"])).toEqual(["tool", "user"]);
    expect(resent.messages.at(-2)!["content"]).toContain("PAGE-AS-TEXT");
    expect(output.assistantText).toBe("W");
  });
});
