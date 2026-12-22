import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-538 — gemini: finishReason MAX_TOKENS 를 잘림으로 알린다.

const mockGenerateContentStream = vi.fn();
const mockGetGenerativeModel = vi.fn((_config: unknown) => ({ generateContentStream: mockGenerateContentStream }));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: vi.fn().mockImplementation(function () {
    return { getGenerativeModel: mockGetGenerativeModel };
  }),
}));

function baseInput(): AttemptInput {
  return {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "gemini",
    model: "gemini-2.0-flash",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
  };
}

/** A stream whose last chunk carries the finish reason, as the SDK delivers it. */
function streamWith(opts: { text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }>; finish: string }) {
  return {
    stream: (async function* () {
      yield {
        text: () => opts.text ?? "",
        functionCalls: () => opts.calls,
        candidates: [{ finishReason: opts.finish, content: { role: "model", parts: [] } }],
      };
    })(),
    response: Promise.resolve({ usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } }),
  };
}

describe("GeminiAttemptExecutor — 잘린 답 (T-538)", () => {
  let executed: string[];
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name) => {
      executed.push(name);
      return "ok";
    },
  };
  const makeExecutor = (logger = new InMemoryStructuredLogger()) =>
    new GeminiAttemptExecutor({ apiKey: "k", model: "gemini-2.0-flash", toolPolicy: allowAllPolicy(), toolRegistry: registry, logger });

  beforeEach(() => {
    mockGenerateContentStream.mockReset();
    mockGetGenerativeModel.mockClear();
    executed = [];
  });

  it("G1 MAX_TOKENS → cutOff output-limit, 텍스트 보존, 경고 로그", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(streamWith({ text: "Hello wor", finish: "MAX_TOKENS" }));
    const logger = new InMemoryStructuredLogger();
    const result = await makeExecutor(logger).execute(baseInput());
    expect(result.assistantText).toBe("Hello wor");
    expect(result.cutOff).toBe("output-limit");
    expect(logger.snapshot().filter((e) => e.level === "warn" && e.event === "gemini.executor.output-limit")).toHaveLength(1);
  });

  it("G2 MAX_TOKENS + functionCall → 도구 실행 0회, 추가 요청 0회", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(streamWith({ calls: [{ name: "echo", args: {} }], finish: "MAX_TOKENS" }));
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toHaveLength(0);
    expect(mockGenerateContentStream).toHaveBeenCalledTimes(1);
    expect(result.cutOff).toBe("output-limit");
  });

  it("G3 회귀: STOP 은 cutOff 없음 · T-2057 C24 출력 한도를 보내지 않아 모델 최대치가 된다", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(streamWith({ text: "done", finish: "STOP" }));
    const result = await makeExecutor().execute({ ...baseInput(), systemContext: { stable: "SYS" } });
    expect(result.cutOff).toBeUndefined();
    const config = mockGetGenerativeModel.mock.calls[0]![0] as Record<string, unknown>;
    expect(config).toMatchObject({ model: "gemini-2.0-flash", systemInstruction: "SYS" });
    const request = mockGenerateContentStream.mock.calls[0]![0] as Record<string, unknown>;
    expect("generationConfig" in config).toBe(false);
    expect("generationConfig" in request).toBe(false);
    expect(request["tools"] ?? config["tools"]).toBeDefined();
  });
});

// T-1226 — 안전 종료는 refusal(호출 버림), 종료 사유 없음은 incomplete-stream, 도구 뒤 빈 STOP 은 empty(T-1203).
describe("GeminiAttemptExecutor — 턴 끝 (T-1226)", () => {
  let executed: string[];
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name) => {
      executed.push(name);
      return "ok";
    },
  };
  const makeExecutor = (logger = new InMemoryStructuredLogger()) =>
    new GeminiAttemptExecutor({ apiKey: "k", model: "gemini-2.0-flash", toolPolicy: allowAllPolicy(), toolRegistry: registry, logger });

  /** A stream whose chunk carries no finish reason anywhere. */
  function noFinish(text: string) {
    return {
      stream: (async function* () {
        yield { text: () => text, functionCalls: () => undefined };
      })(),
      response: Promise.resolve({ usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } }),
    };
  }

  beforeEach(() => {
    mockGenerateContentStream.mockReset();
    mockGetGenerativeModel.mockClear();
    executed = [];
  });

  it("X-GE1 SAFETY + functionCall → 도구 0회, cutOff refusal", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(streamWith({ calls: [{ name: "echo", args: {} }], finish: "SAFETY" }));
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toHaveLength(0);
    expect(mockGenerateContentStream).toHaveBeenCalledTimes(1);
    expect(result.cutOff).toBe("refusal");
  });

  it("X-GE2 STOP + functionCall → 도구 1회 실행", async () => {
    mockGenerateContentStream
      .mockResolvedValueOnce(streamWith({ calls: [{ name: "echo", args: {} }], finish: "STOP" }))
      .mockResolvedValueOnce(streamWith({ text: "fin", finish: "STOP" }));
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toEqual(["echo"]);
    expect(result.cutOff).toBeUndefined();
  });

  it("X-GE3 finishReason 없음 → cutOff incomplete-stream", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(noFinish("half"));
    const result = await makeExecutor().execute(baseInput());
    expect(result.cutOff).toBe("incomplete-stream");
    expect(result.assistantText).toBe("half");
  });

  it("X-GE4 도구 결과 뒤 STOP, 글 없음 (T-1203) → cutOff empty, empty 경고 1건", async () => {
    mockGenerateContentStream
      .mockResolvedValueOnce(streamWith({ calls: [{ name: "echo", args: {} }], finish: "STOP" }))
      .mockResolvedValueOnce(streamWith({ text: "", finish: "STOP" }));
    const logger = new InMemoryStructuredLogger();
    const result = await makeExecutor(logger).execute(baseInput());
    expect(result.cutOff).toBe("empty");
    expect(logger.snapshot().filter((e) => e.level === "warn" && e.event === "gemini.executor.empty")).toHaveLength(1);
  });
});

describe("GeminiAttemptExecutor — provider 라벨 (T-1553)", () => {
  const registry: ToolRegistry = { listTools: async () => [], executeTool: async () => "ok" };

  beforeEach(() => {
    mockGenerateContentStream.mockReset();
    mockGetGenerativeModel.mockClear();
  });

  it("T-1553 G-L2 providerId 를 주면 run-loop 경고 이벤트가 그 id 로 시작한다", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(streamWith({ text: "Hello wor", finish: "MAX_TOKENS" }));
    const logger = new InMemoryStructuredLogger();
    await new GeminiAttemptExecutor({
      apiKey: "k", model: "gemini-2.0-flash", providerId: "acme-gemini",
      toolPolicy: allowAllPolicy(), toolRegistry: registry, logger,
    }).execute(baseInput());
    const warns = logger.snapshot().filter((e) => e.level === "warn");
    expect(warns.filter((e) => e.event === "acme-gemini.executor.output-limit")).toHaveLength(1);
    expect(warns.filter((e) => e.event.startsWith("gemini.executor."))).toHaveLength(0);
  });

  it("T-1553 G-L3 providerId 를 주면 TTFT 의 provider 가 그 id 다", async () => {
    mockGenerateContentStream.mockResolvedValueOnce(streamWith({ text: "hi", finish: "STOP" }));
    const samples: Array<{ provider: string; model: string }> = [];
    const usageAggregator = {
      record: () => undefined,
      recordTtft: (sample: { provider: string; model: string }) => samples.push(sample),
    } as never;
    const logger = new InMemoryStructuredLogger();
    await new GeminiAttemptExecutor({
      apiKey: "k", model: "gemini-2.0-flash", providerId: "acme-gemini",
      toolPolicy: allowAllPolicy(), toolRegistry: registry, logger, usageAggregator,
    }).execute({ ...baseInput(), onChunk: () => undefined });
    expect(samples.map((x) => `${x.provider}:${x.model}`)).toEqual(["acme-gemini:gemini-2.0-flash"]);
    const ttft = logger.snapshot().filter((e) => e.event === "provider.ttft");
    expect(JSON.stringify(ttft)).toContain('"acme-gemini"');
  });
});
