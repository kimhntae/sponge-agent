/** T-2410 — 사용자의 PDF 가 문서 조각으로 글 앞에 실리고, 거절되면 빠지며, 디버그 기록에 바이트가 남지 않는다. */
import { describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { Type } from "@sinclair/typebox";
import { AnthropicAttemptExecutor } from "../../../../src/adapters/providers/anthropic/executor.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { unseenPdfNote } from "../../../../src/core/sessions/turn-input.js";
import { makeTextStream } from "../../../fixtures/mock-anthropic-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { httpError } from "../../../helpers/picture-refusal-errors.js";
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
const text = () => makeTextStream(["ok"]) as AsyncIterable<RawEvent>;

const DATA = Buffer.from("%PDF-1.7 본문").toString("base64");
const PDF = { data: DATA, size: Buffer.byteLength(DATA, "base64") };
const BLOCK = { type: "document", source: { type: "base64", media_type: "application/pdf", data: DATA } };
const STAND_IN = `[application/pdf file, ${PDF.size} bytes]`;

async function run(over: Partial<AttemptInput>, steps: (AsyncIterable<RawEvent> | Error)[] = [text()]) {
  const sent: SentPrompt[] = [];
  const requests: Request[] = [];
  mockStream.mockImplementation((params: Request) => {
    requests.push(structuredClone(params));
    const step = steps.shift();
    if (step instanceof Error) throw step;
    return step;
  });
  const executor = new AnthropicAttemptExecutor({
    apiKey: "sk-test",
    model: "claude-sonnet-5",
    toolPolicy: allowAllPolicy(),
    toolRegistry: { listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)], executeTool: async () => "ok" },
  });
  const output = await executor.execute({
    runId: "r1", sessionId: "s1", attempt: 1, provider: "anthropic", model: "claude-sonnet-5", history: [], turn: "요약해줘",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    onPromptSent: (value) => sent.push(value),
    ...over,
  });
  return { output, sent, requests };
}

describe("anthropic — 사용자의 PDF (T-2410)", () => {
  it("A1 문서 조각이 글 앞에 간다", async () => {
    const { requests } = await run({ pdf: PDF });
    expect(requests[0]!.messages).toEqual([{ role: "user", content: [BLOCK, { type: "text", text: "요약해줘" }] }]);
  });

  it("A2 도구를 쓴 뒤의 요청에도 있고, PDF 없는 턴은 글 그대로다", async () => {
    const { requests } = await run({ pdf: PDF }, [toolStream(), text()]);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages[0]!.content).toEqual([BLOCK, { type: "text", text: "요약해줘" }]);
    expect((await run({})).requests[0]!.messages).toEqual([{ role: "user", content: "요약해줘" }]);
  });

  it.each(["The PDF specified is password protected.", "prompt is too long: 4378966 tokens > 1000000 maximum"])("A3·A4 400 %s 이면 빼고 다시 불러 답한다", async (message) => {
    const { output, requests, sent } = await run({ pdf: PDF }, [httpError(400, message), text()]);
    expect(output.assistantText).toBe("ok");
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages).toEqual([{ role: "user", content: `요약해줘\n\n${unseenPdfNote("refused-this-time")}` }]);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent).split(STAND_IN)).toHaveLength(2);
    expect(JSON.stringify(sent)).not.toContain(DATA);
  });
});
