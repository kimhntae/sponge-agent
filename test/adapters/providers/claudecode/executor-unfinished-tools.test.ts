import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-1280 — CLI 가 tool_result 없이 result 로 끝낸 도구 호출은 빈 결과로 보고하지 않는다.
// 그 호출은 런타임에 "시작됨"으로 남아 recordUnfinishedTools 가 cutOff 를 단다(런타임 쪽은 runtime-tool-lines TL10·TL13).

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));

import { spawn } from "node:child_process";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
const mockSpawn = vi.mocked(spawn);

type Child = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  pid: number;
  kill: ReturnType<typeof vi.fn>;
};

function childEmitting(lines: string[]): ReturnType<typeof spawn> {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.pid = 4242;
  child.kill = vi.fn();
  setImmediate(() => {
    for (const line of lines) child.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
    child.emit("close", 0);
  });
  return child as unknown as ReturnType<typeof spawn>;
}

const toolUse = (name: string, input: Record<string, unknown>, id: string) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const toolResult = (id: string, content: string) =>
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: false }] } });
const success = JSON.stringify({
  type: "result", subtype: "success", result: "답", is_error: false, usage: { input_tokens: 10, output_tokens: 5 },
});
const failure = JSON.stringify({ type: "result", subtype: "error", result: "fail", is_error: true });

const sessionKey = normalizeStoreSessionKey("project:main:t1280");

function makeInput(overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-claude-sonnet-4-5",
    history: [], turn: "hello",
    sessionKey,
    abortSignal: new AbortController().signal, workingDir: "/tmp",
    ...overrides,
  };
}

const unfinishedWarns = (logger: InMemoryStructuredLogger) =>
  logger.snapshot().filter((e) => e.level === "warn" && e.event === "claudecode.executor.tools-unfinished");

describe("ClaudeCodeAttemptExecutor — 결과 없이 끝난 도구 호출 (T-1280)", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  it("UT1 result(success) 로 끝나면 남은 호출에 onToolResult 를 부르지 않는다", async () => {
    mockSpawn.mockReturnValue(childEmitting([claudeInitLine(), toolUse("bash", { command: "sleep 100" }, "tu_1"), success]));
    const onToolCall = vi.fn();
    const onToolResult = vi.fn();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
    await executor.execute(makeInput({ onToolCall, onToolResult }));
    expect(onToolCall).toHaveBeenCalledTimes(1);
    expect(onToolCall).toHaveBeenCalledWith("tu_1", "bash", { command: "sleep 100" });
    expect(onToolResult).not.toHaveBeenCalled();
  });

  it("UT2 result(is_error) 로 reject 될 때도 남은 호출에 onToolResult 를 부르지 않는다", async () => {
    mockSpawn.mockReturnValue(childEmitting([claudeInitLine(), toolUse("bash", { command: "x" }, "tu_1"), failure]));
    const onToolResult = vi.fn();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
    await expect(executor.execute(makeInput({ onToolResult }))).rejects.toThrow();
    expect(onToolResult).not.toHaveBeenCalled();
  });

  it("UT3 결과를 받은 호출만 보고하고, 받지 못한 호출은 보고하지 않는다", async () => {
    mockSpawn.mockReturnValue(childEmitting([
      claudeInitLine(),
      toolUse("bash", { command: "echo hi" }, "tu_1"),
      toolResult("tu_1", "hi"),
      toolUse("read_file", { path: "a" }, "tu_2"),
      success,
    ]));
    const onToolResult = vi.fn();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
    await executor.execute(makeInput({ onToolResult }));
    expect(onToolResult.mock.calls).toEqual([["tu_1", "hi", false]]);
  });

  it("UT4 남은 호출이 있으면 tools-unfinished 경고 1건 — 도구 이름들과 세션 키", async () => {
    mockSpawn.mockReturnValue(childEmitting([
      claudeInitLine(),
      toolUse("bash", { command: "a" }, "tu_1"),
      toolUse("read_file", { path: "b" }, "tu_2"),
      success,
    ]));
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger });
    await executor.execute(makeInput());
    const warns = unfinishedWarns(logger);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ toolNames: ["bash", "read_file"], sessionKey });
  });

  it("UT5 남은 호출이 없으면 tools-unfinished 경고가 없다", async () => {
    mockSpawn.mockReturnValue(childEmitting([claudeInitLine(), toolUse("bash", { command: "a" }, "tu_1"), toolResult("tu_1", "ok"), success]));
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger });
    await executor.execute(makeInput());
    expect(unfinishedWarns(logger)).toHaveLength(0);
  });

  it("UT7 (T-1248) 이름이 다른 끊긴 호출 셋 — toolNames 는 tool_use 순서대로 그 이름들이고 \"tool\" 이 없다", async () => {
    mockSpawn.mockReturnValue(childEmitting([
      claudeInitLine(),
      toolUse("bash", { command: "a" }, "tu_1"),
      toolUse("read_file", { path: "b" }, "tu_2"),
      toolUse("grep", { q: "c" }, "tu_3"),
      success,
    ]));
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger });
    await executor.execute(makeInput());
    const warns = unfinishedWarns(logger);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ toolNames: ["bash", "read_file", "grep"] });
    expect(warns[0]!["toolNames"]).not.toContain("tool");
  });
});
