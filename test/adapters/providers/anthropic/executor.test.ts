import { describe, it, expect, vi, beforeEach } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { AnthropicAttemptExecutor } from "../../../../src/adapters/providers/anthropic/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { makeTextStream, makeToolUseStream, makeReasoningStream } from "../../../fixtures/mock-anthropic-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { recordToolCallbacks } from "../../../helpers/tool-callback-recorder.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// ---------------------------------------------------------------------------
// Mock @anthropic-ai/sdk
// ---------------------------------------------------------------------------
const mockStream = vi.fn();

vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function () { return {
    messages: { stream: mockStream },
  }; }),
}));

function baseInput(overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "anthropic",
    model: "claude-sonnet-5",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

function makeExecutor(overrides: Partial<ConstructorParameters<typeof AnthropicAttemptExecutor>[0]> = {}) {
  return new AnthropicAttemptExecutor({
    apiKey: "sk-test",
    model: "claude-sonnet-5",
    toolPolicy: allowAllPolicy(),
    ...overrides,
  });
}

describe("AnthropicAttemptExecutor", () => {
  beforeEach(() => {
    mockStream.mockReset();
  });

  it("end_turn 시 누적 텍스트와 함께 done:true 반환", async () => {
    mockStream.mockReturnValueOnce(makeTextStream(["Hello", " world"]));
    const executor = makeExecutor();
    const tools = recordToolCallbacks();
    const result = await executor.execute(baseInput(tools.callbacks));
    expect(result.assistantText).toBe("Hello world");
    expect(tools.calls).toHaveLength(0);
  });

  it("각 스트리밍 text delta에 onChunk 호출", async () => {
    mockStream.mockReturnValueOnce(makeTextStream(["chunk1", "chunk2", "chunk3"]));
    const chunks: string[] = [];
    const executor = makeExecutor();
    await executor.execute({ ...baseInput(), onChunk: (t) => chunks.push(t) });
    expect(chunks).toEqual(["chunk1", "chunk2", "chunk3"]);
  });

  it("tool_use 실행 후 LLM으로 반복", async () => {
    const toolResults: Array<{ name: string; input: unknown }> = [];
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("echo", "echoes input", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async (name, input) => {
        toolResults.push({ name, input });
        return "echoed result";
      },
    };

    // First call: returns tool_use; second call: returns end_turn text
    mockStream
      .mockReturnValueOnce(makeToolUseStream([{ id: "tu1", name: "echo", input: { msg: "hi" } }]))
      .mockReturnValueOnce(makeTextStream(["Done with echoed result"]));

    const executor = makeExecutor({ toolRegistry: registry });
    const tools = recordToolCallbacks();
    const result = await executor.execute(baseInput(tools.callbacks));

    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toMatchObject({ name: "echo", input: { msg: "hi" } });
    expect(tools.calls).toHaveLength(1);
    expect(tools.calls[0]!).toMatchObject({ name: "echo", result: "echoed result" });
    expect(result.assistantText).toContain("Done");
  });

  it("abortSignal이 이미 aborted 상태 → AbortError throw", async () => {
    const ac = new AbortController();
    ac.abort();
    const executor = makeExecutor();
    await expect(executor.execute({ ...baseInput(), abortSignal: ac.signal }))
      .rejects.toThrow(/AbortError|aborted/i);
    expect(mockStream).not.toHaveBeenCalled();
  });

  it("도구 호출 시 registry 없으면 [No tool registry] 반환", async () => {
    mockStream
      .mockReturnValueOnce(makeToolUseStream([{ id: "tu1", name: "bash", input: { cmd: "ls" } }]))
      .mockReturnValueOnce(makeTextStream(["ok"]));

    const executor = makeExecutor(); // no toolRegistry
    const tools = recordToolCallbacks();
    await executor.execute(baseInput(tools.callbacks));
    expect(tools.calls[0]!.result).toContain("No tool registry");
  });

  it("API가 context_window_exceeded 신호 → ContextOverflowError throw", async () => {
    const overflowError = new Error("context_window_exceeded: Your prompt is too long");
    mockStream.mockImplementationOnce(() => {
      async function* errorStream() {
        throw overflowError;
        // eslint-disable-next-line no-unreachable
        yield 0; // make TypeScript happy about the generator type
      }
      return errorStream();
    });

    const executor = makeExecutor();
    await expect(executor.execute(baseInput()))
      .rejects.toMatchObject({ name: "ContextOverflowError" });
  });

  it("EX-1 (T-1224) 보낸 메시지는 [...history, user(turn)] 그대로 — 셋", async () => {
    type Sent = { role: string; content: string | Array<{ type: string; text?: string }> };
    const textOf = (content: Sent["content"]): string =>
      typeof content === "string" ? content : content.map((block) => block.text ?? "").join("");
    const capturedMessages: Array<{ role: string; content: string }> = [];
    mockStream.mockImplementation((params: { messages: Sent[] }) => {
      capturedMessages.push(...params.messages.map((m) => ({ role: m.role, content: textOf(m.content) })));
      return makeTextStream(["ok"]);
    });

    await makeExecutor().execute(baseInput({
      history: [
        { role: "user", content: "prior user message" },
        { role: "assistant", content: "prior assistant reply" },
      ],
      turn: "T",
    }));

    expect(capturedMessages).toEqual([
      { role: "user", content: "prior user message" },
      { role: "assistant", content: "prior assistant reply" },
      { role: "user", content: "T" },
    ]);
  });

  it("EX-3 (T-1224) history 가 비면 turn 하나만 간다", async () => {
    const capturedMessages: Array<{ role: string }> = [];
    mockStream.mockImplementation((params: { messages: Array<{ role: string }> }) => {
      capturedMessages.push(...params.messages);
      return makeTextStream(["ok"]);
    });
    await makeExecutor().execute(baseInput({ history: [], turn: "T" }));
    expect(capturedMessages.map((m) => m.role)).toEqual(["user"]);
  });

  it("PV-1 T-190 답 없는 run 알림이 든 기록을 1:1 로 옮기고, 그 뒤에 turn 을 한 번 붙인다 (EX-2 — 끝 줄이 turn 과 같은 글자여도 비교하지 않는다)", async () => {
    // Prompt caching wraps some contents in text blocks with cache_control; compare the text only.
    type Sent = { role: string; content: string | Array<{ type: string; text?: string }> };
    const textOf = (content: Sent["content"]): string =>
      typeof content === "string" ? content : content.map((block) => block.text ?? "").join("");
    const capturedMessages: Array<{ role: string; content: string }> = [];
    mockStream.mockImplementation((params: { messages: Sent[] }) => {
      capturedMessages.push(...params.messages.map((m) => ({ role: m.role, content: textOf(m.content) })));
      return makeTextStream(["ok"]);
    });
    const notice = MODEL_COPY.messages.unansweredRun.notice;
    const transcript = [
      { role: "user" as const, content: "X sleep 40" },
      { role: "assistant" as const, content: `[tool use: bash({}) → result: done]\n${notice}` },
      { role: "user" as const, content: "Y" },
    ];
    await makeExecutor().execute(baseInput({ turn: "Y", history: transcript }));
    expect(capturedMessages).toEqual([...transcript, { role: "user", content: "Y" }]);
  });

  it("usageAggregator가 주입되면 각 turn 후 record() 호출됨", async () => {
    // Stream with message_start (input tokens) + message_delta (output tokens)
    async function* makeStreamWithUsage(): AsyncIterable<Anthropic.Messages.RawMessageStreamEvent> {
      yield { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0 } } } as never;
      yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never;
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } } as never;
      yield { type: "content_block_stop", index: 0 } as never;
      yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } } as never;
    }

    const recordCalls: unknown[] = [];
    const usageAggregator = {
      record: (entry: unknown) => { recordCalls.push(entry); },
      // TTFT 싱크 — 스트리밍 첫 델타에서 호출된다(2026-08-23). 대역이 이걸 빠뜨리면
      // 델타 콜백 안에서 터져 스트리밍 자체가 끊긴다.
      recordTtft: () => {},
    };

    mockStream.mockReturnValueOnce(makeStreamWithUsage());

    const executor = makeExecutor({ usageAggregator: usageAggregator as never });
    await executor.execute(baseInput());

    expect(recordCalls).toHaveLength(1);
    expect(recordCalls[0]).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
    });
  });

  it("TC-8: system이 cache_control 포함 block[]로 전달", async () => {
    let captured: { system?: unknown } = {};
    mockStream.mockImplementation((params: { system?: unknown }) => {
      captured = params;
      return makeTextStream(["ok"]);
    });
    const executor = makeExecutor();
    await executor.execute(baseInput({ systemContext: { stable: "you are sponge" } }));

    const system = captured.system as Array<{ cache_control?: { type: string } }>;
    expect(Array.isArray(system)).toBe(true);
    expect(system[system.length - 1]!.cache_control).toEqual({ type: "ephemeral" });
  });

  it("TC-9: tools 마지막 항목에 cache_control 전달", async () => {
    let captured: { tools?: unknown } = {};
    mockStream.mockImplementation((params: { tools?: unknown }) => {
      captured = params;
      return makeTextStream(["ok"]);
    });
    const registry: ToolRegistry = {
      listTools: async () => [
        defineTool("a", "", Type.Unknown(), TEST_TOOL_SECURITY),
        defineTool("b", "", Type.Unknown(), TEST_TOOL_SECURITY),
      ],
      executeTool: async () => "ok",
    };
    const executor = makeExecutor({ toolRegistry: registry });
    await executor.execute(baseInput());

    const tools = captured.tools as Array<{ cache_control?: { type: string } }>;
    expect(tools).toHaveLength(2);
    expect(tools[0]!.cache_control).toBeUndefined();
    expect(tools[1]!.cache_control).toEqual({ type: "ephemeral" });
  });

  it("TC-10 (T-1366): 기록의 마지막 메시지에 cache_control, 이번 턴에는 없음", async () => {
    let captured: { messages?: Array<{ role: string; content: unknown }> } = {};
    mockStream.mockImplementation((params: { messages?: Array<{ role: string; content: unknown }> }) => {
      captured = params;
      return makeTextStream(["ok"]);
    });
    await makeExecutor().execute(baseInput({
      history: [
        { role: "user", content: "prior user message" },
        { role: "assistant", content: "prior assistant reply" },
      ],
    }));

    const messages = captured.messages!;
    expect(messages).toHaveLength(3);
    const historyEnd = messages[1]!.content as Array<{ cache_control?: { type: string } }>;
    expect(Array.isArray(historyEnd)).toBe(true);
    expect(historyEnd[historyEnd.length - 1]!.cache_control).toEqual({ type: "ephemeral" });
    expect(typeof messages[2]!.content).toBe("string"); // this turn: no breakpoint
  });

  it("tool 실행 에러 gracefully 처리 — 에러 문자열 반환 후 계속", async () => {
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("crash", "", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async () => { throw new Error("boom"); },
    };

    mockStream
      .mockReturnValueOnce(makeToolUseStream([{ id: "tu1", name: "crash", input: {} }]))
      .mockReturnValueOnce(makeTextStream(["handled the error"]));

    const executor = makeExecutor({ toolRegistry: registry });
    const tools = recordToolCallbacks();
    const result = await executor.execute(baseInput(tools.callbacks));
    expect(tools.calls[0]!.result).toContain("Tool execution error");
    expect(result.assistantText).toBe("handled the error");
  });

  it("AC-4/AC-5: contextOccupiedTokens는 마지막 호출(input+cache), totalInput은 합산", async () => {
    // Turn 1: tool_use, input 30k (no cache) → occupancy 30k
    async function* turn1(): AsyncIterable<Anthropic.Messages.RawMessageStreamEvent> {
      yield { type: "message_start", message: { usage: { input_tokens: 30_000, output_tokens: 0 } } } as never;
      yield { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu1", name: "echo", input: {} } } as never;
      yield { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } } as never;
      yield { type: "content_block_stop", index: 0 } as never;
      yield { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 10 } } as never;
    }
    // Turn 2: end_turn, input 55k + cacheRead 5k → occupancy 60k (peak)
    async function* turn2(): AsyncIterable<Anthropic.Messages.RawMessageStreamEvent> {
      yield { type: "message_start", message: { usage: { input_tokens: 55_000, output_tokens: 0, cache_read_input_tokens: 5_000 } } } as never;
      yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never;
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } } as never;
      yield { type: "content_block_stop", index: 0 } as never;
      yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } } as never;
    }

    const registry: ToolRegistry = {
      listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async () => "ok",
    };
    mockStream.mockReturnValueOnce(turn1()).mockReturnValueOnce(turn2());

    const executor = makeExecutor({ toolRegistry: registry });
    const result = await executor.execute(baseInput());

    // Peak occupancy = last call (55k + 5k cache), NOT the sum (30k + 60k).
    expect(result.usage?.contextOccupiedTokens).toBe(60_000);
    // Cumulative input is still the sum (billing semantics unchanged).
    expect(result.usage?.inputTokens).toBe(85_000);
  });
});

// ---------------------------------------------------------------------------
// provider-layer T-130 — providerId / baseUrl options (C-19)
// ---------------------------------------------------------------------------
describe("AnthropicAttemptExecutor — providerId·baseUrl 옵션 (T-130)", () => {
  beforeEach(() => {
    mockStream.mockReset();
    vi.mocked(Anthropic).mockClear();
  });

  async function* noUsageStream() {
    yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
    yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } };
    yield { type: "content_block_stop", index: 0 };
    yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: {} };
  }

  function events(logger: InMemoryStructuredLogger, name: string) {
    return logger.snapshot().filter((e) => e.event === name);
  }

  it("C-19 providerId anthropic, baseUrl 없음 → baseURL 없음, 라벨 anthropic", async () => {
    mockStream.mockReturnValueOnce(noUsageStream());
    const logger = new InMemoryStructuredLogger();
    const executor = makeExecutor({ providerId: "anthropic", logger });
    await executor.execute(baseInput());
    const arg = vi.mocked(Anthropic).mock.calls[0]![0] as { baseURL?: string };
    expect(arg.baseURL).toBeUndefined();
    expect(JSON.stringify(events(logger, "provider.ttft"))).toContain('"anthropic"');
    expect(events(logger, "anthropic.executor.usage-missing")).toHaveLength(1);
  });

  it("C-19 providerId acme + baseUrl → baseURL 전달, 라벨 acme, anthropic overflow 판정 그대로", async () => {
    mockStream.mockReturnValueOnce(noUsageStream());
    const logger = new InMemoryStructuredLogger();
    const executor = makeExecutor({ providerId: "acme", baseUrl: "https://x.test/v1", logger });
    await executor.execute(baseInput());
    const arg = vi.mocked(Anthropic).mock.calls[0]![0] as { baseURL?: string };
    expect(arg.baseURL).toBe("https://x.test/v1");
    const ttft = JSON.stringify(events(logger, "provider.ttft"));
    expect(ttft).toContain('"acme"');
    expect(ttft).not.toContain('"anthropic"');
    expect(events(logger, "acme.executor.usage-missing")).toHaveLength(1);
    expect(events(logger, "anthropic.executor.usage-missing")).toHaveLength(0);

    mockStream.mockImplementationOnce(() => {
      async function* errorStream() {
        throw new Error("context_window_exceeded: Your prompt is too long");
        // eslint-disable-next-line no-unreachable
        yield 0;
      }
      return errorStream();
    });
    await expect(executor.execute(baseInput())).rejects.toMatchObject({ name: "ContextOverflowError" });
  });
});

describe("AnthropicAttemptExecutor — 빈 model (T-137 X9)", () => {
  beforeEach(() => {
    mockStream.mockReset();
  });

  it("X9 model 이 빈 문자열이면 요청 본문의 model 은 executor 의 기본 모델이다", async () => {
    mockStream.mockReturnValueOnce(makeTextStream(["hi"]));
    await makeExecutor({ model: "claude-default-model" }).execute(baseInput({ model: "" }));
    expect((mockStream.mock.calls[0]![0] as { model: string }).model).toBe("claude-default-model");
  });
});

// ---------------------------------------------------------------------------
// T-149 — thinking blocks go back at the head of the tool-call assistant message
// ---------------------------------------------------------------------------
describe("AnthropicAttemptExecutor — thinking 블록 되돌려 보내기 (T-149)", () => {
  type Body = {
    system?: unknown;
    tools?: Array<{ cache_control?: unknown }>;
    messages: Array<{ role: string; content: unknown }>;
    thinking?: unknown;
  };
  let bodies: Body[] = [];

  const registry: ToolRegistry = {
    listTools: async () => [defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async () => "tool-ok",
  };
  const toolBlock = { type: "tool_use" as const, id: "tu1", name: "bash", input: { cmd: "ls" } };
  const thinkingToolTurn = () =>
    makeReasoningStream([
      { type: "thinking", chunks: ["a", "b"], signature: "sig" },
      { type: "text", text: "run it" },
      toolBlock,
    ]);

  /** Queue streams; each request body is deep-cloned at call time (the message array grows between turns). */
  function queue(...streams: AsyncIterable<Anthropic.Messages.RawMessageStreamEvent>[]) {
    bodies = [];
    let i = 0;
    mockStream.mockImplementation((params: Body) => {
      bodies.push(structuredClone(params));
      return streams[i++]!;
    });
  }
  const assistantContent = (body: Body, n = 0) =>
    body.messages.filter((m) => m.role === "assistant")[n]!.content as Array<Record<string, unknown>>;

  beforeEach(() => {
    mockStream.mockReset();
    bodies = [];
  });

  it("X1 thinking + text + tool_use → 2번째 요청 assistant content = [thinking(서명 그대로), text, tool_use]", async () => {
    queue(thinkingToolTurn(), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    expect(bodies).toHaveLength(2);
    expect(assistantContent(bodies[1]!)).toEqual([
      { type: "thinking", thinking: "ab", signature: "sig" },
      { type: "text", text: "run it" },
      toolBlock,
    ]);
  });

  it("X1b 서명 없는 thinking 은 signature 키 없이 되돌려 보낸다", async () => {
    queue(
      makeReasoningStream([{ type: "thinking", chunks: ["z"] }, toolBlock]),
      makeTextStream(["done"]),
    );
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    const content = assistantContent(bodies[1]!);
    expect(content[0]).toEqual({ type: "thinking", thinking: "z" });
    expect("signature" in content[0]!).toBe(false);
  });

  it("X2 redacted_thinking + thinking → 받은 두 블록이 순서 그대로 맨 앞", async () => {
    queue(
      makeReasoningStream([
        { type: "redacted_thinking", data: "xyz" },
        { type: "thinking", chunks: ["t"], signature: "s" },
        toolBlock,
      ]),
      makeTextStream(["done"]),
    );
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    expect(assistantContent(bodies[1]!)).toEqual([
      { type: "redacted_thinking", data: "xyz" },
      { type: "thinking", thinking: "t", signature: "s" },
      toolBlock,
    ]);
  });

  it("X3 도구 2턴 → 각 assistant 메시지는 자기 응답의 thinking 만 (섞이거나 쌓이지 않는다)", async () => {
    const tool2 = { type: "tool_use" as const, id: "tu2", name: "bash", input: { cmd: "pwd" } };
    queue(
      makeReasoningStream([{ type: "thinking", chunks: ["A"], signature: "sa" }, toolBlock]),
      makeReasoningStream([{ type: "thinking", chunks: ["B"], signature: "sb" }, tool2]),
      makeTextStream(["done"]),
    );
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    expect(bodies).toHaveLength(3);
    expect(assistantContent(bodies[2]!, 0)).toEqual([
      { type: "thinking", thinking: "A", signature: "sa" },
      toolBlock,
    ]);
    expect(assistantContent(bodies[2]!, 1)).toEqual([
      { type: "thinking", thinking: "B", signature: "sb" },
      tool2,
    ]);
  });

  it("X4 thinking 없는 tool_use → 요청에 thinking/redacted_thinking 타입도 최상위 thinking 칸도 없다 (anthropic)", async () => {
    queue(makeToolUseStream([{ id: "tu1", name: "bash", input: { cmd: "ls" } }]), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: registry, providerId: "anthropic" }).execute(baseInput());
    expect(assistantContent(bodies[1]!)).toEqual([toolBlock]);
    for (const body of bodies) {
      expect("thinking" in body).toBe(false);
      expect(JSON.stringify(body.messages)).not.toMatch(/"type":"(redacted_)?thinking"/);
    }
  });

  it("X5 thinking 텍스트는 onChunk·최종 텍스트에 없고 onThinkingBlock 으로만 나간다", async () => {
    queue(thinkingToolTurn(), makeTextStream(["done"]));
    const chunks: string[] = [];
    const thoughts: string[] = [];
    const result = await makeExecutor({ toolRegistry: registry }).execute({
      ...baseInput(),
      onChunk: (t) => chunks.push(t),
      onThinkingBlock: (t) => thoughts.push(t),
    });
    expect(thoughts).toEqual(["a", "b"]);
    expect(chunks.join("")).not.toContain("ab");
    expect(chunks.join("")).not.toMatch(/\bsig\b/);
    expect(result.assistantText).not.toContain("ab");
    expect(result.assistantText).not.toMatch(/\bsig\b/);
  });

  it("X6 X1 실행 뒤 다음 run 의 transcript 히스토리는 텍스트뿐 — thinking 블록·서명이 없다", async () => {
    queue(thinkingToolTurn(), makeTextStream(["done"]));
    const first = await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    // The executor keeps no transcript; the history for the next run is what the caller stores: text only.
    const transcript = [
      { role: "user" as const, content: "hello" },
      { role: "assistant" as const, content: first.assistantText ?? "" },
    ];
    queue(makeTextStream(["again"]));
    await makeExecutor().execute(baseInput({ history: transcript, turn: "next" }));
    const sent = JSON.stringify(bodies[0]!.messages);
    expect(sent).not.toMatch(/thinking/);
    expect(sent).not.toContain("sig");
    // T-1366: the history's last message carries the cache breakpoint, so it is one text block, not a string.
    const historyEnd = bodies[0]!.messages[1]!.content as string | Array<{ type: string }>;
    const blockTypes = typeof historyEnd === "string" ? ["text"] : historyEnd.map((b) => b.type);
    expect(blockTypes).toEqual(["text"]);
  });

  it("X7 thinking 이 있어도 cache_control 위치는 TC-8~10 과 같고 thinking 블록에는 붙지 않는다", async () => {
    queue(thinkingToolTurn(), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: registry }).execute(
      baseInput({ systemContext: { stable: "you are sponge" } }),
    );
    const body = bodies[1]!;
    const system = body.system as Array<{ cache_control?: unknown }>;
    expect(system[system.length - 1]!.cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools![body.tools!.length - 1]!.cache_control).toEqual({ type: "ephemeral" });
    const lastUser = [...body.messages].reverse().find((m) => m.role === "user")!;
    const userContent = lastUser.content as Array<{ cache_control?: unknown }>;
    expect(userContent[userContent.length - 1]!.cache_control).toEqual({ type: "ephemeral" });
    const thinking = assistantContent(body)[0]!;
    expect(thinking).toEqual({ type: "thinking", thinking: "ab", signature: "sig" });
    expect("cache_control" in thinking).toBe(false);
  });

  it("X8 thinking + end_turn(도구 없음) → 결과가 thinking 없는 같은 응답과 같다", async () => {
    queue(makeReasoningStream([{ type: "thinking", chunks: ["hmm"], signature: "s" }, { type: "text", text: "hi" }]));
    const withThinking = await makeExecutor().execute(baseInput());
    queue(makeReasoningStream([{ type: "text", text: "hi" }]));
    const without = await makeExecutor().execute(baseInput());
    expect(withThinking.assistantText).toBe(without.assistantText);
    expect(withThinking.usage).toEqual(without.usage);
  });
});

// ---------------------------------------------------------------------------
// T-2163 — a response that reasoned goes back block for block, in the order received
// ---------------------------------------------------------------------------
describe("AnthropicAttemptExecutor — 받은 블록 순서 그대로 되돌려 보내기 (T-2163)", () => {
  type Block = Record<string, unknown>;
  type Body = { messages: Array<{ role: string; content: unknown }> };
  let bodies: Body[] = [];
  let ran: Array<{ name: string; input: unknown }> = [];

  const registry: ToolRegistry = {
    listTools: async () => [defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name, input) => {
      ran.push({ name, input });
      return "tool-ok";
    },
  };
  const T = (text: string, signature = `sig-${text}`) => ({ type: "thinking" as const, chunks: [text], signature });
  const X = (text: string) => ({ type: "text" as const, text });
  const U = (id: string) => ({ type: "tool_use" as const, id, name: "bash", input: { cmd: id } });
  const sentT = (text: string) => ({ type: "thinking", thinking: text, signature: `sig-${text}` });

  function queue(...streams: AsyncIterable<Anthropic.Messages.RawMessageStreamEvent>[]) {
    bodies = [];
    ran = [];
    let i = 0;
    mockStream.mockImplementation((params: Body) => {
      bodies.push(structuredClone(params));
      return streams[i++]!;
    });
  }
  const contents = (body: Body, role: string) =>
    body.messages.filter((m) => m.role === role).map((m) => m.content as Block[]);
  const reproduced = [T("t1"), X("x1"), T("t2"), X("x2"), T("t3"), X("x3"), U("u1")];

  beforeEach(() => {
    mockStream.mockReset();
  });

  it("E1 생각과 글이 번갈아 온 응답 → 다음 요청은 받은 7블록 그대로", async () => {
    queue(makeReasoningStream(reproduced), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    expect(bodies).toHaveLength(2);
    expect(contents(bodies[1]!, "assistant")).toEqual([
      [sentT("t1"), X("x1"), sentT("t2"), X("x2"), sentT("t3"), X("x3"), U("u1")],
    ]);
  });

  it("E2 도구 사이의 생각도 받은 자리 그대로이고 tool_result 는 도구 순서다", async () => {
    queue(makeReasoningStream([T("t1"), U("u1"), T("t2"), U("u2")]), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    expect(contents(bodies[1]!, "assistant")).toEqual([[sentT("t1"), U("u1"), sentT("t2"), U("u2")]]);
    const results = contents(bodies[1]!, "user").at(-1)!.filter((b) => b["type"] === "tool_result");
    expect(results.map((b) => b["tool_use_id"])).toEqual(["u1", "u2"]);
  });

  it("E3 redacted 와 서명 없는 생각도 그 순서로, signature 키 없이", async () => {
    queue(
      makeReasoningStream([
        { type: "redacted_thinking", data: "r" },
        X("x"),
        { type: "thinking", chunks: ["z"] },
        U("u1"),
      ]),
      makeTextStream(["done"]),
    );
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    const [content] = contents(bodies[1]!, "assistant");
    expect(content).toEqual([{ type: "redacted_thinking", data: "r" }, X("x"), { type: "thinking", thinking: "z" }, U("u1")]);
    expect("signature" in content![2]!).toBe(false);
  });

  it("E4 도구 2턴 → 응답마다 자기 블록만, 섞이거나 쌓이지 않는다", async () => {
    queue(
      makeReasoningStream([T("t1"), X("x1"), T("t2"), U("u1")]),
      makeReasoningStream([T("t3"), U("u2")]),
      makeTextStream(["done"]),
    );
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    expect(contents(bodies[2]!, "assistant")).toEqual([
      [sentT("t1"), X("x1"), sentT("t2"), U("u1")],
      [sentT("t3"), U("u2")],
    ]);
  });

  it("E5 도구 실행·onChunk·최종 답은 생각 블록만 뺀 같은 스트림과 같다", async () => {
    const run = async (blocks: Parameters<typeof makeReasoningStream>[0]) => {
      queue(makeReasoningStream(blocks), makeTextStream(["done"]));
      const chunks: string[] = [];
      const result = await makeExecutor({ toolRegistry: registry }).execute(baseInput({ onChunk: (t) => chunks.push(t) }));
      return { ran, chunks, text: result.assistantText };
    };
    const withThinking = await run(reproduced);
    expect(withThinking.ran).toEqual([{ name: "bash", input: { cmd: "u1" } }]);
    expect(withThinking).toEqual(await run(reproduced.filter((b) => b.type !== "thinking")));
  });

  it.each([
    ["baseUrl 없음", {}],
    ["baseUrl 있음", { providerId: "acme", baseUrl: "https://acme.example/anthropic" }],
  ])("E6 생각 없는 응답은 합친 글 하나 뒤에 도구 — %s", async (_name, options) => {
    queue(makeReasoningStream([X("x1"), U("u1"), X("x2"), U("u2")]), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: registry, ...options }).execute(baseInput());
    expect(contents(bodies[1]!, "assistant")).toEqual([[X("x1x2"), U("u1"), U("u2")]]);
  });

  it("E7 빈 글 블록은 싣지 않고 나머지는 받은 순서다", async () => {
    queue(makeReasoningStream([T("t1"), X(""), U("u1")]), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    expect(contents(bodies[1]!, "assistant")).toEqual([[sentT("t1"), U("u1")]]);

    queue(makeReasoningStream([T("t1"), X("x1"), T("t2"), X(""), U("u1")]), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    expect(contents(bodies[1]!, "assistant")).toEqual([[sentT("t1"), X("x1"), sentT("t2"), U("u1")]]);
  });

  it.each([
    ["E8 객체가 아닌 인자", [T("t1"), X("x1"), { ...U("u1"), rawJson: "[1]" }], [sentT("t1"), X("x1")]],
    ["E9 깨진 인자", [T("t1"), { ...U("u1"), rawJson: '{"cmd":' }], [sentT("t1")]],
  ])("%s 는 실행하지 않고, 되돌려 보내는 input 은 {} 이며 inputError 키가 없다", async (_name, blocks, before) => {
    queue(makeReasoningStream(blocks), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: registry }).execute(baseInput());
    expect(ran).toEqual([]);
    const [content] = contents(bodies[1]!, "assistant");
    expect(content).toEqual([...before, { type: "tool_use", id: "u1", name: "bash", input: {} }]);
    expect("inputError" in content!.at(-1)!).toBe(false);
    const result = contents(bodies[1]!, "user").at(-1)!.find((b) => b["type"] === "tool_result")!;
    expect(result["tool_use_id"]).toBe("u1");
    expect(result["content"]).not.toBe("tool-ok");
  });
});

describe("AnthropicAttemptExecutor — 업체 라벨 관측성 (T-149 O1)", () => {
  beforeEach(() => {
    mockStream.mockReset();
  });

  async function* noUsageStream() {
    yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
    yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } };
    yield { type: "content_block_stop", index: 0 };
    yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: {} };
  }

  it("O1 providerId minimax, usage 없는 응답 → minimax.executor.usage-missing (anthropic 이벤트 없음)", async () => {
    mockStream.mockReturnValueOnce(noUsageStream());
    const logger = new InMemoryStructuredLogger();
    await makeExecutor({ providerId: "minimax", baseUrl: "https://api.minimax.io/anthropic", logger }).execute(
      baseInput(),
    );
    const names = logger.snapshot().map((e) => e.event);
    expect(names.filter((n) => n === "minimax.executor.usage-missing")).toHaveLength(1);
    expect(names).not.toContain("anthropic.executor.usage-missing");
  });

  it("O1 providerId anthropic 은 anthropic.executor.usage-missing 그대로", async () => {
    mockStream.mockReturnValueOnce(noUsageStream());
    const logger = new InMemoryStructuredLogger();
    await makeExecutor({ providerId: "anthropic", logger }).execute(baseInput());
    expect(logger.snapshot().filter((e) => e.event === "anthropic.executor.usage-missing")).toHaveLength(1);
  });
});

describe("호출별 사용량 로그 provider.usage (T-2152)", () => {
  beforeEach(() => {
    mockStream.mockReset();
  });

  type Usage = Record<string, unknown>;

  /** One model call: `start` is the `message_start` usage (absent: none reported), ending in text or a tool call. */
  async function* callStream(start: Usage | undefined, opts: { tool?: boolean; output?: number; fail?: boolean } = {}) {
    if (start) yield { type: "message_start", message: { usage: { output_tokens: 0, ...start } } } as never;
    if (opts.fail) throw new Error("boom");
    const output = opts.output ?? 5;
    if (opts.tool) {
      yield { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu1", name: "echo", input: {} } } as never;
      yield { type: "content_block_stop", index: 0 } as never;
    } else {
      yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as never;
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } as never;
      yield { type: "content_block_stop", index: 0 } as never;
    }
    yield {
      type: "message_delta",
      delta: { stop_reason: opts.tool ? "tool_use" : "end_turn", stop_sequence: null },
      usage: start ? { output_tokens: output } : {},
    } as never;
  }

  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "echoes input", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async () => "echoed",
  };

  const lines = (logger: InMemoryStructuredLogger) =>
    logger
      .snapshot()
      .filter((e) => e.event === "provider.usage")
      .map(({ at: _at, event: _event, ...rest }) => rest);

  const full = {
    input_tokens: 11,
    cache_read_input_tokens: 22,
    cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 70 },
  };

  it("호출 하나에 info 한 줄, 토큰 수만 wire 이름으로 싣는다", async () => {
    mockStream.mockReturnValueOnce(callStream(full, { output: 44 }));
    const logger = new InMemoryStructuredLogger();
    await makeExecutor({ logger }).execute(baseInput());
    expect(lines(logger)).toStrictEqual([
      {
        level: "info",
        runId: "r1",
        attempt: 1,
        call: 1,
        provider: "anthropic",
        model: "claude-sonnet-5",
        input_tokens: 11,
        output_tokens: 44,
        cache_read_input_tokens: 22,
        cache_creation_input_tokens: 100,
        ephemeral_5m_input_tokens: 30,
        ephemeral_1h_input_tokens: 70,
      },
    ]);
  });

  it("업체가 주지 않은 칸은 키가 없고 0 은 0 이다", async () => {
    mockStream
      .mockReturnValueOnce(callStream({ input_tokens: 11 }))
      .mockReturnValueOnce(callStream({ input_tokens: 11, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }));
    const logger = new InMemoryStructuredLogger();
    const executor = makeExecutor({ logger });
    await executor.execute(baseInput());
    await executor.execute(baseInput());
    const [bare, zero] = lines(logger);
    expect(Object.keys(bare!).filter((k) => k.startsWith("cache_") || k.startsWith("ephemeral_"))).toEqual([]);
    expect(zero).toMatchObject({ cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  });

  it("호출마다 그 호출의 값과 순번을 싣고, 순번은 execute 마다 1 부터다", async () => {
    mockStream
      .mockReturnValueOnce(callStream({ input_tokens: 1 }, { tool: true }))
      .mockReturnValueOnce(callStream({ input_tokens: 2 }))
      .mockReturnValueOnce(callStream({ input_tokens: 3 }));
    const logger = new InMemoryStructuredLogger();
    const executor = makeExecutor({ logger, toolRegistry: registry });
    await executor.execute(baseInput());
    await executor.execute(baseInput({ runId: "r2", attempt: 2 }));
    expect(lines(logger).map((l) => [l.runId, l.attempt, l.call, l.input_tokens])).toEqual([
      ["r1", 1, 1, 1],
      ["r1", 1, 2, 2],
      ["r2", 2, 1, 3],
    ]);
  });

  it("겹쳐 도는 두 execute 의 순번은 서로 섞이지 않는다", async () => {
    mockStream.mockImplementation((params: { messages: unknown[] }) =>
      callStream({ input_tokens: 1 }, { tool: params.messages.length === 1 }),
    );
    const logger = new InMemoryStructuredLogger();
    const executor = makeExecutor({ logger, toolRegistry: registry });
    await Promise.all([executor.execute(baseInput()), executor.execute(baseInput({ runId: "r2" }))]);
    for (const runId of ["r1", "r2"]) {
      expect(lines(logger).filter((l) => l.runId === runId).map((l) => l.call)).toEqual([1, 2]);
    }
  });

  it("usage 없는 호출은 줄이 없지만 순번에는 센다", async () => {
    mockStream
      .mockReturnValueOnce(callStream(undefined, { tool: true }))
      .mockReturnValueOnce(callStream({ input_tokens: 2 }));
    const logger = new InMemoryStructuredLogger();
    await makeExecutor({ logger, toolRegistry: registry }).execute(baseInput());
    expect(lines(logger).map((l) => l.call)).toEqual([2]);
  });

  it("중간에 실패한 호출은 줄이 없다", async () => {
    mockStream
      .mockReturnValueOnce(callStream({ input_tokens: 1 }, { tool: true }))
      .mockReturnValueOnce(callStream({ input_tokens: 2 }, { fail: true }));
    const logger = new InMemoryStructuredLogger();
    await expect(makeExecutor({ logger, toolRegistry: registry }).execute(baseInput())).rejects.toThrow("boom");
    expect(lines(logger).map((l) => l.input_tokens)).toEqual([1]);
  });

  it("같은 wire 의 다른 업체는 provider 칸으로 가른다", async () => {
    mockStream.mockReturnValueOnce(callStream({ input_tokens: 1 }));
    const logger = new InMemoryStructuredLogger();
    await makeExecutor({ logger, providerId: "minimax", baseUrl: "https://api.minimax.io/anthropic" }).execute(baseInput());
    expect(lines(logger).map((l) => l.provider)).toEqual(["minimax"]);
  });
});
