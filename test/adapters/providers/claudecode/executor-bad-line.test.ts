import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-712 — stdout 줄이 JSON 이 아니거나 레코드가 아니면(null·배열) 그 줄만 건너뛰고 run 은 이어진다.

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

/** Emits each of `lines` followed by a newline on stdout, then closes with code 0. */
function childEmitting(lines: string[]): Child {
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
  return child;
}
const asSpawn = (c: Child) => c as unknown as ReturnType<typeof spawn>;

const resultLine = JSON.stringify({
  type: "result",
  subtype: "success",
  result: "답",
  is_error: false,
  usage: { input_tokens: 10, output_tokens: 5 },
});
const assistantLine = JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "text", text: "쓰는 중" }], usage: { input_tokens: 7, cache_read_input_tokens: 3 } },
});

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

const unparseable = (logger: InMemoryStructuredLogger) =>
  logger.snapshot().filter((e) => e.level === "warn" && e.event === "claudecode.stream.unparseable_line");

async function runWith(lines: string[], logger = new InMemoryStructuredLogger()) {
  mockSpawn.mockReturnValue(asSpawn(childEmitting(lines)));
  const chunks: string[] = [];
  const out = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(
    makeInput({ onChunk: (t) => chunks.push(t) }),
  );
  return { out, chunks, logger };
}

describe("ClaudeCodeAttemptExecutor — 레코드가 아닌 stdout 줄 (T-712)", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  it("T712-E1 null·배열 줄을 건너뛰어도 텍스트·usage 는 깨끗한 스트림과 같다", async () => {
    const clean = await runWith([claudeInitLine(), assistantLine, resultLine]);
    const noisy = await runWith([claudeInitLine(), assistantLine, "null", "[1]", resultLine]);
    expect(noisy.out.assistantText).toBe(clean.out.assistantText);
    expect(noisy.out.usage).toEqual(clean.out.usage);
    expect(noisy.chunks).toEqual(clean.chunks);
  });

  it("T712-E2 run 당 첫 건만 reason·length 로 경고한다 — 이벤트 이름은 그대로, 본문은 없다", async () => {
    const { logger } = await runWith([claudeInitLine(), "plain text one", "plain two", "null", resultLine]);
    const warns = unparseable(logger);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ reason: "not-json", length: "plain text one".length });
    expect(JSON.stringify(logger.snapshot())).not.toContain("plain text one");
  });

  it("T712-E2b 첫 버린 줄이 null 이면 reason 은 not-record", async () => {
    const { logger } = await runWith([claudeInitLine(), "null", "plain", resultLine]);
    expect(unparseable(logger).map((e) => ({ reason: e["reason"], length: e["length"] }))).toEqual([{ reason: "not-record", length: 4 }]);
  });

  it("T712-E3 run 마다 다시 한 번 경고한다", async () => {
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger });
    mockSpawn.mockReturnValueOnce(asSpawn(childEmitting([claudeInitLine(), "plain", resultLine])));
    await executor.execute(makeInput());
    mockSpawn.mockReturnValueOnce(asSpawn(childEmitting([claudeInitLine(), "plain", resultLine])));
    await executor.execute(makeInput({ runId: "run-2" }));
    expect(unparseable(logger)).toHaveLength(2);
  });

  it.each([[[1]], [null], ["str"]])("T712-E4 message·modelUsage·usage 가 %j 면 없는 것으로 읽고 run 을 마친다", async (bad) => {
    const lines = [
      claudeInitLine(),
      JSON.stringify({ type: "assistant", message: bad }),
      JSON.stringify({ type: "assistant", message: { content: [null, "x", { type: "text", text: "남는 글" }], usage: bad } }),
      JSON.stringify({ type: "user", message: bad }),
      JSON.stringify({ type: "result", subtype: "success", result: "답", is_error: false, usage: bad, modelUsage: bad }),
    ];
    const { out, chunks } = await runWith(lines);
    expect(out.assistantText).toBe("남는 글");
    expect(chunks).toEqual(["남는 글"]);
  });
});
