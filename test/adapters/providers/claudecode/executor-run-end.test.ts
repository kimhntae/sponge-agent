import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { CATALOGS } from "../../../../src/contracts/copy/catalogs.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-546 — claudecode run 이 끝나는 길: result 없이 code 0, 줄바꿈 없는 마지막 result 줄, 시작 전 abort, 끝난 뒤의 abort.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));

import { spawn } from "node:child_process";
import { writeFile, unlink } from "node:fs/promises";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
const mockSpawn = vi.mocked(spawn);

type Child = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  pid: number;
  kill: ReturnType<typeof vi.fn>;
};

/** Emits `raw` as stdout chunks exactly as given (no newline added), then `close` with `code` (null: none). */
function childEmitting(raw: string[], code: number | null = 0): Child {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.pid = 4242;
  child.kill = vi.fn();
  setImmediate(() => {
    for (const chunk of raw) child.stdout.emit("data", Buffer.from(chunk, "utf8"));
    if (code !== null) child.emit("close", code);
  });
  return child;
}

const resultLine = JSON.stringify({
  type: "result",
  subtype: "success",
  result: "답",
  is_error: false,
  usage: { input_tokens: 10, output_tokens: 5 },
});
const initChunk = claudeInitLine() + "\n";
const assistantLine = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "쓰는 중" }] } });

function makeInput(overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-claude-sonnet-4-5",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal, workingDir: "/tmp",
    ...overrides,
  };
}

const noResultWarns = (logger: InMemoryStructuredLogger) =>
  logger.snapshot().filter((e) => e.level === "warn" && e.event === "claudecode.executor.no-result");

const asSpawn = (c: Child) => c as unknown as ReturnType<typeof spawn>;

describe("ClaudeCodeAttemptExecutor — run 종료 경로 (T-546)", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
    vi.mocked(writeFile).mockClear();
    vi.mocked(unlink).mockClear();
  });

  // T-1226 — CLI 는 턴 종료 사유를 주지 않는다: 성공 result 의 글이 비면 빈 답(cutOff empty)이다.
  const success = (fields: Record<string, unknown>) =>
    JSON.stringify({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 }, ...fields }) + "\n";
  const runOnce = () =>
    new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger: new InMemoryStructuredLogger() }).execute(makeInput());

  it("CC1 성공 + result \"\" → cutOff empty", async () => {
    mockSpawn.mockReturnValue(asSpawn(childEmitting([initChunk, success({ result: "" })])));
    expect((await runOnce()).cutOff).toBe("empty");
  });

  it.each([
    ["공백뿐", { result: "  \n" }],
    ["result 없음", {}],
  ])("CC2 성공 + %s → cutOff empty", async (_label, fields) => {
    mockSpawn.mockReturnValue(asSpawn(childEmitting([initChunk, success(fields)])));
    expect((await runOnce()).cutOff).toBe("empty");
  });

  it("CC3 성공 + result \"ok\" → cutOff 없음, 글 그대로", async () => {
    mockSpawn.mockReturnValue(asSpawn(childEmitting([initChunk, success({ result: "ok" })])));
    const out = await runOnce();
    expect(out.cutOff).toBeUndefined();
    expect(out.assistantText).toBe("ok");
  });

  it("CC4 회귀: 오류 result → 지금처럼 reject", async () => {
    mockSpawn.mockReturnValue(
      asSpawn(childEmitting([JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" }) + "\n"])),
    );
    await expect(runOnce()).rejects.toThrow();
  });

  it("C1 result 없이 code 0 → endedWithoutResult 로 reject, no-result 경고 1회", async () => {
    mockSpawn.mockReturnValue(asSpawn(childEmitting([initChunk, assistantLine + "\n"])));
    const logger = new InMemoryStructuredLogger();
    const run = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(makeInput());
    await expect(run).rejects.toThrow(CATALOGS.ko.claudecode.endedWithoutResult);
    expect(noResultWarns(logger)).toHaveLength(1);
  });

  it("C2 줄바꿈 없는 마지막 result 줄 + code 0 → 그 result 로 resolve", async () => {
    mockSpawn.mockReturnValue(asSpawn(childEmitting([initChunk, assistantLine + "\n", resultLine])));
    const logger = new InMemoryStructuredLogger();
    const out = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(makeInput());
    expect(out.assistantText).toBe("쓰는 중");
    expect(out.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    expect(noResultWarns(logger)).toHaveLength(0);
  });

  it("C3 줄바꿈으로 끝나는 result 줄 + code 0 → resolve 1회, no-result 없음", async () => {
    mockSpawn.mockReturnValue(asSpawn(childEmitting([initChunk, resultLine + "\n"])));
    const logger = new InMemoryStructuredLogger();
    const out = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(makeInput());
    expect(out.assistantText).toBe("답");
    expect(noResultWarns(logger)).toHaveLength(0);
  });

  it("C4 줄바꿈 없는 마지막 조각이 result 가 아님 + code 0 → endedWithoutResult reject", async () => {
    mockSpawn.mockReturnValue(asSpawn(childEmitting([initChunk, assistantLine])));
    const logger = new InMemoryStructuredLogger();
    const run = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(makeInput());
    await expect(run).rejects.toThrow(CATALOGS.ko.claudecode.endedWithoutResult);
    expect(noResultWarns(logger)).toHaveLength(1);
  });

  it("C5 code ≠ 0 (result 없음) → 기존 비정상 종료 오류, endedWithoutResult 아님", async () => {
    mockSpawn.mockReturnValue(asSpawn(childEmitting([initChunk, assistantLine + "\n"], 1)));
    const logger = new InMemoryStructuredLogger();
    const err = await Promise.resolve(new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(makeInput())).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("code 1");
    expect((err as Error).message).not.toContain(CATALOGS.ko.claudecode.endedWithoutResult);
    expect(noResultWarns(logger)).toHaveLength(0);
  });

  it("C6 시작 전에 이미 abort → spawn 0회, AbortError, 임시 시스템 프롬프트 파일 삭제", async () => {
    const ac = new AbortController();
    ac.abort();
    const longPrompt = "s".repeat(5000);
    const run = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(
      makeInput({ abortSignal: ac.signal, systemContext: { stable: longPrompt } as AttemptInput["systemContext"] }),
    );
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(mockSpawn).not.toHaveBeenCalled();
    const written = vi.mocked(writeFile).mock.calls.map((c) => String(c[0])).filter((p) => p.includes("sponge-sp-"));
    expect(written).toHaveLength(1);
    expect(vi.mocked(unlink).mock.calls.map((c) => String(c[0]))).toContain(written[0]);
  });

  it("C7 attempt 1 이 끝난 뒤 같은 signal 이 abort 돼도 끝난 프로세스를 kill 하지 않는다", async () => {
    const ac = new AbortController();
    const child = childEmitting([initChunk, resultLine + "\n"]);
    mockSpawn.mockReturnValue(asSpawn(child));
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput({ abortSignal: ac.signal }));
    ac.abort();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("C8 실행 중 abort 뒤 code 0 → AbortError, endedWithoutResult 아님", async () => {
    const ac = new AbortController();
    const child = childEmitting([initChunk, assistantLine + "\n"], null);
    mockSpawn.mockReturnValue(asSpawn(child));
    const logger = new InMemoryStructuredLogger();
    const run = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(makeInput({ abortSignal: ac.signal }));
    setImmediate(() => setImmediate(() => {
      ac.abort();
      child.emit("close", 0);
    }));
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(noResultWarns(logger)).toHaveLength(0);
  });
});
