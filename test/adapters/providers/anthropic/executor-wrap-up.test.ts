import { describe, it, expect, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { AnthropicAttemptExecutor } from "../../../../src/adapters/providers/anthropic/executor.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { makeTextStream } from "../../../fixtures/mock-anthropic-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-1978 — 턴 상한 뒤 마무리 요청: 도구 목록은 그대로 두고 tool_choice none, 청하는 글은 맨 뒤, 캐시 표시는 마지막 도구 결과에.

type RawEvent = Anthropic.Messages.RawMessageStreamEvent;
type Block = Record<string, unknown>;
type Captured = { system: unknown; tools: unknown; tool_choice?: unknown; messages: Array<{ role: string; content: unknown }> };

const WRAP_UP = MODEL_COPY.messages.turnLimit.wrapUp;
const mockStream = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function () {
    return { messages: { stream: mockStream } };
  }),
}));

async function* toolStream(id: string): AsyncIterable<RawEvent> {
  yield { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "echo", input: {} } } as RawEvent;
  yield { type: "content_block_stop", index: 0 } as RawEvent;
  yield { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } } as RawEvent;
}

async function* refused(): AsyncIterable<RawEvent> {
  yield* [];
  throw Object.assign(new Error("no images"), { status: 400 });
}

async function runWith(toolTurns: number, after: Array<() => AsyncIterable<RawEvent>>, picture: boolean) {
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async () =>
      picture ? new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QQ==" }], async () => "PAGE-AS-TEXT") : "plain",
  };
  const requests: Captured[] = [];
  mockStream.mockReset();
  mockStream.mockImplementation((params: Captured) => {
    const index = requests.length;
    requests.push(structuredClone(params));
    return index < toolTurns ? toolStream(`t${String(index)}`) : after[index - toolTurns]!();
  });
  const output = await new AnthropicAttemptExecutor({
    apiKey: "sk-test",
    model: "claude-sonnet-5",
    toolPolicy: allowAllPolicy(),
    toolRegistry: registry,
  }).execute({
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "anthropic",
    model: "claude-sonnet-5",
    history: [{ role: "user", content: "earlier" }, { role: "assistant", content: "answer" }],
    turn: "hello",
    systemContext: { stable: "SYSTEM", variable: "" },
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
  });
  return { requests, output };
}

const done = () => makeTextStream(["W"]);

describe("AnthropicAttemptExecutor — 턴 상한의 마무리 요청 (T-1978)", () => {
  it("X1 보통 턴의 요청에는 도구 끔도 청하는 글도 없다", async () => {
    const { requests } = await runWith(1, [done], false);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect("tool_choice" in request).toBe(false);
      expect(JSON.stringify(request)).not.toContain(WRAP_UP);
    }
  });

  it.each([false, true])("X2·X5 41번째 요청: 도구 목록 그대로 + tool_choice none, 청하는 글이 맨 뒤, 캐시 표시는 마지막 도구 결과 (그림 %s)", async (picture) => {
    const { requests, output } = await runWith(40, [done], picture);
    expect(requests).toHaveLength(41);
    const [before, last] = [requests[39]!, requests[40]!];
    expect("tool_choice" in before).toBe(false);
    expect(last.tool_choice).toEqual({ type: "none" });
    expect(last.tools).toEqual(before.tools);
    expect(last.system).toEqual(before.system);
    expect(last.messages.at(-1)).toEqual({ role: "user", content: WRAP_UP });
    const results = last.messages.at(-2)!.content as Block[];
    expect(results.at(-1)).toMatchObject({ type: "tool_result", tool_use_id: "t39" });
    expect(results.at(-1)!["cache_control"]).toBeDefined();
    expect(JSON.stringify(results).includes('"image"')).toBe(picture);
    expect(JSON.stringify(last).match(/cache_control/g)!.length).toBeLessThanOrEqual(4);
    expect(output.assistantText).toBe("W");
    expect(output.cutOff).toBe("turn-limit");
  });

  it("X6 그림 거절 뒤 다시 보낸 마무리 요청: 마지막 결과에 그림이 없고 청하는 글은 한 번, 도구 끔은 그대로", async () => {
    const { requests, output } = await runWith(40, [refused, done], true);
    expect(requests).toHaveLength(42);
    const resent = requests[41]!;
    expect(resent.tool_choice).toEqual({ type: "none" });
    expect(JSON.stringify(resent).split(WRAP_UP)).toHaveLength(2);
    const tail = JSON.stringify(resent.messages.at(-2));
    expect(tail).toContain("PAGE-AS-TEXT");
    expect(tail).not.toContain('"image"');
    expect(output.assistantText).toBe("W");
  });
});
