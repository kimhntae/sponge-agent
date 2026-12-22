import { describe, it, expect, vi, beforeEach } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { AnthropicAttemptExecutor } from "../../../../src/adapters/providers/anthropic/executor.js";
import { collectStream } from "../../../../src/adapters/providers/anthropic/streaming.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { makeTextStream, makeToolUseStream } from "../../../fixtures/mock-anthropic-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-538 — anthropic: max_tokens 종료를 잘림으로 알리고, 깨진 도구 인자는 실행하지 않고 오류로 돌린다.

type RawEvent = Anthropic.Messages.RawMessageStreamEvent;
type Captured = { max_tokens: number; messages: Array<{ role: string; content: unknown }> };

const mockStream = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function () {
    return { messages: { stream: mockStream } };
  }),
}));

function baseInput(): AttemptInput {
  return {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "anthropic",
    model: "claude-sonnet-5",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
  };
}

/** Tool-use blocks whose argument text is given raw, so a broken or empty JSON can be streamed. */
async function* rawToolStream(
  tools: Array<{ id: string; name: string; json: string }>,
  stopReason: string,
  textBefore = "",
): AsyncIterable<RawEvent> {
  let index = 0;
  if (textBefore) {
    yield { type: "content_block_start", index, content_block: { type: "text", text: "" } } as RawEvent;
    yield { type: "content_block_delta", index, delta: { type: "text_delta", text: textBefore } } as RawEvent;
    yield { type: "content_block_stop", index } as RawEvent;
    index++;
  }
  for (const t of tools) {
    yield { type: "content_block_start", index, content_block: { type: "tool_use", id: t.id, name: t.name, input: {} } } as RawEvent;
    if (t.json !== "") {
      yield { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: t.json } } as RawEvent;
    }
    yield { type: "content_block_stop", index } as RawEvent;
    index++;
  }
  yield { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } } as RawEvent;
}

/** A max_tokens stream that stops inside a tool_use block (no content_block_stop). */
async function* cutInsideTool(): AsyncIterable<RawEvent> {
  yield { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "echo", input: {} } } as RawEvent;
  yield { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"msg\":" } } as RawEvent;
  yield { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: { output_tokens: 8192 } } as RawEvent;
}

const signal = new AbortController().signal;

describe("collectStream — 도구 인자 파싱 (T-538)", () => {
  it("S1 회귀: 정상 JSON 은 객체 그대로, inputError 없음", async () => {
    const r = await collectStream(rawToolStream([{ id: "a", name: "x", json: "{\"path\":\"a\"}" }], "tool_use"), undefined, signal);
    expect(r.toolUseBlocks[0]!.input).toEqual({ path: "a" });
    expect(r.toolUseBlocks[0]!.inputError).toBeUndefined();
  });

  it("S2 빈 인자 텍스트는 {} 이고 inputError 없음", async () => {
    const r = await collectStream(rawToolStream([{ id: "a", name: "x", json: "" }], "tool_use"), undefined, signal);
    expect(r.toolUseBlocks[0]!.input).toEqual({});
    expect(r.toolUseBlocks[0]!.inputError).toBeUndefined();
  });

  it("S3 깨진 JSON 은 inputError 가 비어 있지 않은 문자열", async () => {
    const r = await collectStream(rawToolStream([{ id: "a", name: "x", json: "{\"path\":" }], "tool_use"), undefined, signal);
    expect(typeof r.toolUseBlocks[0]!.inputError).toBe("string");
    expect(r.toolUseBlocks[0]!.inputError!.length).toBeGreaterThan(0);
  });

  it("S4 둘 중 깨진 쪽만 inputError", async () => {
    const r = await collectStream(
      rawToolStream([{ id: "a", name: "x", json: "{\"ok\":1}" }, { id: "b", name: "x", json: "{bad" }], "tool_use"),
      undefined,
      signal,
    );
    expect(r.toolUseBlocks[0]!.inputError).toBeUndefined();
    expect(r.toolUseBlocks[1]!.inputError).toBeDefined();
  });
});

describe("AnthropicAttemptExecutor — 잘린 답 (T-538)", () => {
  let requests: Captured[];
  let executed: string[];
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name) => {
      executed.push(name);
      return "ok";
    },
  };

  function queue(...streams: Array<AsyncIterable<RawEvent>>): void {
    const rest = [...streams];
    mockStream.mockImplementation((params: Captured) => {
      requests.push(structuredClone(params));
      return rest.shift();
    });
  }

  function makeExecutor(logger = new InMemoryStructuredLogger()) {
    return new AnthropicAttemptExecutor({ apiKey: "sk-test", model: "claude-sonnet-5", toolPolicy: allowAllPolicy(), toolRegistry: registry, logger });
  }

  beforeEach(() => {
    mockStream.mockReset();
    requests = [];
    executed = [];
  });

  it("A1 max_tokens → cutOff output-limit, 텍스트 보존, 경고 로그", async () => {
    queue(makeTextStream(["Hello", " wor"], "max_tokens"));
    const logger = new InMemoryStructuredLogger();
    const result = await makeExecutor(logger).execute(baseInput());
    expect(result.assistantText).toBe("Hello wor");
    expect(result.cutOff).toBe("output-limit");
    expect(logger.snapshot().filter((e) => e.level === "warn" && e.event === "anthropic.executor.output-limit")).toHaveLength(1);
  });

  it("A2 도구 블록 도중 max_tokens → 도구 실행 0회, 추가 요청 0회", async () => {
    queue(cutInsideTool());
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toHaveLength(0);
    expect(requests).toHaveLength(1);
    expect(result.cutOff).toBe("output-limit");
  });

  it("A2' 완결된 tool_use 뒤 max_tokens 여도 도구는 실행하지 않는다", async () => {
    queue(rawToolStream([{ id: "t1", name: "echo", json: "{}" }], "max_tokens"));
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toHaveLength(0);
    expect(requests).toHaveLength(1);
    expect(result.cutOff).toBe("output-limit");
  });

  it("A3 회귀: end_turn 은 cutOff 없음, tool_use 는 실행 후 다음 요청", async () => {
    queue(makeTextStream(["done"]));
    expect((await makeExecutor().execute(baseInput())).cutOff).toBeUndefined();

    mockStream.mockReset();
    requests = [];
    queue(makeToolUseStream([{ id: "t1", name: "echo", input: { a: 1 } }]), makeTextStream(["fin"]));
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toEqual(["echo"]);
    expect(requests).toHaveLength(2);
    expect(result.cutOff).toBeUndefined();
  });

  it("A4 깨진 인자 → 실행 0회, 다음 요청에 같은 id 의 오류 tool_result", async () => {
    queue(rawToolStream([{ id: "t1", name: "echo", json: "{\"msg\":" }], "tool_use"), makeTextStream(["retry later"]));
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toHaveLength(0);
    expect(requests).toHaveLength(2);
    const last = requests[1]!.messages[requests[1]!.messages.length - 1]!;
    expect(last.role).toBe("user");
    const block = (last.content as Array<Record<string, unknown>>).find((b) => b["type"] === "tool_result")!;
    expect(block["tool_use_id"]).toBe("t1");
    expect(String(block["content"]).startsWith("[Tool execution error:")).toBe(true);
    expect(result.assistantText).toBe("retry later");
  });

  it("A5 요청의 출력 한도는 8192 그대로", async () => {
    queue(makeTextStream(["x"]));
    await makeExecutor().execute(baseInput());
    expect(requests[0]!.max_tokens).toBe(8192);
  });
});

// T-1197 — 안전 거절(stop_reason "refusal")은 빈 완료가 아니라 cutOff "refusal" 로 올라온다.
describe("AnthropicAttemptExecutor — 안전 거절 (T-1197)", () => {
  let executed: string[];
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name) => {
      executed.push(name);
      return "ok";
    },
  };

  function queue(...streams: Array<AsyncIterable<RawEvent>>): void {
    const rest = [...streams];
    mockStream.mockImplementation(() => rest.shift());
  }

  function makeExecutor(logger = new InMemoryStructuredLogger()) {
    return new AnthropicAttemptExecutor({ apiKey: "sk-test", model: "claude-sonnet-5", toolPolicy: allowAllPolicy(), toolRegistry: registry, logger });
  }

  const refusalWarns = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((e) => e.level === "warn" && e.event === "anthropic.executor.refusal");

  beforeEach(() => {
    mockStream.mockReset();
    executed = [];
  });

  it("A6 텍스트 없는 refusal → cutOff refusal, 경고 1건, 도구 실행 0, 텍스트는 빈 문자열", async () => {
    queue(rawToolStream([], "refusal"));
    const logger = new InMemoryStructuredLogger();
    const result = await makeExecutor(logger).execute(baseInput());
    expect(result.cutOff).toBe("refusal");
    expect(result.assistantText).toBe("");
    expect(executed).toHaveLength(0);
    expect(refusalWarns(logger)).toHaveLength(1);
  });

  it("A6' 일부 텍스트 뒤 refusal → 받은 텍스트 그대로, cutOff refusal", async () => {
    queue(makeTextStream(["I can", " help"], "refusal"));
    const result = await makeExecutor().execute(baseInput());
    expect(result.cutOff).toBe("refusal");
    expect(result.assistantText).toBe("I can help");
  });

  // T-1226 — 글 없는 end_turn 은 빈 답이다(스펙 provider-turn-end.md 가 기대값을 바꿨다: 전에는 cutOff 없음).
  it("A7 텍스트 없는 end_turn → cutOff empty, 거절 경고 없음", async () => {
    queue(rawToolStream([], "end_turn"));
    const logger = new InMemoryStructuredLogger();
    const result = await makeExecutor(logger).execute(baseInput());
    expect(result.cutOff).toBe("empty");
    expect(refusalWarns(logger)).toHaveLength(0);
  });
});

// T-1226 — 종료 사유를 닫힌 목록으로: 종료 이벤트 없는 스트림, end_turn + 호출, 객체 아닌 인자.
describe("AnthropicAttemptExecutor — 턴 끝 (T-1226)", () => {
  let requests: Captured[];
  let executed: Array<{ name: string; input: unknown }>;
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name, input) => {
      executed.push({ name, input });
      return "ok";
    },
  };

  function queue(...streams: Array<AsyncIterable<RawEvent>>): void {
    const rest = [...streams];
    mockStream.mockImplementation((params: Captured) => {
      requests.push(structuredClone(params));
      return rest.shift();
    });
  }

  function makeExecutor(logger = new InMemoryStructuredLogger()) {
    return new AnthropicAttemptExecutor({ apiKey: "sk-test", model: "claude-sonnet-5", toolPolicy: allowAllPolicy(), toolRegistry: registry, logger });
  }

  /** Text then an end without a `message_delta` — the stream stopped with no stop reason. */
  async function* noStopReason(text: string): AsyncIterable<RawEvent> {
    yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } as RawEvent;
    yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } as RawEvent;
    yield { type: "content_block_stop", index: 0 } as RawEvent;
  }

  beforeEach(() => {
    mockStream.mockReset();
    requests = [];
    executed = [];
  });

  it("AN-S1 message_delta 없는 스트림 → 수집 결과 stopReason null", async () => {
    const r = await collectStream(noStopReason("half"), undefined, signal);
    expect(r.stopReason).toBeNull();
  });

  it("X-AN1 end_turn + tool_use 블록 → 도구 1회 실행, 다음 요청에 tool_result", async () => {
    queue(rawToolStream([{ id: "t1", name: "echo", json: "{\"a\":1}" }], "end_turn"), makeTextStream(["fin"]));
    const result = await makeExecutor().execute(baseInput());
    expect(executed).toEqual([{ name: "echo", input: { a: 1 } }]);
    expect(requests).toHaveLength(2);
    const last = requests[1]!.messages[requests[1]!.messages.length - 1]!;
    expect((last.content as Array<Record<string, unknown>>)[0]!["type"]).toBe("tool_result");
    expect(result.cutOff).toBeUndefined();
  });

  it("X-AN2 tool_use.input 이 [1] → 실행 안 함, 도구 오류, 다음 요청 history 의 input 은 {}", async () => {
    queue(rawToolStream([{ id: "t1", name: "echo", json: "[1]" }], "tool_use"), makeTextStream(["ok"]));
    await makeExecutor().execute(baseInput());
    expect(executed).toHaveLength(0);
    const msgs = requests[1]!.messages;
    const assistant = msgs[msgs.length - 2]!.content as Array<Record<string, unknown>>;
    expect(assistant.find((b) => b["type"] === "tool_use")!["input"]).toEqual({});
    const result = (msgs[msgs.length - 1]!.content as Array<Record<string, unknown>>)[0]!;
    expect(String(result["content"]).startsWith("[Tool execution error:")).toBe(true);
  });

  it("X-AN3 종료 이벤트 없음 + 글 → cutOff incomplete-stream, 글 보존, 경고 1건", async () => {
    queue(noStopReason("half"));
    const logger = new InMemoryStructuredLogger();
    const result = await makeExecutor(logger).execute(baseInput());
    expect(result.cutOff).toBe("incomplete-stream");
    expect(result.assistantText).toBe("half");
    expect(logger.snapshot().filter((e) => e.event === "anthropic.executor.incomplete-stream")).toHaveLength(1);
  });

  it("X-AN4 매 턴 provider.turn_end debug — wire·kind", async () => {
    queue(rawToolStream([{ id: "t1", name: "echo", json: "{}" }], "tool_use"), makeTextStream(["fin"]));
    const logger = new InMemoryStructuredLogger();
    await makeExecutor(logger).execute(baseInput());
    const ends = logger.snapshot().filter((e) => e.event === "provider.turn_end");
    expect(ends.map((e) => [e.level, e["provider"], e["wire"], e["kind"]])).toEqual([
      ["debug", "anthropic", "tool_use", "tools"],
      ["debug", "anthropic", "end_turn", "final"],
    ]);
  });
});

// T-2057 — 출력 한도는 목록이 준 모델별 최대치를 요청마다 물어 보내고, 대화 공간이 찬 종료는 따로 알린다.
describe("AnthropicAttemptExecutor — 모델별 출력 한도 (T-2057)", () => {
  let requests: Captured[];
  let executed: string[];
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (name) => {
      executed.push(name);
      return "ok";
    },
  };
  const answer = (stream: () => AsyncIterable<RawEvent>) =>
    mockStream.mockImplementation((params: Captured) => {
      requests.push(structuredClone(params));
      return stream();
    });
  const executor = (maxOutputTokens: (model: string) => number | undefined, logger = new InMemoryStructuredLogger()) =>
    new AnthropicAttemptExecutor({
      apiKey: "sk-test", model: "claude-default", toolPolicy: allowAllPolicy(), toolRegistry: registry, logger, maxOutputTokens,
    });

  beforeEach(() => {
    mockStream.mockReset();
    requests = [];
    executed = [];
  });

  it("T-2057 C12 아는 모델은 그 최대치, 모르면 8192 — 나머지 요청은 같다", async () => {
    answer(() => makeTextStream(["x"]));
    for (const limit of [128_000, 64_000, undefined]) await executor(() => limit).execute(baseInput());
    expect(requests.map((r) => r.max_tokens)).toEqual([128_000, 64_000, 8192]);
    const rest = requests.map((r) => ({ ...r, max_tokens: 0 }));
    expect(rest[1]).toEqual(rest[0]);
    expect(rest[2]).toEqual(rest[0]);
  });

  it("T-2057 C13 값은 요청마다 다시 묻고, 모델 이름이 비면 기본 모델로 묻는다", async () => {
    answer(() => makeTextStream(["x"]));
    let limit: number | undefined;
    const asked: string[] = [];
    const one = executor((model) => {
      asked.push(model);
      return limit;
    });
    await one.execute(baseInput());
    limit = 128_000;
    await one.execute({ ...baseInput(), model: "" });
    expect(requests.map((r) => r.max_tokens)).toEqual([8192, 128_000]);
    expect(asked).toEqual(["claude-sonnet-5", "claude-default"]);
  });

  it.each([
    ["글 뒤", () => makeTextStream(["part"], "model_context_window_exceeded")],
    ["완결된 tool_use 뒤", () => rawToolStream([{ id: "t1", name: "echo", json: "{}" }], "model_context_window_exceeded", "part")],
  ] as const)("T-2057 C17 %s 대화 공간이 차면 context-full — 글 보존, 도구 0회, 경고 1건", async (_name, stream) => {
    answer(stream);
    const logger = new InMemoryStructuredLogger();
    const result = await executor(() => 128_000, logger).execute(baseInput());
    expect(result).toMatchObject({ assistantText: "part", cutOff: "context-full" });
    expect(executed).toHaveLength(0);
    expect(requests).toHaveLength(1);
    const warned = (event: string) => logger.snapshot().filter((e) => e.level === "warn" && e.event === event);
    expect(warned("anthropic.executor.context-full")).toHaveLength(1);
    expect(warned("anthropic.executor.incomplete-stream")).toHaveLength(0);
  });
});
