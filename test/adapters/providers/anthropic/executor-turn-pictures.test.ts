/** T-2229 — 사용자가 보낸 사진이 이번 턴의 앞에 실리고, 디버그 기록에는 바이트가 남지 않는다. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { Type } from "@sinclair/typebox";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { AnthropicAttemptExecutor } from "../../../../src/adapters/providers/anthropic/executor.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { makeTextStream } from "../../../fixtures/mock-anthropic-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

type RawEvent = Anthropic.Messages.RawMessageStreamEvent;
type Request = { messages: Array<{ role: string; content: unknown }> };

const mockStream = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function () {
    return { messages: { stream: mockStream } };
  }),
}));

async function* toolStream(): AsyncIterable<RawEvent> {
  yield { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "echo", input: {} } } as RawEvent;
  yield { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } } as RawEvent;
  yield { type: "content_block_stop", index: 0 } as RawEvent;
  yield { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } } as RawEvent;
}
const registry: ToolRegistry = {
  listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
  executeTool: async () => "ok",
};

const JPEG = Buffer.alloc(300, 0xd8);
const PNG = Buffer.alloc(77, 0x50);
const PICTURES: AttemptInput["pictures"] = [
  { mimeType: "image/jpeg", data: JPEG.toString("base64"), ref: { id: "a" } },
  { mimeType: "image/png", data: PNG.toString("base64"), ref: { id: "b" } },
];

async function run(overrides: Partial<AttemptInput>, streams = [makeTextStream(["ok"]) as AsyncIterable<RawEvent>]) {
  const sent: SentPrompt[] = [];
  const requests: Request[] = [];
  mockStream.mockImplementation((params: Request) => {
    requests.push(structuredClone(params));
    return streams.shift();
  });
  await new AnthropicAttemptExecutor({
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
    history: [],
    turn: "뭐가 달라?",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    onPromptSent: (value) => sent.push(value),
    ...overrides,
  });
  return { sent, requests };
}

const shape = (content: unknown) =>
  (content as Array<{ type: string; text?: string; source?: { type: string; media_type: string; data: string } }>).map((b) =>
    b.source ? [b.type, b.source.type, b.source.media_type, b.source.data] : [b.type, b.text],
  );
const EXPECTED = [
  ["image", "base64", "image/jpeg", JPEG.toString("base64")],
  ["image", "base64", "image/png", PNG.toString("base64")],
  ["text", "뭐가 달라?"],
];

describe("AnthropicAttemptExecutor — 사용자 사진 (T-2229)", () => {
  beforeEach(() => mockStream.mockReset());

  it("X1 사진 블록들 뒤에 글 블록 하나", async () => {
    const { requests } = await run({ pictures: PICTURES });
    expect(shape(requests[0]!.messages.at(-1)!.content)).toEqual(EXPECTED);
  });

  it("X2 사진이 없으면 (빈 목록이어도) 요청이 이전과 같다", async () => {
    const without = await run({});
    const empty = await run({ pictures: [] });
    expect(empty.requests).toEqual(without.requests);
    expect(JSON.stringify(without.requests)).not.toContain('"image"');
    expect(without.sent).toMatchObject([{ messages: [{ role: "user", content: "뭐가 달라?" }] }]);
  });

  it("X3 도구를 부른 뒤의 호출에도 첫 메시지의 사진이 그대로 있다", async () => {
    const { requests } = await run({ pictures: PICTURES }, [toolStream(), makeTextStream(["ok"]) as AsyncIterable<RawEvent>]);
    expect(requests).toHaveLength(2);
    expect(shape(requests[1]!.messages[0]!.content)).toEqual(EXPECTED);
  });

  it("X4 디버그 기록에는 형식과 크기만 남는다", async () => {
    const { sent } = await run({ pictures: PICTURES });
    const recorded = JSON.stringify(sent);
    expect(recorded).not.toContain(JPEG.toString("base64").slice(0, 40));
    expect(recorded).not.toContain(PNG.toString("base64").slice(0, 40));
    expect(recorded.split("[image/jpeg picture, 300 bytes]")).toHaveLength(2);
    expect(recorded.split("[image/png picture, 77 bytes]")).toHaveLength(2);
    expect(recorded).toContain("뭐가 달라?");
  });
});
