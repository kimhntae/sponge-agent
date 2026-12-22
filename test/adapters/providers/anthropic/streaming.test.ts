import { describe, it, expect } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { collectStream } from "../../../../src/adapters/providers/anthropic/streaming.js";
import {
  makeTextStream,
  makeToolUseStream,
  makeSlowStream,
  makeReasoningStream,
} from "../../../fixtures/mock-anthropic-stream.js";

describe("스트림 수집", () => {
  it("text_delta 이벤트에서 텍스트 누적", async () => {
    const stream = makeTextStream(["Hello", " ", "world"]);
    const result = await collectStream(stream, undefined, new AbortController().signal);
    expect(result.text).toBe("Hello world");
    expect(result.stopReason).toBe("end_turn");
    expect(result.toolUseBlocks).toHaveLength(0);
  });

  it("각 text delta에 순서대로 onChunk 호출", async () => {
    const chunks: string[] = [];
    const stream = makeTextStream(["a", "b", "c"]);
    await collectStream(stream, (t) => chunks.push(t), new AbortController().signal);
    expect(chunks).toEqual(["a", "b", "c"]);
  });

  it("파싱된 입력과 함께 tool_use 블록 수집", async () => {
    const stream = makeToolUseStream([
      { id: "tu1", name: "bash", input: { cmd: "ls -la" } },
    ]);
    const result = await collectStream(stream, undefined, new AbortController().signal);
    expect(result.toolUseBlocks).toHaveLength(1);
    expect(result.toolUseBlocks[0]).toMatchObject({
      type: "tool_use",
      id: "tu1",
      name: "bash",
      input: { cmd: "ls -la" },
    });
    expect(result.stopReason).toBe("tool_use");
  });

  it("여러 tool_use 블록 수집", async () => {
    const stream = makeToolUseStream([
      { id: "tu1", name: "read_file", input: { path: "/tmp/a" } },
      { id: "tu2", name: "write_file", input: { path: "/tmp/b", content: "x" } },
    ]);
    const result = await collectStream(stream, undefined, new AbortController().signal);
    expect(result.toolUseBlocks).toHaveLength(2);
    expect(result.toolUseBlocks[0]!.name).toBe("read_file");
    expect(result.toolUseBlocks[1]!.name).toBe("write_file");
  });

  it("tool_use 앞의 텍스트 수집", async () => {
    const stream = makeToolUseStream(
      [{ id: "tu1", name: "bash", input: { cmd: "ls" } }],
      "Let me run that:",
    );
    const result = await collectStream(stream, undefined, new AbortController().signal);
    expect(result.text).toBe("Let me run that:");
    expect(result.toolUseBlocks).toHaveLength(1);
  });

  it("signal이 이미 aborted 상태 → AbortError throw", async () => {
    const ac = new AbortController();
    ac.abort();
    const stream = makeTextStream(["hello"]);
    await expect(collectStream(stream, undefined, ac.signal)).rejects.toSatisfy(
      (e: unknown) => e instanceof DOMException && e.name === "AbortError",
    );
  });

  it("스트리밍 중 signal 발생 → AbortError throw", async () => {
    const ac = new AbortController();
    const chunks: string[] = [];
    const stream = makeSlowStream(["chunk1", "chunk2", "chunk3"], 30);
    setTimeout(() => ac.abort(), 40); // abort after ~1 chunk
    await expect(
      collectStream(stream, (t) => chunks.push(t), ac.signal),
    ).rejects.toThrow();
    expect(chunks.length).toBeLessThan(3);
  });

  it("빈 스트림 → 빈 텍스트와 tool 블록 없음 반환", async () => {
    async function* emptyStream(): AsyncIterable<Anthropic.Messages.RawMessageStreamEvent> {
      yield {
        type: "message_delta" as const,
        delta: { stop_reason: "end_turn" as const, stop_sequence: null },
        usage: { output_tokens: 0 },
      } as unknown as Anthropic.Messages.RawMessageStreamEvent;
    }
    const result = await collectStream(emptyStream(), undefined, new AbortController().signal);
    expect(result.text).toBe("");
    expect(result.toolUseBlocks).toHaveLength(0);
    expect(result.stopReason).toBe("end_turn");
  });
});

describe("T-149 thinking 블록 수집", () => {
  const signal = () => new AbortController().signal;
  const thinkingToolStream = () =>
    makeReasoningStream([
      { type: "thinking", chunks: ["a", "b"], signature: "sig" },
      { type: "text", text: "Let me run that:" },
      { type: "tool_use", id: "tu1", name: "bash", input: { cmd: "ls" } },
    ]);

  it("T1 thinking(thinking_delta + signature_delta) → 서명 포함 블록, onThinkingChunk 는 a,b 순서", async () => {
    const thoughts: string[] = [];
    const result = await collectStream(thinkingToolStream(), undefined, signal(), (t) => thoughts.push(t));
    expect(result.reasoningBlocks).toEqual([{ type: "thinking", thinking: "ab", signature: "sig" }]);
    expect(thoughts).toEqual(["a", "b"]);
  });

  it("T2 redacted_thinking → data 그대로, onThinkingChunk 호출 없음", async () => {
    const thoughts: string[] = [];
    const result = await collectStream(
      makeReasoningStream([{ type: "redacted_thinking", data: "xyz" }]),
      undefined,
      signal(),
      (t) => thoughts.push(t),
    );
    expect(result.reasoningBlocks).toEqual([{ type: "redacted_thinking", data: "xyz" }]);
    expect(thoughts).toEqual([]);
  });

  it("T3 thinking → redacted_thinking → thinking 은 받은 순서 그대로 3개", async () => {
    const result = await collectStream(
      makeReasoningStream([
        { type: "thinking", chunks: ["one"], signature: "s1" },
        { type: "redacted_thinking", data: "r" },
        { type: "thinking", chunks: ["two"], signature: "s2" },
      ]),
      undefined,
      signal(),
    );
    expect(result.reasoningBlocks).toEqual([
      { type: "thinking", thinking: "one", signature: "s1" },
      { type: "redacted_thinking", data: "r" },
      { type: "thinking", thinking: "two", signature: "s2" },
    ]);
  });

  it("T4 signature_delta 가 없으면 signature 키 자체가 없다", async () => {
    const result = await collectStream(
      makeReasoningStream([{ type: "thinking", chunks: ["x", "y"] }]),
      undefined,
      signal(),
    );
    expect(result.reasoningBlocks).toHaveLength(1);
    const block = result.reasoningBlocks[0]!;
    expect(block).toEqual({ type: "thinking", thinking: "xy" });
    expect("signature" in block).toBe(false);
  });

  it("T5 thinking 이 있어도 text·tool_use 결과는 thinking 없는 같은 스트림과 같다", async () => {
    const withThinking = await collectStream(thinkingToolStream(), undefined, signal());
    const without = await collectStream(
      makeReasoningStream([
        { type: "text", text: "Let me run that:" },
        { type: "tool_use", id: "tu1", name: "bash", input: { cmd: "ls" } },
      ]),
      undefined,
      signal(),
    );
    expect(withThinking.text).toBe(without.text);
    expect(withThinking.text).not.toContain("ab");
    expect(withThinking.toolUseBlocks).toEqual(without.toolUseBlocks);
    expect(withThinking.stopReason).toBe(without.stopReason);
  });

  it("T6 thinking 없는 스트림 → reasoningBlocks 빈 배열", async () => {
    const text = await collectStream(makeTextStream(["hi"]), undefined, signal());
    expect(text.reasoningBlocks).toEqual([]);
    const tool = await collectStream(
      makeToolUseStream([{ id: "tu1", name: "bash", input: {} }]),
      undefined,
      signal(),
    );
    expect(tool.reasoningBlocks).toEqual([]);
  });

});

describe("T-2163 받은 순서의 블록 목록 (receivedBlocks)", () => {
  const signal = () => new AbortController().signal;
  const interleaved = () =>
    makeReasoningStream([
      { type: "thinking", chunks: ["t1a", "t1b"], signature: "s1" },
      { type: "text", text: "x1ax1b", chunks: ["x1a", "x1b"] },
      { type: "thinking", chunks: ["t2a", "t2b"], signature: "s2" },
      { type: "text", text: "x2ax2b", chunks: ["x2a", "x2b"] },
      { type: "thinking", chunks: ["t3a", "t3b"], signature: "s3" },
      { type: "text", text: "x3ax3b", chunks: ["x3a", "x3b"] },
      { type: "tool_use", id: "tu1", name: "bash", input: { cmd: "ls" } },
    ]);

  it("S1 생각과 글이 번갈아 온 응답은 7블록이 받은 순서 그대로이고 글은 합쳐지지 않는다", async () => {
    const result = await collectStream(interleaved(), undefined, signal());
    expect(result.receivedBlocks).toEqual([
      { type: "thinking", thinking: "t1at1b", signature: "s1" },
      { type: "text", text: "x1ax1b" },
      { type: "thinking", thinking: "t2at2b", signature: "s2" },
      { type: "text", text: "x2ax2b" },
      { type: "thinking", thinking: "t3at3b", signature: "s3" },
      { type: "text", text: "x3ax3b" },
      { type: "tool_use", id: "tu1", name: "bash", input: { cmd: "ls" } },
    ]);
  });

  it("S2 redacted·도구 사이의 생각도 받은 자리에 있다", async () => {
    const u1 = { type: "tool_use" as const, id: "tu1", name: "bash", input: { cmd: "ls" } };
    const u2 = { type: "tool_use" as const, id: "tu2", name: "bash", input: { cmd: "pwd" } };
    const result = await collectStream(
      makeReasoningStream([
        { type: "redacted_thinking", data: "r" },
        { type: "thinking", chunks: ["a"], signature: "sa" },
        { type: "text", text: "x" },
        u1,
        { type: "thinking", chunks: ["b"], signature: "sb" },
        u2,
      ]),
      undefined,
      signal(),
    );
    expect(result.receivedBlocks).toEqual([
      { type: "redacted_thinking", data: "r" },
      { type: "thinking", thinking: "a", signature: "sa" },
      { type: "text", text: "x" },
      u1,
      { type: "thinking", thinking: "b", signature: "sb" },
      u2,
    ]);
  });

  it("S3 번갈아 온 응답에서도 답 글·onChunk·onThinkingChunk·종류별 목록은 그대로다", async () => {
    const chunks: string[] = [];
    const thoughts: string[] = [];
    const result = await collectStream(interleaved(), (t) => chunks.push(t), signal(), (t) => thoughts.push(t));
    expect(result.text).toBe("x1ax1bx2ax2bx3ax3b");
    expect(chunks).toEqual(["x1a", "x1b", "x2a", "x2b", "x3a", "x3b"]);
    expect(thoughts).toEqual(["t1a", "t1b", "t2a", "t2b", "t3a", "t3b"]);
    expect(result.reasoningBlocks).toEqual([
      { type: "thinking", thinking: "t1at1b", signature: "s1" },
      { type: "thinking", thinking: "t2at2b", signature: "s2" },
      { type: "thinking", thinking: "t3at3b", signature: "s3" },
    ]);
    expect(result.toolUseBlocks).toEqual([{ type: "tool_use", id: "tu1", name: "bash", input: { cmd: "ls" } }]);
  });
});

describe("message_start 캐시 토큰 (T-1219 단언 정리)", () => {
  async function usageOf(extra: Record<string, unknown>) {
    async function* stream() {
      yield { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0, ...extra } } } as never;
      yield { type: "message_stop" } as never;
    }
    return (await collectStream(stream() as never, undefined, new AbortController().signal)).usage;
  }

  it("숫자는 그대로, null·없음은 undefined", async () => {
    expect(await usageOf({ cache_read_input_tokens: 5, cache_creation_input_tokens: 7 })).toMatchObject({
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
    });
    const nulls = await usageOf({ cache_read_input_tokens: null, cache_creation_input_tokens: null });
    expect(nulls?.cacheReadTokens).toBeUndefined();
    expect(nulls?.cacheWriteTokens).toBeUndefined();
    const absent = await usageOf({});
    expect(absent?.cacheReadTokens).toBeUndefined();
    expect(absent?.cacheWriteTokens).toBeUndefined();
  });
});

describe("message_start 캐시 쓰기의 5분·1시간 내역 (T-2152)", () => {
  async function usageOf(extra: Record<string, unknown>) {
    async function* stream() {
      yield { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0, ...extra } } } as never;
    }
    return (await collectStream(stream() as never, undefined, new AbortController().signal)).usage;
  }

  it("내역은 나눠 싣고 합계는 그대로 둔다", async () => {
    const usage = await usageOf({
      cache_creation_input_tokens: 100,
      cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 70 },
    });
    expect(usage).toMatchObject({ cacheWriteTokens: 100, cacheWrite5mTokens: 30, cacheWrite1hTokens: 70 });
  });

  it("내역이 없거나 null 이면 두 칸은 undefined, 합계는 그대로", async () => {
    for (const extra of [{}, { cache_creation: null }]) {
      const usage = await usageOf({ cache_creation_input_tokens: 100, ...extra });
      expect(usage?.cacheWriteTokens).toBe(100);
      expect(usage?.cacheWrite5mTokens).toBeUndefined();
      expect(usage?.cacheWrite1hTokens).toBeUndefined();
    }
  });

  it("한쪽이 0 이고 다른 쪽이 없으면 0 은 남고 없는 쪽은 undefined", async () => {
    const usage = await usageOf({ cache_creation: { ephemeral_5m_input_tokens: 0 } });
    expect(usage?.cacheWrite5mTokens).toBe(0);
    expect(usage?.cacheWrite1hTokens).toBeUndefined();
  });
});
