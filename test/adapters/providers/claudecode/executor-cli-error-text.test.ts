// T-1991 — CLI 가 스스로 쓴 오류 줄은 모델의 답이 아니다: 조각·첫 토큰 시간·문맥 점유에 들지 않고 경고 로그에만 남는다.
// 줄의 모양은 2026-12-13 실측(claude 2.1.346)이다. 실행의 끝은 여전히 `result` 줄(없으면 프로세스 종료)이 정한다.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput, AttemptOutput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import {
  CLI_REFUSED_TEXT,
  assistantTextLine,
  connectionFailedLine,
  failedResultLine,
  successResultLine,
  syntheticErrorLine,
  toolResultLine,
  toolUseLine,
} from "../../../helpers/claudecode-lines.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { fakeClaudeChild } from "../../../helpers/fake-claude-child.js";

const SESSION_KEY = "project:main:cron:abc";
const ZERO_USAGE = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
/** An assistant line as the CLI writes it for the model's own answer. */
const modelLine = (text: string, message: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: "assistant", message: { model: "claude-haiku-5-5", content: [{ type: "text", text }], ...message } });

type Seen = {
  readonly output?: AttemptOutput;
  readonly error?: unknown;
  readonly chunks: string[];
  readonly tools: unknown[];
  readonly logger: InMemoryStructuredLogger;
};

async function run(lines: string[], opts: { exitCode?: number; input?: Partial<AttemptInput>; warmIdleMs?: number } = {}): Promise<Seen> {
  vi.mocked(spawn).mockReturnValueOnce(
    fakeClaudeChild([[claudeInitLine(), ...lines]], opts.exitCode) as ReturnType<typeof spawn>,
  );
  const logger = new InMemoryStructuredLogger();
  const chunks: string[] = [];
  const tools: unknown[] = [];
  const executor = new ClaudeCodeAttemptExecutor({
    childFilesDir: CHILD_FILES_DIR,
    mcp: stubMcp(),
    locale: "ko",
    logger,
    ...(opts.warmIdleMs !== undefined ? { warmIdleMs: opts.warmIdleMs } : {}),
  });
  const settled = await Promise.resolve(
    executor.execute({
      runId: "r1",
      sessionId: "s1",
      attempt: 1,
      provider: "claudecode",
      model: "cc-haiku",
      history: [],
      turn: "hello",
      sessionKey: normalizeStoreSessionKey(SESSION_KEY),
      abortSignal: new AbortController().signal, workingDir: "/tmp",
      onChunk: (text) => void chunks.push(text),
      onToolCall: (...args) => void tools.push(["call", ...args]),
      onToolResult: (...args) => {
        tools.push(["result", ...args]);
        return undefined;
      },
      ...opts.input,
    }),
  ).then((output) => ({ output }), (error: unknown) => ({ error }));
  return { ...settled, chunks, tools, logger };
}

const logged = (seen: Seen, event: string) => seen.logger.snapshot().filter((entry) => entry.event === event);
const cliErrors = (seen: Seen) => logged(seen, "claudecode.stream.cli_error");

beforeEach(() => void vi.mocked(spawn).mockReset());

describe("CLI 가 쓴 오류 줄과 claudecode 실행기 (T-1991)", () => {
  it("E1·L1 실패한 실행: 조각·첫 토큰 시간이 없고 오류는 그대로이며 글은 경고 로그에 있다", async () => {
    const seen = await run([syntheticErrorLine(), connectionFailedLine()]);
    const plain = await run([connectionFailedLine()]);
    expect(seen.chunks).toEqual([]);
    expect(logged(seen, "provider.ttft")).toEqual([]);
    expect(seen.error).toBeInstanceOf(Error);
    expect(seen.error).toEqual(plain.error);
    expect((seen.error as Error).constructor).toBe((plain.error as Error).constructor);
    expect(cliErrors(seen)).toHaveLength(1);
    expect(cliErrors(seen)[0]?.level).toBe("warn");
    expect(JSON.stringify(cliErrors(seen)[0])).toContain(SESSION_KEY);
    expect(JSON.stringify(cliErrors(seen)[0])).toContain(CLI_REFUSED_TEXT);
    expect(cliErrors(await run([syntheticErrorLine(), syntheticErrorLine(), connectionFailedLine()]))).toHaveLength(2);
  });

  it("E2 synthetic 이지만 오류 표시가 없는 줄(로컬 명령의 출력)은 지금처럼 답이다", async () => {
    const text = "Total cost: $0.0000";
    const seen = await run([modelLine(text, { model: "<synthetic>" }), successResultLine(text)]);
    expect(seen.chunks).toEqual([text]);
    expect(seen.output?.assistantText).toBe(text);
    expect(cliErrors(seen)).toEqual([]);
  });

  it("E3 모델이 같은 글로 답하면 답이다", async () => {
    const seen = await run([modelLine(CLI_REFUSED_TEXT), successResultLine(CLI_REFUSED_TEXT)]);
    expect(seen.chunks).toEqual([CLI_REFUSED_TEXT]);
    expect(seen.output?.assistantText).toBe(CLI_REFUSED_TEXT);
    expect(cliErrors(seen)).toEqual([]);
  });

  const errorWithUsage = syntheticErrorLine(CLI_REFUSED_TEXT, { usage: ZERO_USAGE });
  const answerWithUsage = modelLine("답", { usage: { ...ZERO_USAGE, input_tokens: 70, cache_read_input_tokens: 30 } });
  it.each([
    ["앞", [errorWithUsage, answerWithUsage]],
    ["뒤", [answerWithUsage, errorWithUsage]],
  ])("E4 오류 줄이 모델 글 %s에 있어도 이어서 성공한 답은 그대로다", async (_where, lines) => {
    const seen = await run([...lines, successResultLine("답")]);
    expect(seen.output?.assistantText).toBe("답");
    expect(seen.output?.usage?.contextOccupiedTokens).toBe(100);
    expect(seen.chunks).toEqual(["답"]);
    expect(logged(seen, "provider.ttft")).toHaveLength(1);
    expect(cliErrors(seen)).toHaveLength(1);
  });

  it.each([0, 1])("E5 result 없이 코드 %i 로 끝나도 실패로 끝난다", async (exitCode) => {
    const seen = await run([syntheticErrorLine()], { exitCode });
    expect(seen.error).toBeInstanceOf(Error);
    expect((seen.error as Error).message).not.toBe("");
    expect(seen.chunks).toEqual([]);
    expect(cliErrors(seen)).toHaveLength(1);
    expect(logged(seen, "claudecode.executor.no-result")).toHaveLength(exitCode === 0 ? 1 : 0);
  });

  it("E6 이미 나간 모델의 조각은 남는다", async () => {
    const seen = await run([assistantTextLine("부분"), syntheticErrorLine(), failedResultLine()]);
    const plain = await run([assistantTextLine("부분"), failedResultLine()]);
    expect(seen.chunks).toEqual(["부분"]);
    expect(seen.chunks).toEqual(plain.chunks);
    expect(seen.error).toEqual(plain.error);
  });

  it("E7 도구 뒤에 온 오류 줄은 도구 기록을 바꾸지 않는다", async () => {
    const tool = [toolUseLine("t1"), toolResultLine("t1", "ok")];
    const seen = await run([...tool, syntheticErrorLine(), failedResultLine()]);
    const plain = await run([...tool, failedResultLine()]);
    expect(seen.tools).toHaveLength(2);
    expect(seen.tools).toEqual(plain.tools);
    expect(seen.chunks).toEqual([]);
  });

  it("E8 오류 줄 뒤에 사용자가 중단하면 중단으로 끝난다", async () => {
    const controller = new AbortController();
    // A kept process stays alive after the line, so only the abort can end the turn.
    const pending = run([syntheticErrorLine()], {
      warmIdleMs: 60_000,
      input: { sessionKey: normalizeStoreSessionKey("project:main:main"), abortSignal: controller.signal },
    });
    await vi.waitFor(() => expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    const seen = await pending;
    expect(seen.error).toMatchObject({ name: "AbortError" });
    expect(seen.chunks).toEqual([]);
    expect(cliErrors(seen)).toHaveLength(1);
  });

  it("L2 긴 오류 글은 300자까지만 로그에 남는다", async () => {
    const long = "가".repeat(1_000);
    const line = JSON.stringify(cliErrors(await run([syntheticErrorLine(long), failedResultLine()]))[0]);
    expect(line).toContain("가".repeat(200));
    expect(line).not.toContain("가".repeat(301));
  });
});
