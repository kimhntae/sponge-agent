// T-2012 — 모델이 도구 앞에 쓴 글이 `thinking` 블록으로 오면 그 길이만 로그에 남는다. 글 내용은 어디에도 싣지 않고 답은 그대로다.
// 추론 블록은 글이 비어 온다(2026-12-25 CLI 세션 기록에서 셈) — 세지 않는다.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptOutput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import {
  assistantTextLine,
  failedResultLine,
  successResultLine,
  syntheticErrorLine,
  toolResultLine,
  toolUseLine,
} from "../../../helpers/claudecode-lines.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { fakeClaudeChild } from "../../../helpers/fake-claude-child.js";

const SESSION_KEY = normalizeStoreSessionKey("project:main:cron:abc");

const thinking = (text: unknown): Record<string, unknown> => ({ type: "thinking", thinking: text, signature: "sig" });
const blocksLine = (...content: unknown[]): string => JSON.stringify({ type: "assistant", message: { content } });

type Seen = {
  readonly output?: AttemptOutput;
  readonly error?: unknown;
  readonly chunks: string[];
  readonly tools: unknown[];
  readonly thinkingCalls: string[];
  readonly logger: InMemoryStructuredLogger;
};

/** Runs the executor on exactly these stdout lines. */
async function runLines(lines: string[]): Promise<Seen> {
  vi.mocked(spawn).mockReturnValueOnce(fakeClaudeChild([lines]) as ReturnType<typeof spawn>);
  const logger = new InMemoryStructuredLogger();
  const chunks: string[] = [];
  const tools: unknown[] = [];
  const thinkingCalls: string[] = [];
  const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger });
  const settled = await Promise.resolve(
    executor.execute({
      runId: "r1",
      sessionId: "s1",
      attempt: 1,
      provider: "claudecode",
      model: "cc-claude-sonnet-4-5",
      history: [],
      turn: "hello",
      sessionKey: SESSION_KEY,
      abortSignal: new AbortController().signal, workingDir: "/tmp",
      onChunk: (text) => void chunks.push(text),
      onThinkingBlock: (text) => void thinkingCalls.push(text),
      onToolCall: (...args) => void tools.push(["call", ...args]),
      onToolResult: (...args) => {
        tools.push(["result", ...args]);
        return undefined;
      },
    }),
  ).then((output) => ({ output }), (error: unknown) => ({ error }));
  return { ...settled, chunks, tools, thinkingCalls, logger };
}

const run = (...lines: string[]) => runLines([claudeInitLine(), ...lines]);
const logged = (seen: Seen) => seen.logger.snapshot().filter((entry) => entry.event === "claudecode.stream.thinking_text");
const lengths = (seen: Seen) => logged(seen).map((entry) => (entry as unknown as Record<string, unknown>)["length"]);

beforeEach(() => void vi.mocked(spawn).mockReset());

describe("생각 블록으로 온 글의 길이 로그 (T-2012)", () => {
  it("T1 글이 든 블록 하나 → info 로그 하나, 고유 칸은 sessionKey·model·length 뿐", async () => {
    const text = "파일을 읽었고 다음은 합을 냅니다.";
    const seen = await run(blocksLine(thinking(text)), toolUseLine("t1"), toolResultLine("t1", "ok"), assistantTextLine("끝"), successResultLine("끝"));
    expect(logged(seen)).toHaveLength(1);
    const { at, event, level, ...own } = logged(seen)[0] as unknown as Record<string, unknown>;
    expect(event).toBe("claudecode.stream.thinking_text");
    expect(level).toBe("info");
    expect(at).toEqual(expect.any(String));
    expect(own).toEqual({ sessionKey: SESSION_KEY, model: "claude-sonnet-4-5", length: text.length });
  });

  it("T2 글과 signature 는 로그 어디에도 없다", async () => {
    const block = { type: "thinking", thinking: `HEADMARK ${"x".repeat(400)} MIDMARK ${"y".repeat(400)} TAILMARK`, signature: "SIGMARK" };
    const seen = await run(blocksLine(block), toolUseLine("t1"), toolResultLine("t1", "ok"), assistantTextLine("끝"), successResultLine("끝"));
    expect(logged(seen)).toHaveLength(1);
    expect(JSON.stringify(seen.logger.snapshot())).not.toMatch(/HEADMARK|MIDMARK|TAILMARK|SIGMARK/);
  });

  it("T3 블록마다 하나씩, 온 순서대로 센다 (한 줄에 둘이어도)", async () => {
    const seen = await run(
      blocksLine(thinking("a")),
      blocksLine(thinking("bb")),
      blocksLine(thinking("ccc"), thinking("dddd")),
      toolUseLine("t1"),
      toolResultLine("t1", "ok"),
      assistantTextLine("끝"),
      successResultLine("끝"),
    );
    expect(lengths(seen)).toEqual([1, 2, 3, 4]);
  });

  it.each([
    ["빈 글", thinking("")],
    ["공백·줄바꿈만", thinking(" \n\t ")],
    ["숫자", thinking(7)],
    ["null", thinking(null)],
    ["칸 없음", { type: "thinking", signature: "sig" }],
    ["redacted_thinking", { type: "redacted_thinking", data: "abc" }],
  ])("T4 %s → 로그 0건, run 은 그대로 성공", async (_label, block) => {
    const seen = await run(blocksLine(block), assistantTextLine("답"), successResultLine("답"));
    expect(logged(seen)).toEqual([]);
    expect(seen.output?.assistantText).toBe("답");
  });

  it("T5 길이는 다듬지 않은 원문의 length 다", async () => {
    const text = "\n  한글 글 🧽 \n";
    const seen = await run(blocksLine(thinking(text)), assistantTextLine("답"), successResultLine("답"));
    expect(lengths(seen)).toEqual([text.length]);
  });

  it("T6 실패로 끝난 run 에도 로그가 남는다", async () => {
    const seen = await run(blocksLine(thinking("abc")), failedResultLine());
    expect(seen.error).toBeInstanceOf(Error);
    expect(lengths(seen)).toEqual([3]);
  });

  const flow = (withThinking: boolean): string[] => [
    assistantTextLine("먼저 봅니다."),
    toolUseLine("t1"),
    toolResultLine("t1", "one"),
    ...(withThinking ? [blocksLine(thinking("THOUGHT-ONE"))] : []),
    toolUseLine("t2"),
    toolResultLine("t2", "two"),
    ...(withThinking ? [blocksLine(thinking("THOUGHT-TWO"))] : []),
    assistantTextLine("답입니다."),
    successResultLine("답입니다."),
  ];

  it("T7 생각 블록이 있든 없든 결과·조각·도구 이벤트가 같다", async () => {
    const withBlocks = await run(...flow(true));
    const without = await run(...flow(false));
    expect(logged(withBlocks)).toHaveLength(2);
    expect(withBlocks.output).toBeDefined();
    expect(withBlocks.output).toEqual(without.output);
    expect(withBlocks.chunks).toEqual(without.chunks);
    expect(withBlocks.tools).toEqual(without.tools);
  });

  it("T8 onThinkingBlock 을 부르지 않고 생각 글은 답에 없다", async () => {
    const seen = await run(...flow(true));
    expect(seen.thinkingCalls).toEqual([]);
    expect(`${seen.output?.assistantText}${seen.chunks.join("")}`).not.toContain("THOUGHT");
  });

  it("T9 init 전에 온 블록은 세지 않는다", async () => {
    const seen = await runLines([blocksLine(thinking("abc"))]);
    expect(seen.error).toBeInstanceOf(Error);
    expect(logged(seen)).toEqual([]);
  });

  it("T10 CLI 가 스스로 쓴 오류 줄의 블록은 세지 않는다", async () => {
    const line = syntheticErrorLine("API Error", { content: [thinking("abc"), { type: "text", text: "API Error" }] });
    const seen = await run(line, assistantTextLine("답"), successResultLine("답"));
    expect(logged(seen)).toEqual([]);
    expect(seen.output?.assistantText).toBe("답");
  });
});
