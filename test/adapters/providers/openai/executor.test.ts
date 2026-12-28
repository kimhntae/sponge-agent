import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { OpenAIAttemptExecutor } from "../../../../src/adapters/providers/openai/executor.js";
import { ContextOverflowError } from "../../../../src/contracts/compaction/context-overflow.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { makeTextStream, makeToolCallStream } from "../../../fixtures/mock-openai-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { recordToolCallbacks } from "../../../helpers/tool-callback-recorder.js";
import OpenAI from "openai";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";
import { CredentialMonitor } from "../../../../src/app/security/credential-monitor.js";

// ---------------------------------------------------------------------------
// Mock openai
// ---------------------------------------------------------------------------
const mockCreate = vi.fn();

vi.mock("openai", () => ({
  default: vi.fn().mockImplementation(function () { return {
    chat: { completions: { create: mockCreate } },
  }; }),
}));

function baseInput(overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "openai",
    model: "gpt-4o",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

function makeExecutor(overrides: Partial<ConstructorParameters<typeof OpenAIAttemptExecutor>[0]> = {}) {
  return new OpenAIAttemptExecutor({
    apiKey: "sk-test",
    model: "gpt-4o",
    toolPolicy: allowAllPolicy(),
    ...overrides,
  });
}

describe("OpenAIAttemptExecutor", () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });

  it("stop 시 누적 텍스트와 함께 done:true 반환", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["Hello", " world"]));
    const executor = makeExecutor();
    const tools = recordToolCallbacks();
    const result = await executor.execute(baseInput(tools.callbacks));
    expect(result.assistantText).toBe("Hello world");
    expect(tools.calls).toHaveLength(0);
  });

  it("각 text delta에 onChunk 호출", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["chunk1", "chunk2", "chunk3"]));
    const chunks: string[] = [];
    const executor = makeExecutor();
    await executor.execute({ ...baseInput(), onChunk: (t) => chunks.push(t) });
    expect(chunks).toEqual(["chunk1", "chunk2", "chunk3"]);
  });

  it("tool_calls 실행 후 LLM으로 반복", async () => {
    const toolResults: Array<{ name: string; input: unknown }> = [];
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("echo", "echoes input", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async (name, input) => {
        toolResults.push({ name, input });
        return "echoed result";
      },
    };

    mockCreate
      .mockResolvedValueOnce(makeToolCallStream([{ id: "call_1", name: "echo", input: { msg: "hi" } }]))
      .mockResolvedValueOnce(makeTextStream(["Done with echoed result"]));

    const executor = makeExecutor({ toolRegistry: registry });
    const tools = recordToolCallbacks();
    const result = await executor.execute(baseInput(tools.callbacks));

    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toMatchObject({ name: "echo", input: { msg: "hi" } });
    expect(tools.calls).toHaveLength(1);
    expect(tools.calls[0]).toMatchObject({ name: "echo", result: "echoed result" });
    expect(result.assistantText).toContain("Done");
  });

  it("context_length_exceeded 시 ContextOverflowError throw", async () => {
    const overflowError = Object.assign(
      new Error("context_length_exceeded: This model's maximum context length exceeded"),
      { status: 400 },
    );
    mockCreate.mockRejectedValueOnce(overflowError);

    const executor = makeExecutor();
    await expect(executor.execute(baseInput()))
      .rejects.toMatchObject({ name: "ContextOverflowError" });
  });

  it("abortSignal이 이미 aborted 상태 → AbortError throw", async () => {
    const ac = new AbortController();
    ac.abort();
    const executor = makeExecutor();
    await expect(executor.execute({ ...baseInput(), abortSignal: ac.signal }))
      .rejects.toThrow(/AbortError|aborted/i);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("도구 호출 시 registry 없으면 [No tool registry] 반환", async () => {
    mockCreate
      .mockResolvedValueOnce(makeToolCallStream([{ id: "call_1", name: "bash", input: { cmd: "ls" } }]))
      .mockResolvedValueOnce(makeTextStream(["ok"]));

    const executor = makeExecutor(); // no toolRegistry
    const tools = recordToolCallbacks();
    await executor.execute(baseInput(tools.callbacks));
    expect(tools.calls[0]!.result).toContain("No tool registry");
  });

  it("EX-1 (T-1224) 보낸 메시지는 [...history, user(turn)] 그대로 — 셋", async () => {
    const capturedMessages: Array<{ role: string; content: unknown }> = [];
    mockCreate.mockImplementation(async (params: { messages: Array<{ role: string; content: unknown }> }) => {
      capturedMessages.push(...params.messages);
      return makeTextStream(["ok"]);
    });

    await makeExecutor().execute(baseInput({
      history: [
        { role: "user", content: "prior user message" },
        { role: "assistant", content: "prior assistant reply" },
      ],
      turn: "T",
    }));

    expect(capturedMessages.filter((m) => m.role !== "system")).toEqual([
      { role: "user", content: "prior user message" },
      { role: "assistant", content: "prior assistant reply" },
      { role: "user", content: "T" },
    ]);
  });

  it("EX-2 (T-1224) history 끝이 turn 과 같은 글자의 user 줄이어도 turn 을 붙인다", async () => {
    const capturedMessages: Array<{ role: string; content: unknown }> = [];
    mockCreate.mockImplementation(async (params: { messages: Array<{ role: string; content: unknown }> }) => {
      capturedMessages.push(...params.messages);
      return makeTextStream(["ok"]);
    });
    await makeExecutor().execute(baseInput({ history: [{ role: "user", content: "T" }], turn: "T" }));
    expect(capturedMessages.filter((m) => m.role !== "system")).toEqual([
      { role: "user", content: "T" },
      { role: "user", content: "T" },
    ]);
  });

  it("stream에 usage 포함 시 usageAggregator.record() 호출", async () => {
    mockCreate.mockResolvedValueOnce(
      makeTextStream(["hello"], { prompt_tokens: 10, completion_tokens: 5 }),
    );

    const recordCalls: unknown[] = [];
    const usageAggregator = {
      record: (entry: unknown) => { recordCalls.push(entry); },
      // TTFT 싱크 — 스트리밍 첫 델타에서 호출된다(2026-08-23). 대역이 이걸 빠뜨리면
      // 델타 콜백 안에서 터져 스트리밍 자체가 끊긴다.
      recordTtft: () => {},
    };

    const executor = makeExecutor({ usageAggregator: usageAggregator as never });
    await executor.execute(baseInput());

    expect(recordCalls).toHaveLength(1);
    expect(recordCalls[0]).toMatchObject({ inputTokens: 10, outputTokens: 5 });
  });

  it("tool 실행 에러 gracefully 처리 — 에러 문자열 반환 후 계속", async () => {
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("crash", "", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: async () => { throw new Error("boom"); },
    };

    mockCreate
      .mockResolvedValueOnce(makeToolCallStream([{ id: "call_1", name: "crash", input: {} }]))
      .mockResolvedValueOnce(makeTextStream(["handled the error"]));

    const executor = makeExecutor({ toolRegistry: registry });
    const tools = recordToolCallbacks();
    const result = await executor.execute(baseInput(tools.callbacks));
    expect(tools.calls[0]!.result).toContain("Tool execution error");
    expect(result.assistantText).toBe("handled the error");
  });

  it("제공 시 system 프롬프트를 첫 번째 메시지로 포함", async () => {
    const capturedMessages: unknown[] = [];
    mockCreate.mockImplementation(async (params: { messages: unknown[] }) => {
      capturedMessages.push(...params.messages);
      return makeTextStream(["ok"]);
    });

    const executor = makeExecutor();
    await executor.execute(baseInput({ systemContext: { stable: "You are a helpful assistant." } }));

    const first = capturedMessages[0] as { role: string; content: string };
    expect(first.role).toBe("system");
    expect(first.content).toBe("You are a helpful assistant.");
  });

  it("ContextOverflowError의 name", () => {
    const err = new ContextOverflowError("too long");
    expect(err.name).toBe("ContextOverflowError");
  });
});

// T-085 — 입력 0 이어도 출력이 보고되면 usage 가 실행 결과에 실린다. 두 반환 경로(도구 호출 없음·있음)가 같은 규칙이다.
describe("OpenAIAttemptExecutor — 입력 0 인 턴의 usage", () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });

  const echoRegistry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async () => "ok",
  };

  it("O1: 도구 호출 없이 끝나는 턴 — prompt_tokens 0, completion_tokens > 0 이면 출력이 보존된다", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["hi"], { prompt_tokens: 0, completion_tokens: 5 }));
    const result = await makeExecutor().execute(baseInput());
    expect(result.usage).toMatchObject({ inputTokens: 0, outputTokens: 5 });
  });

  it("O2: 도구 호출 경로도 같은 규칙이다 — 첫 턴 usage 가 결과에 남는다", async () => {
    mockCreate
      .mockResolvedValueOnce(makeToolCallStream([{ id: "call_1", name: "echo", input: {} }], { prompt_tokens: 0, completion_tokens: 5 }))
      .mockResolvedValueOnce(makeTextStream(["done"]));
    const result = await makeExecutor({ toolRegistry: echoRegistry }).execute(baseInput());
    expect(result.usage).toMatchObject({ inputTokens: 0, outputTokens: 5 });
  });

  it("O3: usage 가 없거나 전부 0 이면 usage 는 undefined", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["hi"]));
    expect((await makeExecutor().execute(baseInput())).usage).toBeUndefined();

    mockCreate.mockResolvedValueOnce(makeTextStream(["hi"], { prompt_tokens: 0, completion_tokens: 0 }));
    expect((await makeExecutor().execute(baseInput())).usage).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// provider-layer T-130 — providerId / baseUrl options (C-17, C-18)
// ---------------------------------------------------------------------------
describe("OpenAIAttemptExecutor — providerId·baseUrl 옵션 (T-130)", () => {
  beforeEach(() => {
    mockCreate.mockReset();
    vi.mocked(OpenAI).mockClear();
  });

  function ttftProviders(logger: InMemoryStructuredLogger): unknown[] {
    return logger.snapshot().filter((e) => e.event === "provider.ttft").map((e) => (e as { provider?: unknown; data?: { provider?: unknown } }).data?.provider ?? (e as { provider?: unknown }).provider);
  }

  it("C-17 providerId openai, baseUrl 없음 → SDK 에 baseURL 없음, 라벨 openai", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["hi"]));
    const logger = new InMemoryStructuredLogger();
    const executor = makeExecutor({ providerId: "openai", logger });
    await executor.execute(baseInput());
    const arg = vi.mocked(OpenAI).mock.calls[0]![0] as { baseURL?: string };
    expect(arg.baseURL).toBeUndefined();
    expect(ttftProviders(logger)).toEqual(["openai"]);
  });

  it("C-18 providerId acme + baseUrl → SDK baseURL, 라벨 acme, overflow 판정은 openai 문자열 그대로", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["hi"]));
    const logger = new InMemoryStructuredLogger();
    const executor = makeExecutor({ providerId: "acme", baseUrl: "https://x.test/v1", logger });
    await executor.execute(baseInput());
    const arg = vi.mocked(OpenAI).mock.calls[0]![0] as { baseURL?: string };
    expect(arg.baseURL).toBe("https://x.test/v1");
    expect(ttftProviders(logger)).toEqual(["acme"]);

    mockCreate.mockRejectedValueOnce(
      Object.assign(new Error("context_length_exceeded: This model's maximum context length exceeded"), { status: 400 }),
    );
    await expect(executor.execute(baseInput())).rejects.toMatchObject({ name: "ContextOverflowError" });
  });
});

// ---------------------------------------------------------------------------
// T-137 — reasoning_content round trip (D5) and log labels (D10)
// ---------------------------------------------------------------------------
type FakeChunk = Record<string, unknown>;

/** A stream whose deltas are written out by hand, so a compatible server's extra fields can be faked. */
async function* chunksOf(deltas: Array<Record<string, unknown>>, finish: string): AsyncIterable<FakeChunk> {
  for (const delta of deltas) {
    yield {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 0,
      model: "deepseek-reasoner",
      choices: [{ index: 0, delta, finish_reason: null, logprobs: null }],
    };
  }
  yield {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "deepseek-reasoner",
    choices: [{ index: 0, delta: {}, finish_reason: finish, logprobs: null }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  };
}

type Captured = {
  model?: string;
  max_tokens?: number;
  stream_options?: unknown;
  messages: Array<Record<string, unknown>>;
};

describe("OpenAIAttemptExecutor — reasoning_content 되돌려 보내기 (T-137 X1~X6)", () => {
  const REASONING = ["먼저 ", "도구를 ", "불러야 한다"];
  const REASONING_ALL = REASONING.join("");
  const echoRegistry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async () => "ok",
  };
  let requests: Captured[];

  function queue(...streams: Array<AsyncIterable<unknown>>): void {
    requests = [];
    const rest = [...streams];
    mockCreate.mockImplementation(async (params: Captured) => {
      requests.push(structuredClone(params));
      return rest.shift();
    });
  }

  const toolDeltas = [
    { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "echo", arguments: "" } }] },
    { tool_calls: [{ index: 0, function: { arguments: "{}" } }] },
  ];

  beforeEach(() => {
    mockCreate.mockReset();
  });

  it("X1 reasoning_content 조각 + 도구 호출 → 두 번째 요청의 assistant 메시지에 이어 붙인 전체가 실린다", async () => {
    queue(
      chunksOf([...REASONING.map((r) => ({ reasoning_content: r })), ...toolDeltas], "tool_calls"),
      makeTextStream(["done"]),
    );
    await makeExecutor({ toolRegistry: echoRegistry }).execute(baseInput({ model: "deepseek-reasoner" }));
    expect(requests).toHaveLength(2);
    const assistant = requests[1]!.messages.find((m) => m["role"] === "assistant")!;
    expect(assistant["reasoning_content"]).toBe(REASONING_ALL);
    expect(assistant["tool_calls"]).toHaveLength(1);
  });

  it("X2 reasoning_content 가 없는 스트림 → 두 번째 요청의 assistant 메시지에 그 키가 없다", async () => {
    queue(makeToolCallStream([{ id: "call_1", name: "echo", input: {} }]), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: echoRegistry }).execute(baseInput());
    const assistant = requests[1]!.messages.find((m) => m["role"] === "assistant")!;
    expect("reasoning_content" in assistant).toBe(false);
    expect(assistant).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "echo", arguments: "{}" } }],
    });
    expect(requests[1]!.messages.map((m) => m["role"])).toEqual(["user", "assistant", "tool"]);
  });

  it("X2b 빈 reasoning_content 조각만 오면 받지 않은 것과 같다", async () => {
    queue(chunksOf([{ reasoning_content: "" }, ...toolDeltas], "tool_calls"), makeTextStream(["done"]));
    await makeExecutor({ toolRegistry: echoRegistry }).execute(baseInput());
    const assistant = requests[1]!.messages.find((m) => m["role"] === "assistant")!;
    expect("reasoning_content" in assistant).toBe(false);
  });

  it("X3 사용자에게 가는 텍스트 이벤트와 최종 응답에 추론 문자열이 없다", async () => {
    queue(
      chunksOf([...REASONING.map((r) => ({ reasoning_content: r })), { content: "답" }, ...toolDeltas], "tool_calls"),
      makeTextStream(["끝"]),
    );
    const chunks: string[] = [];
    const result = await makeExecutor({ toolRegistry: echoRegistry }).execute({
      ...baseInput({ model: "deepseek-reasoner" }),
      onChunk: (t) => chunks.push(t),
    });
    expect(chunks.join("")).not.toContain("도구를");
    expect(result.assistantText).toBe("답\n\n끝");
    expect(JSON.stringify(result)).not.toContain("도구를");
  });

  it("X4 실행 결과(도구 호출 기록 포함)에 reasoning_content 칸도 추론 문자열도 없다", async () => {
    queue(chunksOf([...REASONING.map((r) => ({ reasoning_content: r })), ...toolDeltas], "tool_calls"), makeTextStream(["x"]));
    const result = await makeExecutor({ toolRegistry: echoRegistry }).execute(baseInput());
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("reasoning_content");
    expect(serialized).not.toContain(REASONING_ALL);
  });

  it("X5 추론만 오고 도구 호출 없이 끝난 턴 → 요청은 한 번이고 출력에 추론이 없다", async () => {
    queue(chunksOf([{ reasoning_content: "생각" }, { content: "답" }], "stop"));
    const chunks: string[] = [];
    const result = await makeExecutor().execute({ ...baseInput(), onChunk: (t) => chunks.push(t) });
    expect(requests).toHaveLength(1);
    expect(result.assistantText).toBe("답");
    expect(chunks).toEqual(["답"]);
  });

  it("X6 요청 본문의 max_tokens·stream_options·model", async () => {
    queue(makeTextStream(["hi"]));
    await makeExecutor().execute(baseInput());
    expect(requests[0]).toMatchObject({
      model: "gpt-4o",
      max_tokens: 4096,
      stream_options: { include_usage: true },
    });
  });
});

describe("OpenAIAttemptExecutor — 업체 라벨과 빈 model (T-137 X7~X9)", () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });


  // X7/X8 as designed (`groq.executor.usage-missing`) cannot hold: the openai executor does not pass
  // `warnOnMissingUsage` to the run loop (same on main), so it emits no usage-missing event at all.
  // What does carry the vendor label today is the per-run provider label (ttft); the component stays the family.
  it("X7·X8(관측 가능한 부분) groq 로 만든 executor 의 실행 이벤트는 업체 id 로 찍히고 component 는 계열 이름이다", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["hi"]));
    const logger = new InMemoryStructuredLogger();
    const executor = makeExecutor({ providerId: "groq", logger: logger.child({ component: "openai" }) });
    await executor.execute(baseInput({ provider: "groq", model: "llama-3.3-70b-versatile" }));
    const ttft = logger.snapshot().find((e) => e.event === "provider.ttft");
    expect(ttft).toBeDefined();
    expect(ttft?.["provider"] ?? (ttft?.["data"] as { provider?: unknown } | undefined)?.provider).toBe("groq");
    expect(ttft?.["component"]).toBe("openai");
  });

  it("X9 model 이 빈 문자열이면 요청 본문의 model 은 executor 의 기본 모델이다", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["hi"]));
    await makeExecutor({ model: "deepseek-chat" }).execute(baseInput({ model: "" }));
    expect((mockCreate.mock.calls[0]![0] as { model: string }).model).toBe("deepseek-chat");
  });
});

describe("T-138 L18 모델 없는 시도", () => {
  beforeEach(() => mockCreate.mockReset());

  it("T-138 L18 executor 모델도 요청 모델도 없으면 HTTP 요청 0건 · provider id 와 모델 이름이 필요하다는 오류", async () => {
    const executor = makeExecutor({ providerId: "ollama", model: undefined });
    await expect(executor.execute(baseInput({ model: "" }))).rejects.toThrow(/ollama.*model name/);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("T-138 L18 요청에 모델이 있으면 그 이름이 model 로 나간다", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["ok"]));
    const executor = makeExecutor({ providerId: "ollama", model: undefined });
    await executor.execute(baseInput({ model: "llama3.1" }));
    expect(mockCreate.mock.calls[0]![0]).toMatchObject({ model: "llama3.1" });
  });
});

describe("OpenAIAttemptExecutor — 조각에 걸친 키 (T-2285)", () => {
  /** 지어낸 키. 조각을 이어 만든다. */
  const KEY = "AKIA" + "Z7Q4".repeat(4);

  beforeEach(() => {
    mockCreate.mockReset();
  });

  it("E1 네 글자씩 온 키에서 실행이 멈추고 키 전체는 나가지 않는다", async () => {
    mockCreate.mockResolvedValueOnce(makeTextStream(["key=", ...KEY.match(/.{4}/g)!, " 끝"]));
    const sent: string[] = [];
    await expect(
      makeExecutor({ credentialMonitor: new CredentialMonitor() }).execute(baseInput({ onChunk: (text) => sent.push(text) })),
    ).rejects.toMatchObject({ name: "CredentialDetectedError", patternName: "aws_access_key" });
    expect(sent.join("")).toBe(`key=${KEY.slice(0, 16)}`);
  });

  it("S2 앞 시도의 끝과 다음 시도의 처음은 이어 보지 않는다", async () => {
    mockCreate
      .mockResolvedValueOnce(makeTextStream([KEY.slice(0, 10)]))
      .mockResolvedValueOnce(makeTextStream([KEY.slice(10)]));
    const executor = makeExecutor({ credentialMonitor: new CredentialMonitor() });
    expect((await executor.execute(baseInput())).assistantText).toBe(KEY.slice(0, 10));
    expect((await executor.execute(baseInput())).assistantText).toBe(KEY.slice(10));
  });
});
