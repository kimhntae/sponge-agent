import { describe, it, expect, vi, beforeEach } from "vitest";
import { turnWithProjectContext } from "../../../../src/adapters/providers/_common/project-context-turn.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import { GEMINI_API_VERSION } from "../../../../src/adapters/providers/gemini/api-version.js";
import { makeTextStream, makeFunctionCallStream } from "../../../fixtures/mock-gemini-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { recordToolCallbacks } from "../../../helpers/tool-callback-recorder.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { ContextOverflowError } from "../../../../src/contracts/compaction/context-overflow.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { COMPACTION_CHAR_WINDOW, CompactionManager } from "../../../../src/app/compaction/compaction-manager.js";
import type { ContextEntry } from "../../../../src/core/compaction/types.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// ---------------------------------------------------------------------------
// Mock @google/generative-ai
// ---------------------------------------------------------------------------

// 대화 상태를 executor가 소유하므로 대역화 지점은 `generateContentStream` 한 곳이다.
// 이 경계 덕분에 **요청 바디의 role이 인자로 검증된다** — SDK가 role을 만들던 시절엔
// 그 변환이 대역 뒤에서 일어나 테스트가 닿지 못했고, 그래서 `role:"function"` 400이
// 스모크 테스트까지 살아남았다.
type GeminiRequest = {
  contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  tools?: unknown;
};
const mockGenerateContentStream = vi.fn();
const mockGetGenerativeModel = vi.fn(() => ({
  generateContentStream: mockGenerateContentStream,
}));

/** n번째(0-based) 모델 호출에 실제로 보낸 요청. */
function requestAt(n: number): GeminiRequest {
  return mockGenerateContentStream.mock.calls[n]![0] as GeminiRequest;
}

vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: vi.fn().mockImplementation(function () { return {
    getGenerativeModel: mockGetGenerativeModel,
  }; }),
}));

function baseInput(overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "gemini",
    model: "gemini-2.0-flash",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

function makeExecutor(overrides: Partial<ConstructorParameters<typeof GeminiAttemptExecutor>[0]> = {}) {
  return new GeminiAttemptExecutor({
    apiKey: "test-api-key",
    model: "gemini-2.0-flash",
    toolPolicy: allowAllPolicy(),
    ...overrides,
  });
}

describe("GeminiAttemptExecutor", () => {
  beforeEach(() => {
    mockGenerateContentStream.mockReset();
    mockGetGenerativeModel.mockReset();
    mockGetGenerativeModel.mockReturnValue({ generateContentStream: mockGenerateContentStream });
  });

  const streamOptionsAt = (n: number) => mockGenerateContentStream.mock.calls[n]![1] as Record<string, unknown>;

  it("T-1553 G-U3 baseUrl 이 없으면 요청별 옵션에 baseUrl 키가 없고 apiVersion 은 공용 상수, signal 은 실행의 것", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(makeTextStream(["hi"]));
    const input = baseInput();
    await makeExecutor().execute(input);
    const options = streamOptionsAt(0);
    expect("baseUrl" in options).toBe(false);
    expect(options["apiVersion"]).toBe(GEMINI_API_VERSION);
    expect(options["signal"]).toBe(input.abortSignal);
  });

  it("T-1553 G-U4 baseUrl 을 주면 도구 턴의 후속 요청까지 모든 호출에 baseUrl·apiVersion·signal 이 실린다", async () => {
    const toolRegistry = {
      listTools: vi.fn().mockResolvedValue([defineTool("read_file", "reads a file", Type.Unknown(), TEST_TOOL_SECURITY)]),
      executeTool: vi.fn().mockResolvedValue("x"),
    };
    mockGenerateContentStream
      .mockResolvedValueOnce(makeFunctionCallStream([{ name: "read_file", args: { path: "a" } }]))
      .mockResolvedValueOnce(makeTextStream(["Done"]));
    const input = baseInput();
    await makeExecutor({ baseUrl: "http://127.0.0.1:9/gw", toolRegistry: toolRegistry as never }).execute(input);
    expect(mockGenerateContentStream).toHaveBeenCalledTimes(2);
    for (const n of [0, 1]) {
      expect(streamOptionsAt(n)).toMatchObject({ baseUrl: "http://127.0.0.1:9/gw", apiVersion: GEMINI_API_VERSION });
      expect(streamOptionsAt(n)["signal"]).toBe(input.abortSignal);
    }
  });

  it.each([[undefined], ["http://127.0.0.1:9/gw"]])("T-1553 G-U5 getGenerativeModel 은 baseUrl=%s 여도 인자 하나로 불린다", async (baseUrl) => {
    mockGenerateContentStream.mockResolvedValueOnce(makeTextStream(["hi"]));
    await makeExecutor(baseUrl !== undefined ? { baseUrl } : {}).execute(baseInput());
    expect(mockGetGenerativeModel.mock.calls[0]).toHaveLength(1);
  });

  it("T-1553 G-U6 스트림 도중 abort 하면 AbortError 로 끝난다", async () => {
    const ac = new AbortController();
    mockGenerateContentStream.mockResolvedValueOnce({
      stream: (async function* () {
        yield { text: () => "a", functionCalls: () => undefined };
        ac.abort();
        yield { text: () => "b", functionCalls: () => undefined };
      })(),
      response: Promise.resolve({}),
    });
    await expect(makeExecutor().execute({ ...baseInput(), abortSignal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("D18 컨텍스트 초과 문구로 실패하면 정본 ContextOverflowError, 다른 오류는 그대로", async () => {
    mockGenerateContentStream.mockRejectedValueOnce(new Error("The input token count exceeds the maximum number of tokens allowed"));
    const overflow = await Promise.resolve(makeExecutor().execute(baseInput())).catch((e: unknown) => e);
    expect(overflow).toBeInstanceOf(ContextOverflowError);

    const other = new Error("quota exceeded");
    mockGenerateContentStream.mockRejectedValueOnce(other);
    await expect(makeExecutor().execute(baseInput())).rejects.toBe(other);
  });

  // T-1517 C5 — the real executor wraps the SDK error and the real CompactionManager retries on that type. The Gemini
  // wording is not in the shared list, so this chain broke when compaction re-scanned the message instead of the type.
  // The server text is the documented INVALID_ARGUMENT wording, not observed with a live key.
  it("T-1517 C5 Gemini 초과 오류 → provider 가 감싸고 압축 관리자가 줄여 재시도해 성공한다", async () => {
    const sdkError = Object.assign(
      new Error(
        "[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com: [400 Bad Request] " +
          "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
      ),
      { status: 400, statusText: "Bad Request" },
    );
    mockGenerateContentStream
      .mockRejectedValueOnce(sdkError)
      .mockResolvedValueOnce(makeTextStream(["recovered"]));

    const entries: ContextEntry[] = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `message ${i}: ${"x".repeat(Math.ceil(COMPACTION_CHAR_WINDOW / 20))}`,
    }));
    const executor = makeExecutor();
    const result = await new CompactionManager().runWithCompaction(
      { sessionId: "s1", sessionKey: normalizeStoreSessionKey("project:main:test") },
      () => entries,
      async (messages) => executor.execute(baseInput({
        history: messages.map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
        })),
      })),
    );

    expect(result.assistantText).toBe("recovered");
    expect(mockGenerateContentStream).toHaveBeenCalledTimes(2);
    expect(requestAt(1).contents.length).toBeLessThan(requestAt(0).contents.length);
  });

  it("누적 텍스트와 함께 done:true 반환", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(makeTextStream(["Hello", " world"]));
    const executor = makeExecutor();
    const tools = recordToolCallbacks();
    const result = await executor.execute(baseInput(tools.callbacks));
    expect(result.assistantText).toBe("Hello world");
    expect(tools.calls).toHaveLength(0);
  });

  it("각 텍스트 청크에 onChunk 호출", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(makeTextStream(["chunk1", "chunk2"]));
    const chunks: string[] = [];
    const executor = makeExecutor();
    await executor.execute({ ...baseInput(), onChunk: (t) => chunks.push(t) });
    expect(chunks).toEqual(["chunk1", "chunk2"]);
  });

  it("usageAggregator 제공 시 usage 기록", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(makeTextStream(["hi"], 100, 50));
    const usageAggregator = {
      record: vi.fn(),
      list: vi.fn(),
      totalTokens: vi.fn(),
      // TTFT 싱크 — 스트리밍 첫 델타에서 호출된다(2026-08-23).
      recordTtft: vi.fn(),
      listTtft: vi.fn(),
    };
    const executor = makeExecutor({ usageAggregator: usageAggregator as never });
    const result = await executor.execute(baseInput());
    expect(usageAggregator.record).toHaveBeenCalledWith(expect.objectContaining({
      inputTokens: 100,
      outputTokens: 50,
      model: "gemini-2.0-flash",
    }));
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 50, model: "gemini-2.0-flash", cacheReadTokens: 0, contextOccupiedTokens: 100 });
  });

  it("usageMetadata 없으면 usage 없음 반환", async () => {
    mockGenerateContentStream.mockResolvedValueOnce({
      stream: (async function* () {
        yield { text: () => "hi", functionCalls: () => undefined };
      })(),
      response: Promise.resolve({ usageMetadata: undefined }),
    });
    const executor = makeExecutor();
    const result = await executor.execute(baseInput());
    expect(result.usage).toBeUndefined();
  });

  it("tool call 실행 후 결과를 다시 공급", async () => {
    const toolResult = "file contents";
    const mockToolRegistry = {
      listTools: vi.fn().mockResolvedValue([defineTool("read_file", "reads a file", Type.Unknown(), TEST_TOOL_SECURITY)]),
      executeTool: vi.fn().mockResolvedValue(toolResult),
    };

    mockGenerateContentStream
      .mockResolvedValueOnce(makeFunctionCallStream([{ name: "read_file", args: { path: "foo.txt" } }]))
      .mockResolvedValueOnce(makeTextStream(["Done"]));

    const executor = makeExecutor({ toolRegistry: mockToolRegistry as never });
    const tools = recordToolCallbacks();
    const result = await executor.execute(baseInput(tools.callbacks));

    expect(mockToolRegistry.executeTool).toHaveBeenCalledWith("read_file", { path: "foo.txt" }, expect.any(AbortSignal));
    expect(tools.calls).toHaveLength(1);
    expect(tools.calls[0]).toMatchObject({ name: "read_file", input: { path: "foo.txt" }, result: toolResult });
    expect(result.assistantText).toBe("Done");

    // tool 결과는 다음 호출의 contents 꼬리에 functionResponse 턴으로 들어가야 한다 —
    // 별도 왕복(그리고 그 응답을 버리는 구식 구현)이 없어야 한다.
    expect(mockGenerateContentStream).toHaveBeenCalledTimes(2);
    const tail = requestAt(1).contents.slice(-1)[0]!;
    expect(tail.parts).toEqual([
      { functionResponse: { name: "read_file", response: { result: toolResult } } },
    ]);
  });

  /**
   * TC-1 (AC-1) — 이 파일의 핵심 회귀 고정.
   *
   * 이전 구현은 `chat.sendMessageStream(parts)`에 Part 배열만 넘겼고, SDK가 그것을
   * `role:"function"` Content로 감쌌다. Google v1beta 서버가 그 role을 거부해
   * `400 Role 'function' is not supported`가 났는데, role 변환이 SDK 대역 **뒤**에서
   * 일어나 어떤 테스트도 이걸 볼 수 없었다. 이제 role이 우리 인자라서 여기서 고정된다.
   */
  it("TC-1: 도구 결과 턴의 role이 'function'이 아니다 (400 회귀 고정)", async () => {
    const mockToolRegistry = {
      listTools: vi.fn().mockResolvedValue([defineTool("bash", "runs", Type.Unknown(), TEST_TOOL_SECURITY)]),
      executeTool: vi.fn().mockResolvedValue("ok"),
    };
    mockGenerateContentStream
      .mockResolvedValueOnce(makeFunctionCallStream([{ name: "bash", args: { command: "ls" } }]))
      .mockResolvedValueOnce(makeTextStream(["done"]));

    await makeExecutor({ toolRegistry: mockToolRegistry as never }).execute(baseInput());

    const roles = requestAt(1).contents.map((c) => c.role);
    expect(roles).not.toContain("function");

    const responseTurn = requestAt(1).contents.find((c) =>
      c.parts.some((p) => "functionResponse" in p),
    );
    expect(responseTurn?.role).toBe("user");
  });

  /**
   * TC-5 — Gemini 3.x functionCall part의 `thoughtSignature`가 다음 요청의 model 턴에
   * 왕복 복원돼야 한다. 없으면 `[400] missing a thought_signature in functionCall parts`.
   * SDK가 `.functionCalls()`·aggregated response에서 이 필드를 스트립하므로 raw chunk parts에서 건진다.
   */
  it("TC-5: functionCall part의 thoughtSignature가 다음 요청 model 턴에 왕복 복원된다 (400 회귀 고정)", async () => {
    const mockToolRegistry = {
      listTools: vi.fn().mockResolvedValue([defineTool("bash", "runs", Type.Unknown(), TEST_TOOL_SECURITY)]),
      executeTool: vi.fn().mockResolvedValue("ok"),
    };
    mockGenerateContentStream
      .mockResolvedValueOnce(
        makeFunctionCallStream([{ name: "bash", args: { command: "ls" } }], {
          parts: [
            { functionCall: { name: "bash", args: { command: "ls" } }, thoughtSignature: "SIG-abc" },
          ],
        }),
      )
      .mockResolvedValueOnce(makeTextStream(["done"]));

    await makeExecutor({ toolRegistry: mockToolRegistry as never }).execute(baseInput());

    const callTurn = requestAt(1).contents.slice(-2)[0]!;
    expect(callTurn.role).toBe("model");
    expect(callTurn.parts[0]).toMatchObject({
      functionCall: { name: "bash", args: { command: "ls" } },
      thoughtSignature: "SIG-abc",
    });
  });

  /** TC-2 (AC-2) — functionResponse 턴은 functionCall 턴 **바로 다음**이어야 한다. */
  it("TC-2: model(functionCall) 다음에 곧바로 user(functionResponse)가 온다", async () => {
    const mockToolRegistry = {
      listTools: vi.fn().mockResolvedValue([defineTool("bash", "runs", Type.Unknown(), TEST_TOOL_SECURITY)]),
      executeTool: vi.fn().mockResolvedValue("ok"),
    };
    mockGenerateContentStream
      .mockResolvedValueOnce(makeFunctionCallStream([{ name: "bash", args: { command: "ls" } }]))
      .mockResolvedValueOnce(makeTextStream(["done"]));

    await makeExecutor({ toolRegistry: mockToolRegistry as never }).execute(baseInput());

    const [callTurn, responseTurn] = requestAt(1).contents.slice(-2);
    expect(callTurn?.role).toBe("model");
    expect(callTurn?.parts).toEqual([
      { functionCall: { name: "bash", args: { command: "ls" } } },
    ]);
    expect(responseTurn?.role).toBe("user");
    expect(responseTurn?.parts).toEqual([
      { functionResponse: { name: "bash", response: { result: "ok" } } },
    ]);
  });

  /** TC-4 (AC-4) — startChat이 사라졌으므로 tools는 요청에 실린다. */
  it("TC-4: 요청에 tools functionDeclarations가 실린다", async () => {
    const mockToolRegistry = {
      listTools: vi.fn().mockResolvedValue([defineTool("bash", "runs", Type.Unknown(), TEST_TOOL_SECURITY)]),
      executeTool: vi.fn(),
    };
    mockGenerateContentStream.mockResolvedValueOnce(makeTextStream(["ok"]));

    await makeExecutor({ toolRegistry: mockToolRegistry as never }).execute(baseInput());

    expect(requestAt(0).tools).toEqual([
      { functionDeclarations: [expect.objectContaining({ name: "bash" })] },
    ]);
  });

  it("tool 결과 제출 후 모델이 다시 function_call을 반환해도 400 없이 이어진다 (회귀: [continue] user 턴이 function_call 턴 바로 뒤에 붙던 버그)", async () => {
    const mockToolRegistry = {
      listTools: vi.fn().mockResolvedValue([defineTool("bash", "runs a command", Type.Unknown(), TEST_TOOL_SECURITY)]),
      executeTool: vi.fn()
        .mockResolvedValueOnce("permission denied")
        .mockResolvedValueOnce("ok output"),
    };

    // turn0: function_call(bash) → turn1: 결과를 보고 모델이 다시 function_call(bash) →
    // turn2: 두 번째 결과를 보고서야 텍스트로 종료. 과거 구현은 turn1의 tool 결과 제출을
    // chat.sendMessage()로 먼저 보내고 그 응답(다시 function_call)을 버린 뒤 "[continue]"를
    // 별도 user 턴으로 보내 Gemini 400(function response must follow function call)을 유발했다.
    mockGenerateContentStream
      .mockResolvedValueOnce(makeFunctionCallStream([{ name: "bash", args: { command: "ls /root" } }]))
      .mockResolvedValueOnce(makeFunctionCallStream([{ name: "bash", args: { command: "ls ." } }]))
      .mockResolvedValueOnce(makeTextStream(["done"]));

    const executor = makeExecutor({ toolRegistry: mockToolRegistry as never });
    const tools = recordToolCallbacks();
    const result = await executor.execute(baseInput(tools.callbacks));

    expect(mockGenerateContentStream).toHaveBeenCalledTimes(3);
    // "[continue]" 리터럴이 아니라 실제 functionResponse 턴이 매 turn 꼬리에 붙어야 한다.
    expect(requestAt(1).contents.slice(-1)[0]!.parts).toEqual([
      { functionResponse: { name: "bash", response: { result: "permission denied" } } },
    ]);
    expect(requestAt(2).contents.slice(-1)[0]!.parts).toEqual([
      { functionResponse: { name: "bash", response: { result: "ok output" } } },
    ]);
    // 매 turn의 functionResponse는 직전 functionCall 턴 바로 뒤여야 한다.
    for (const n of [1, 2]) {
      expect(requestAt(n).contents.slice(-2)[0]!.role).toBe("model");
      expect(requestAt(n).contents.slice(-1)[0]!.role).toBe("user");
    }
    expect(result.assistantText).toBe("done");
    expect(tools.calls).toHaveLength(2);
  });

  it("시작 전 signal aborted → AbortError throw", async () => {
    const ac = new AbortController();
    ac.abort();
    const executor = makeExecutor();
    await expect(executor.execute({ ...baseInput(), abortSignal: ac.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("T-1366 systemInstruction 은 stable 만, variable 은 이번 턴 앞에", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(makeTextStream(["ok"]));
    const executor = makeExecutor();
    await executor.execute(baseInput({ systemContext: { stable: "Be helpful.", variable: "todo" } }));
    expect(mockGetGenerativeModel).toHaveBeenCalledWith(expect.objectContaining({
      systemInstruction: "Be helpful.",
    }));
    const request = mockGenerateContentStream.mock.calls[0]![0] as { contents: Array<{ role: string; parts: Array<{ text?: string }> }> };
    expect(request.contents.at(-1)).toEqual({ role: "user", parts: [{ text: turnWithProjectContext(baseInput().turn, "todo") }] });
  });

  it("EX-4 (T-1224) history 는 user/model role 로, 마지막은 turn — 정확히 셋", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(makeTextStream(["ok"]));

    await makeExecutor().execute(baseInput({
      history: [
        { role: "user", content: "prior user message" },
        { role: "assistant", content: "prior assistant reply" },
      ],
      turn: "T",
    }));

    const contents = requestAt(0).contents;
    expect(contents).toHaveLength(3);
    expect(contents[0]).toMatchObject({ role: "user", parts: [{ text: "prior user message" }] });
    expect(contents[1]).toMatchObject({ role: "model", parts: [{ text: "prior assistant reply" }] });
    expect(contents[2]).toMatchObject({ role: "user", parts: [{ text: "T" }] });
  });

  it("EX-2 (T-1224) history 끝이 turn 과 같은 글자여도 빼지 않고 turn 을 붙인다", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(makeTextStream(["ok"]));
    await makeExecutor().execute(baseInput({ history: [{ role: "user", content: "T" }], turn: "T" }));
    const contents = requestAt(0).contents;
    expect(contents.map((c) => [c.role, (c.parts[0] as { text?: string }).text])).toEqual([["user", "T"], ["user", "T"]]);
  });
});

describe("GeminiAttemptExecutor — 빈 model (T-137 X9)", () => {
  beforeEach(() => {
    mockGenerateContentStream.mockReset();
    mockGetGenerativeModel.mockClear();
  });

  it("X9 model 이 빈 문자열이면 SDK 에 넘기는 model 은 executor 의 기본 모델이다", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(makeTextStream(["hi"]));
    await makeExecutor({ model: "gemini-default-model" }).execute(baseInput({ model: "" }));
    expect(mockGetGenerativeModel).toHaveBeenCalledTimes(1);
    expect((mockGetGenerativeModel.mock.calls[0] as unknown as [{ model: string }])[0].model).toBe("gemini-default-model");
  });
});
