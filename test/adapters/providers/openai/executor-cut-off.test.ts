import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { OpenAIAttemptExecutor } from "../../../../src/adapters/providers/openai/executor.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { makeTextStream, makeToolCallStream } from "../../../fixtures/mock-openai-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-538 — openai: finish_reason "length" 를 잘림으로 알리고, 깨진 도구 인자는 실행하지 않고 오류로 돌린다.

type Captured = Record<string, unknown> & { messages: Array<Record<string, unknown>> };

const mockCreate = vi.fn();
vi.mock("openai", () => ({
  default: vi.fn().mockImplementation(function () {
    return { chat: { completions: { create: mockCreate } } };
  }),
}));

function baseInput(): AttemptInput {
  return {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "openai",
    model: "gpt-4o",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
  };
}

/** One stream from raw deltas, ending with the given finish reason. */
async function* chunksOf(deltas: Array<Record<string, unknown>>, finish: string): AsyncIterable<unknown> {
  for (const delta of deltas) {
    yield { id: "x", object: "chat.completion.chunk", created: 0, model: "gpt-4o", choices: [{ index: 0, delta, finish_reason: null, logprobs: null }] };
  }
  yield {
    id: "x",
    object: "chat.completion.chunk",
    created: 0,
    model: "gpt-4o",
    choices: [{ index: 0, delta: {}, finish_reason: finish, logprobs: null }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  };
}

describe("OpenAIAttemptExecutor — 잘린 답 (T-538)", () => {
  let requests: Captured[];
  let executed: string[];
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name) => {
      executed.push(name);
      return "ok";
    },
  };

  function queue(...streams: Array<AsyncIterable<unknown>>): void {
    const rest = [...streams];
    mockCreate.mockImplementation(async (params: Captured) => {
      requests.push(structuredClone(params));
      return rest.shift();
    });
  }

  function makeExecutor(opts: { logger?: InMemoryStructuredLogger; baseUrl?: string } = {}) {
    return new OpenAIAttemptExecutor({
      apiKey: "sk-test",
      model: "gpt-4o",
      toolPolicy: allowAllPolicy(),
      toolRegistry: registry,
      ...(opts.logger ? { logger: opts.logger } : {}),
      ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    });
  }

  beforeEach(() => {
    mockCreate.mockReset();
    requests = [];
    executed = [];
  });

  it("O1 finish_reason length → cutOff output-limit, 경고 로그", async () => {
    queue(chunksOf([{ content: "Hello wor" }], "length"));
    const logger = new InMemoryStructuredLogger();
    const result = await makeExecutor({ logger }).execute(baseInput());
    expect(result.assistantText).toBe("Hello wor");
    expect(result.cutOff).toBe("output-limit");
    expect(logger.snapshot().filter((e) => e.level === "warn" && e.event === "openai.executor.output-limit")).toHaveLength(1);
  });

  it("O2 length + tool_calls → 도구 실행 0회, 추가 요청 0회", async () => {
    queue(
      chunksOf(
        [
          { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "echo", arguments: "" } }] },
          { tool_calls: [{ index: 0, function: { arguments: "{\"msg\":" } }] },
        ],
        "length",
      ),
    );
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toHaveLength(0);
    expect(requests).toHaveLength(1);
    expect(result.cutOff).toBe("output-limit");
  });

  it("O3 깨진 인자 → 실행 0회, 다음 요청에 같은 tool_call_id 의 오류 메시지", async () => {
    queue(
      chunksOf(
        [
          { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "echo", arguments: "" } }] },
          { tool_calls: [{ index: 0, function: { arguments: "{bad" } }] },
        ],
        "tool_calls",
      ),
      makeTextStream(["ok then"]),
    );
    const logger = new InMemoryStructuredLogger();
    await makeExecutor({ logger }).execute(baseInput());
    expect(executed).toHaveLength(0);
    expect(requests).toHaveLength(2);
    const toolMsg = requests[1]!.messages.find((m) => m["role"] === "tool")!;
    expect(toolMsg["tool_call_id"]).toBe("c1");
    expect(String(toolMsg["content"]).startsWith("[Tool execution error:")).toBe(true);
    expect(logger.snapshot().filter((e) => e.level === "warn" && e.event === "openai.executor.tool-args-unparsed")).toHaveLength(1);
  });

  it("O4 회귀: stop 은 cutOff 없음, 정상 tool_calls 는 실행", async () => {
    queue(makeTextStream(["done"]));
    expect((await makeExecutor().execute(baseInput())).cutOff).toBeUndefined();

    requests = [];
    queue(makeToolCallStream([{ id: "c1", name: "echo", input: { a: 1 } }]), makeTextStream(["fin"]));
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toEqual(["echo"]);
    expect(result.cutOff).toBeUndefined();
  });

  it("O4' 빈 인자 텍스트는 인자 없는 호출로 실행된다", async () => {
    queue(
      chunksOf([{ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "echo", arguments: "" } }] }], "tool_calls"),
      makeTextStream(["fin"]),
    );
    await makeExecutor().execute(baseInput());
    expect(executed).toEqual(["echo"]);
  });

  it("O5' baseUrl 이 있는 호환 서버는 max_tokens 4096 만 보낸다", async () => {
    queue(makeTextStream(["x"]));
    await makeExecutor({ baseUrl: "http://127.0.0.1:11434/v1" }).execute(baseInput());
    expect(requests[0]!["max_tokens"]).toBe(4096);
    expect("max_completion_tokens" in requests[0]!).toBe(false);
  });
});

// T-1226 — 도구 실행은 종료 문자열이 아니라 누적된 호출로, 안전 종료는 refusal, 종료 사유 없음은 incomplete-stream.
describe("OpenAIAttemptExecutor — 턴 끝 (T-1226)", () => {
  let requests: Captured[];
  let executed: Array<{ name: string; input: unknown }>;
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name, input) => {
      executed.push({ name, input });
      return "ok";
    },
  };

  function queue(...streams: Array<AsyncIterable<unknown>>): void {
    const rest = [...streams];
    mockCreate.mockImplementation(async (params: Captured) => {
      requests.push(structuredClone(params));
      return rest.shift();
    });
  }

  const makeExecutor = (logger = new InMemoryStructuredLogger()) =>
    new OpenAIAttemptExecutor({ apiKey: "sk-test", model: "gpt-4o", toolPolicy: allowAllPolicy(), toolRegistry: registry, logger });

  const toolDelta = (id: string, args: string) => ({
    tool_calls: [{ index: 0, id, type: "function", function: { name: "echo", arguments: args } }],
  });

  /** Deltas with no finish reason at all — the stream ended without saying why. */
  async function* noFinish(deltas: Array<Record<string, unknown>>): AsyncIterable<unknown> {
    for (const delta of deltas) {
      yield { id: "x", object: "chat.completion.chunk", created: 0, model: "gpt-4o", choices: [{ index: 0, delta, finish_reason: null, logprobs: null }] };
    }
  }

  beforeEach(() => {
    mockCreate.mockReset();
    requests = [];
    executed = [];
  });

  it("X-OA1 stop + 누적 호출 → 실행, 둘째 요청 끝이 assistant(tool_calls)·tool 쌍", async () => {
    queue(chunksOf([toolDelta("call_1", "{\"a\":1}")], "stop"), chunksOf([{ content: "fin" }], "stop"));
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toEqual([{ name: "echo", input: { a: 1 } }]);
    const msgs = requests[1]!.messages;
    const [assistant, tool] = msgs.slice(-2);
    expect(assistant!["role"]).toBe("assistant");
    expect((assistant!["tool_calls"] as Array<{ id: string }>)[0]!.id).toBe("call_1");
    expect(tool).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(result.cutOff).toBeUndefined();
  });

  it("X-OA2 content_filter + 누적 호출 → 도구 0회, cutOff refusal", async () => {
    queue(chunksOf([toolDelta("call_1", "{}")], "content_filter"));
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toHaveLength(0);
    expect(requests).toHaveLength(1);
    expect(result.cutOff).toBe("refusal");
  });

  it("X-OA3 finish_reason 이 끝까지 null → cutOff incomplete-stream", async () => {
    queue(noFinish([{ content: "half" }]));
    const result = await makeExecutor().execute(baseInput());
    expect(result.cutOff).toBe("incomplete-stream");
    expect(result.assistantText).toBe("half");
  });

  it("X-OA4 호출 인자 \"[1]\" → 실행 안 함, 도구 오류, history 인자는 {}", async () => {
    queue(chunksOf([toolDelta("call_1", "[1]")], "tool_calls"), chunksOf([{ content: "ok" }], "stop"));
    await makeExecutor().execute(baseInput());
    expect(executed).toHaveLength(0);
    const [assistant, tool] = requests[1]!.messages.slice(-2);
    expect((assistant!["tool_calls"] as Array<{ function: { arguments: string } }>)[0]!.function.arguments).toBe("{}");
    expect(String(tool!["content"]).startsWith("[Tool execution error:")).toBe(true);
  });
});
