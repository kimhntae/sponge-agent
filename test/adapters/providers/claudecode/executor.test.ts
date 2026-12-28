import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import {
  ClaudeCodeAttemptExecutor,
  MCP_TOOL_TIMEOUT_MS,
  withMcpToolTimeout,
} from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { UsageAggregator } from "../../../../src/platform/observability/usage.js";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  // The one-shot folder check (T-1884): an empty folder.
  readdir: vi.fn().mockResolvedValue([]),
}));

import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { CHILD_FILES_DIR, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { recordToolCallbacks } from "../../../helpers/tool-callback-recorder.js";
import { oneshotFolder } from "../../../helpers/work-folders.js";
const mockSpawn = vi.mocked(spawn);
/** The fixed one-shot folder the assembly passes (T-1884); fs is fake here, so it is never made. */
const ONESHOT_DIR = "/data/state/cli-work/oneshot";

function makeInput(overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-claude-sonnet-4-5",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal, ...(overrides.toolsDisabled === true ? {} : { workingDir: "/tmp" }),
    ...overrides,
  };
}

/** `closeCode: null` sends no `close` — a process that never started (spawn `error`) does not exit with 0. */
function makeChildMock(lines: string[], closeCode: number | null = 0) {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
    pid: number;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.pid = 12345;
  // executor가 abort·격리 위반 시 호출한다. 없으면 핸들러에서 예외가 나 프로미스가
  // 영원히 미해결로 남는다(타임아웃으로만 드러남).
  child.kill = vi.fn();

  // emit lines after the executor's async setup (await _buildSystemPromptArgs) completes
  setImmediate(() => {
    for (const line of lines) {
      stdout.emit("data", Buffer.from(line + "\n", "utf8"));
    }
    if (closeCode !== null) child.emit("close", closeCode);
  });

  return child;
}

function makeResultLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    result: "hello",
    is_error: false,
    usage: { input_tokens: 100, output_tokens: 50 },
    ...overrides,
  });
}

function makeToolUseLine(name: string, input: Record<string, unknown>, id = "tu_1"): string {
  return JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
}

function makeToolResultLine(toolUseId: string, content: string, isError = false): string {
  return JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }] },
  });
}

// 자동 압축 입력(F-4)·사용량 집계(F-2) — 2026-09-29 클라우드 점검 TC-CHAT-09 ❌·TC-DASH-02 🟡.
describe("ClaudeCodeAttemptExecutor — 컨텍스트 점유·사용량 집계", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  const assistantWithUsage = (usage: Record<string, unknown>, text = "t") =>
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }], usage } });

  const twoBlockRun = () =>
    makeChildMock([
      makeInitLine(),
      assistantWithUsage({ input_tokens: 1 }, "블록1"),
      assistantWithUsage({ input_tokens: 1 }, "블록2"),
      makeResultLine(),
    ]) as unknown as ReturnType<typeof spawn>;

  it("CK-33 TTFT 는 block 입도로 로그와 집계에 한 번 남는다 — executor 가 넘긴 값", async () => {
    mockSpawn.mockReturnValue(twoBlockRun());
    const logger = new InMemoryStructuredLogger();
    const usageAggregator = new UsageAggregator();
    const chunks: string[] = [];
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger, usageAggregator }).execute(
      makeInput({ onChunk: (text) => chunks.push(text) }),
    );
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.join("")).toContain("블록1");
    expect(chunks.join("")).toContain("블록2");
    const ttft = logger.snapshot().filter((e) => e.event === "provider.ttft");
    expect(ttft).toHaveLength(1);
    expect(ttft[0]).toMatchObject({ provider: "claudecode", granularity: "block" });
    expect(usageAggregator.listTtft()).toHaveLength(1);
    expect(usageAggregator.listTtft()[0]).toMatchObject({ provider: "claudecode", granularity: "block", sampleCount: 1 });
    expect(usageAggregator.list()).toHaveLength(1);
    expect(usageAggregator.list()[0]).toMatchObject({ totalInputTokens: 100, totalOutputTokens: 50, sampleCount: 1 });
  });

  it("CK-33 집계를 주입하지 않아도 출력은 전달되고 TTFT 로그는 남는다", async () => {
    mockSpawn.mockReturnValue(twoBlockRun());
    const logger = new InMemoryStructuredLogger();
    const chunks: string[] = [];
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(
      makeInput({ onChunk: (text) => chunks.push(text) }),
    );
    expect(chunks.join("")).toContain("블록1");
    expect(chunks.join("")).toContain("블록2");
    expect(logger.snapshot().filter((e) => e.event === "provider.ttft")).toHaveLength(1);
  });

  it("마지막 assistant 호출의 input+cache가 contextOccupiedTokens가 된다 (result 합계가 아니다)", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([
        makeInitLine(),
        assistantWithUsage({ input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 5 }),
        assistantWithUsage({ input_tokens: 20, cache_read_input_tokens: 3000, cache_creation_input_tokens: 7 }),
        makeResultLine({ usage: { input_tokens: 30, output_tokens: 40, cache_read_input_tokens: 4000 } }),
      ]) as unknown as ReturnType<typeof spawn>,
    );
    const result = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());
    expect(result.usage?.contextOccupiedTokens).toBe(20 + 3000 + 7);
    expect(result.usage?.inputTokens).toBe(30);
  });

  it("claude를 띄울 때 MCP 도구 제한(MCP_TOOL_TIMEOUT)을 늘려 둔다 — 60초 기본값이 끝난 도구를 실패로 보고하게 한다", async () => {
    vi.stubEnv("MCP_TOOL_TIMEOUT", undefined);
    mockSpawn.mockReturnValue(makeChildMock([makeInitLine(), makeResultLine()]) as unknown as ReturnType<typeof spawn>);
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());
    const options = mockSpawn.mock.calls.at(-1)![2] as { env?: NodeJS.ProcessEnv };
    expect(options.env?.["MCP_TOOL_TIMEOUT"]).toBe(String(MCP_TOOL_TIMEOUT_MS));
  });

  it("C20 claude 에 sponge 비밀을 넘기지 않는다 — 사용자 env 와 MCP_TOOL_TIMEOUT 은 넘긴다 (T-097)", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "fake-anthropic");
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", "fake-gw");
    vi.stubEnv("GH_TOKEN", "fake-gh");
    vi.stubEnv("MCP_TOOL_TIMEOUT", undefined);
    try {
      mockSpawn.mockReturnValue(makeChildMock([makeInitLine(), makeResultLine()]) as unknown as ReturnType<typeof spawn>);
      await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());
      const env = (mockSpawn.mock.calls.at(-1)![2] as { env?: NodeJS.ProcessEnv }).env!;
      expect("ANTHROPIC_API_KEY" in env).toBe(false);
      expect("SPONGE_GATEWAY_TOKEN" in env).toBe(false);
      expect(env["GH_TOKEN"]).toBe("fake-gh");
      expect(env["PATH"]).toBe(process.env["PATH"]);
      expect(env["MCP_TOOL_TIMEOUT"]).toBe(String(MCP_TOOL_TIMEOUT_MS));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("C21 사용자가 정한 MCP_TOOL_TIMEOUT 은 spawn env 에서도 그대로다", async () => {
    vi.stubEnv("MCP_TOOL_TIMEOUT", "5000");
    try {
      mockSpawn.mockReturnValue(makeChildMock([makeInitLine(), makeResultLine()]) as unknown as ReturnType<typeof spawn>);
      await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());
      const env = (mockSpawn.mock.calls.at(-1)![2] as { env?: NodeJS.ProcessEnv }).env!;
      expect(env["MCP_TOOL_TIMEOUT"]).toBe("5000");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("사용자가 MCP_TOOL_TIMEOUT을 정해 두었으면 덮어쓰지 않는다", () => {
    expect(withMcpToolTimeout({ MCP_TOOL_TIMEOUT: "5000" })["MCP_TOOL_TIMEOUT"]).toBe("5000");
    expect(withMcpToolTimeout({})["MCP_TOOL_TIMEOUT"]).toBe(String(MCP_TOOL_TIMEOUT_MS));
  });

  it.each([
    ["X1 보통 대화 run", {}, undefined, "1000"],
    ["X2 사용자가 5 로 정한 보통 대화 run", {}, "5", "5"],
    ["X3 도구 꺼진 한 번짜리 호출", { toolsDisabled: true }, undefined, "1000"],
  ])("T-2001 %s — claude 의 '한마디 하라' 안내 변수를 MCP 도구 제한과 함께 넘긴다", async (_name, over, userValue, expected) => {
    vi.stubEnv("CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS", userValue);
    vi.stubEnv("MCP_TOOL_TIMEOUT", undefined);
    try {
      const toolless = "toolsDisabled" in over;
      const init = toolless ? makeInitLine({ tools: [], mcp_servers: [] }) : makeInitLine();
      mockSpawn.mockReturnValue(makeChildMock([init, makeResultLine()]) as unknown as ReturnType<typeof spawn>);
      await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", oneshotWorkFolder: oneshotFolder(ONESHOT_DIR) }).execute(
        makeInput(over),
      );
      const env = (mockSpawn.mock.calls.at(-1)![2] as { env?: NodeJS.ProcessEnv }).env!;
      expect(env["CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS"]).toBe(expected);
      expect(env["MCP_TOOL_TIMEOUT"]).toBe(String(MCP_TOOL_TIMEOUT_MS));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["보통 대화 run", {}],
    ["도구 꺼진 한 번짜리 호출", { toolsDisabled: true }],
  ])("PM-06 B1 T-2236 %s — 사용자가 0 으로 정했어도 글 속 @경로 펼침을 끈 환경으로 뜬다", async (_name, over) => {
    vi.stubEnv("CLAUDE_CODE_DISABLE_ATTACHMENTS", "0");
    try {
      const init = "toolsDisabled" in over ? makeInitLine({ tools: [], mcp_servers: [] }) : makeInitLine();
      mockSpawn.mockReturnValue(makeChildMock([init, makeResultLine()]) as unknown as ReturnType<typeof spawn>);
      await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", oneshotWorkFolder: oneshotFolder(ONESHOT_DIR) }).execute(
        makeInput(over),
      );
      const env = (mockSpawn.mock.calls.at(-1)![2] as { env?: NodeJS.ProcessEnv }).env!;
      expect(env["CLAUDE_CODE_DISABLE_ATTACHMENTS"]).toBe("1");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("assistant 메시지에 usage가 없으면 점유를 판단하지 않는다(undefined)", async () => {
    mockSpawn.mockReturnValue(makeChildMock([makeInitLine(), makeResultLine()]) as unknown as ReturnType<typeof spawn>);
    const result = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());
    expect(result.usage).toBeDefined();
    expect(result.usage?.contextOccupiedTokens).toBeUndefined();
  });

  // T-085 — result 줄의 입력이 0 이어도 출력·캐시가 보고되면 usage 가 실린다 (inputTokens 는 캐시를 더하지 않은 값 그대로).
  it("C1: result 입력 0 + 출력 > 0 → usage 가 있고 inputTokens 는 0", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([makeInitLine(), makeResultLine({ usage: { input_tokens: 0, output_tokens: 12 } })]) as unknown as ReturnType<typeof spawn>,
    );
    const result = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());
    expect(result.usage).toMatchObject({ inputTokens: 0, outputTokens: 12 });
  });

  it("C2: result 입력·출력 0 + 캐시 읽기 > 0 → usage 가 있고 inputTokens 는 캐시를 더하지 않는다", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([
        makeInitLine(),
        assistantWithUsage({ input_tokens: 0, cache_read_input_tokens: 4000 }),
        makeResultLine({ usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 4000 } }),
      ]) as unknown as ReturnType<typeof spawn>,
    );
    const result = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());
    expect(result.usage).toBeDefined();
    expect(result.usage?.inputTokens).toBe(0);
    expect(result.usage?.contextOccupiedTokens).toBe(4000);
  });

  it("usageAggregator에 cc- 접두 모델·세션 키·캐시 토큰으로 기록한다", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([
        makeInitLine(),
        makeResultLine({
          usage: { input_tokens: 30, output_tokens: 40, cache_read_input_tokens: 4000, cache_creation_input_tokens: 9 },
        }),
      ]) as unknown as ReturnType<typeof spawn>,
    );
    const usageAggregator = new UsageAggregator();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", usageAggregator }).execute(makeInput());
    expect(usageAggregator.list()).toEqual([
      expect.objectContaining({
        sessionKey: "project:main:test",
        model: "cc-claude-sonnet-4-5",
        totalInputTokens: 30,
        totalOutputTokens: 40,
        totalCacheReadTokens: 4000,
        totalCacheWriteTokens: 9,
        sampleCount: 1,
      }),
    ]);
  });

  it("modelUsage의 실제 컨텍스트 창을 요청 모델 ID로 알려 준다 (별칭 → 실측값)", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([
        makeInitLine(),
        makeResultLine({
          modelUsage: {
            "claude-sonnet-5-5": { contextWindow: 1_000_000, inputTokens: 10 },
            "claude-haiku-4-5-20251001": { contextWindow: 200_000, inputTokens: 1 },
          },
        }),
      ]) as unknown as ReturnType<typeof spawn>,
    );
    const onContextWindow = vi.fn();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", onContextWindow }).execute(makeInput({ model: "cc-sonnet" }));
    expect(onContextWindow).toHaveBeenCalledWith("cc-sonnet", 1_000_000);
  });

  it("modelUsage에 컨텍스트 창이 없으면 알리지 않는다", async () => {
    mockSpawn.mockReturnValue(makeChildMock([makeInitLine(), makeResultLine()]) as unknown as ReturnType<typeof spawn>);
    const onContextWindow = vi.fn();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", onContextWindow }).execute(makeInput({ model: "cc-sonnet" }));
    expect(onContextWindow).not.toHaveBeenCalled();
  });

  it("실패한 run은 집계하지 않는다", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([makeResultLine({ is_error: true, subtype: "error_during_execution" })]) as unknown as ReturnType<typeof spawn>,
    );
    const usageAggregator = new UsageAggregator();
    await expect(new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", usageAggregator }).execute(makeInput())).rejects.toThrow();
    expect(usageAggregator.list()).toEqual([]);
  });
});

describe("ClaudeCodeAttemptExecutor — usage 파싱", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  it("AC-1: result 메시지 usage.input_tokens:100 → usage.inputTokens === 100", async () => {
    mockSpawn.mockReturnValue(makeChildMock([makeInitLine(), makeResultLine()]) as unknown as ReturnType<typeof spawn>);
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
    const result = await executor.execute(makeInput());

    expect(result.usage).toBeDefined();
    expect(result.usage?.inputTokens).toBe(100);
    expect(result.usage?.outputTokens).toBe(50);
  });

  it("AC-2: result 메시지에 usage 없음 → usage === undefined", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([makeInitLine(), makeResultLine({ usage: undefined })]) as unknown as ReturnType<typeof spawn>,
    );
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
    const result = await executor.execute(makeInput());

    expect(result.usage).toBeUndefined();
  });

  it("AC-3: result 메시지에 usage.input_tokens:0 → usage === undefined", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([makeInitLine(), makeResultLine({ usage: { input_tokens: 0, output_tokens: 0 } })]) as unknown as ReturnType<typeof spawn>,
    );
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
    const result = await executor.execute(makeInput());

    expect(result.usage).toBeUndefined();
  });

  it("CT-04 (T-141): result 줄에 캐시 키가 없으면 usage 에도 캐시 키가 없다", async () => {
    mockSpawn.mockReturnValue(makeChildMock([makeInitLine(), makeResultLine()]) as unknown as ReturnType<typeof spawn>);
    const result = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());

    expect(result.usage?.inputTokens).toBe(100);
    expect("cacheReadTokens" in (result.usage ?? {})).toBe(false);
    expect("cacheWriteTokens" in (result.usage ?? {})).toBe(false);
  });

  it("CT-05 (T-141): result 줄의 캐시 읽기·쓰기를 싣고 inputTokens 에는 더하지 않는다", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([
        makeInitLine(),
        makeResultLine({
          usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1200, cache_creation_input_tokens: 300 },
        }),
      ]) as unknown as ReturnType<typeof spawn>,
    );
    const result = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());

    expect(result.usage).toMatchObject({ inputTokens: 100, cacheReadTokens: 1200, cacheWriteTokens: 300 });
  });

  it("CT-06 (T-141): 캐시 읽기만 있으면 쓰기 키는 없다", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([
        makeInitLine(),
        makeResultLine({ usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 40 } }),
      ]) as unknown as ReturnType<typeof spawn>,
    );
    const result = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());

    expect(result.usage?.cacheReadTokens).toBe(40);
    expect("cacheWriteTokens" in (result.usage ?? {})).toBe(false);
  });

  it("RT-2: usage 추가 후에도 assistantText 정상 추출", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([makeInitLine(), makeResultLine({ result: "world", usage: { input_tokens: 50, output_tokens: 25 } })]) as unknown as ReturnType<typeof spawn>,
    );
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
    const result = await executor.execute(makeInput());

    expect(result.assistantText).toBe("world");
    expect(result.usage?.inputTokens).toBe(50);
  });

  it("model에서 cc- 접두사 제거 후 usage.model에 반영", async () => {
    mockSpawn.mockReturnValue(makeChildMock([makeInitLine(), makeResultLine()]) as unknown as ReturnType<typeof spawn>);
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
    const result = await executor.execute(makeInput({ model: "cc-claude-sonnet-4-5" }));

    expect(result.usage?.model).toBe("claude-sonnet-4-5");
  });

  it("is_error=true → reject (usage 무관)", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([JSON.stringify({ type: "result", subtype: "error", result: "fail", is_error: true })]) as unknown as ReturnType<typeof spawn>,
    );
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
    await expect(executor.execute(makeInput())).rejects.toThrow("claude 실행 실패");
  });
});

describe("ClaudeCodeAttemptExecutor — 도구 호출·결과 짝짓기", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  it("tool_use → tool_result 정상 완료 시 onToolCall·onToolResult 가 name/input/result 를 한 번씩 알린다", async () => {
    mockSpawn.mockReturnValue(
      makeChildMock([
        makeInitLine(),
        makeToolUseLine("bash", { command: "echo hi" }, "tu_1"),
        makeToolResultLine("tu_1", "hi", false),
        makeResultLine(),
      ]) as unknown as ReturnType<typeof spawn>,
    );
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
    const tools = recordToolCallbacks();
    await executor.execute(makeInput(tools.callbacks));

    expect(tools.calls.map(({ name, input, result }) => ({ name, input, result }))).toEqual([
      { name: "bash", input: { command: "echo hi" }, result: "hi" },
    ]);
  });
});

// ── 툴 격리 검증 (2026-08-09, MCP 툴 주권 회수) ──────────────────────────────

function makeInitLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "system",
    subtype: "init",
    tools: ["mcp__sponge__bash", "mcp__sponge__skill_view"],
    mcp_servers: [{ name: "sponge", status: "connected" }],
    ...overrides,
  });
}

function mcpOptions() {
  const revoked: string[] = [];
  return {
    revoked,
    opts: {
      port: 12345,
      issueToken: () => "tok-1",
      revokeToken: (t: string) => revoked.push(t),
    },
  };
}

describe("ClaudeCodeAttemptExecutor — 툴 격리 검증", () => {
  beforeEach(() => vi.mocked(spawn).mockReset());

  it("sponge MCP 도구만 광고되면 run이 진행된다", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([makeInitLine(), makeResultLine()]) as never,
    );
    const { opts } = mcpOptions();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts });
    await executor.execute(makeInput());
  });

  /**
   * 첫 방어(`--tools ""`)가 틀려 네이티브가 새어 나온 상태. 이걸 잡지 못하면 그 도구의 호출은 sponge
   * 정책·스캔·훅을 통과하지 않고 아무 신호도 남지 않는다.
   */
  it("네이티브 도구가 섞이면 run을 중단한다", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([
        makeInitLine({ tools: ["mcp__sponge__bash", "Read"] }),
        makeResultLine(),
      ]) as never,
    );
    const { opts } = mcpOptions();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts });
    await expect(executor.execute(makeInput())).rejects.toThrow(/정책 밖 도구/);
  });

  /** 네이티브가 차단된 상태에서 MCP까지 죽으면 도구 0개 세션 — 조용히 무능해지는 것이다. */
  it("MCP 연결 실패 시 run을 중단한다", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([
        makeInitLine({ mcp_servers: [{ name: "sponge", status: "failed" }] }),
        makeResultLine(),
      ]) as never,
    );
    const { opts } = mcpOptions();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts });
    await expect(executor.execute(makeInput())).rejects.toThrow(/MCP 서버 연결/);
  });

  it("MCP status가 needs-auth면 복구 방법을 안내하며 중단한다 (D4)", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([
        makeInitLine({ mcp_servers: [{ name: "sponge", status: "needs-auth" }] }),
        makeResultLine(),
      ]) as never,
    );
    const { opts } = mcpOptions();
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts, logger });
    await expect(executor.execute(makeInput())).rejects.toThrow(
      /rm ~\/\.claude\/mcp-needs-auth-cache\.json/,
    );
    expect(logger.snapshot().some((e) => e.event === "claudecode.mcp.needs_auth")).toBe(true);
  });

  it("MCP는 connected인데 도구 0개면 degraded 메시지로 중단한다 (D5)", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([
        makeInitLine({ tools: [], mcp_servers: [{ name: "sponge", status: "connected" }] }),
        makeResultLine(),
      ]) as never,
    );
    const { opts } = mcpOptions();
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts, logger });
    await expect(executor.execute(makeInput())).rejects.toThrow(/레지스트리 미등록/);
    expect(logger.snapshot().some((e) => e.event === "claudecode.mcp.degraded_session")).toBe(true);
  });

  const runWithServers = (mcpServers: unknown) => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([makeInitLine({ mcp_servers: mcpServers }), makeResultLine()]) as never,
    );
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: mcpOptions().opts, logger });
    return { logger, run: executor.execute(makeInput()) };
  };

  it.each([
    ["배열 원소", [["x"]]],
    ["status 없는 객체", [{ name: "sponge" }]],
    ["name 이 문자열이 아닌 객체", [{ name: 42, status: "failed" }]],
  ])("MCP 서버 목록의 %s는 연결 실패로 중단한다", async (_label, mcpServers) => {
    const { logger, run } = runWithServers(mcpServers);
    await expect(run).rejects.toThrow(/MCP 서버 연결/);
    expect(logger.snapshot().filter((e) => e.event === "claudecode.mcp.connect_failed")).toHaveLength(1);
  });

  it.each([
    ["객체가 아닌 원소는 세지 않는다", ["sponge", null, 3, { name: "sponge", status: "connected" }]],
    ["배열이 아니면 서버 0개로 본다", { name: "sponge", status: "failed" }],
  ])("MCP 서버 목록: %s", async (_label, mcpServers) => {
    const { run } = runWithServers(mcpServers);
    await expect(run).resolves.toBeDefined();
  });

  it("MCP status가 needs-auth인 서버는 name 이 없어도 복구 방법을 안내하며 중단한다", async () => {
    const { run } = runWithServers([{ status: "needs-auth" }]);
    await expect(run).rejects.toThrow(/rm ~\/\.claude\/mcp-needs-auth-cache\.json/);
  });

  it.each([
    ["needs-auth", "claudecode.mcp.needs_auth"],
    ["failed", "claudecode.mcp.connect_failed"],
  ])("MCP %s 로그에 서버 이름이 남는다", async (status, event) => {
    const { logger, run } = runWithServers([{ name: "sponge", status }]);
    await expect(run).rejects.toThrow();
    expect(logger.snapshot().find((e) => e.event === event)).toMatchObject({ servers: ["sponge"] });
  });

  it("run 종료 시 토큰을 폐기한다", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([makeInitLine(), makeResultLine()]) as never,
    );
    const { opts, revoked } = mcpOptions();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts });
    await executor.execute(makeInput());
    expect(revoked).toEqual(["tok-1"]);
  });

  it("중단된 run에서도 토큰을 폐기한다 (누수 방지)", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([makeInitLine({ tools: ["Read"] }), makeResultLine()]) as never,
    );
    const { opts, revoked } = mcpOptions();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts });
    await expect(executor.execute(makeInput())).rejects.toThrow();
    expect(revoked).toEqual(["tok-1"]);
  });

  /**
   * T-290 C2·C4·C5 — 내장 도구는 이름 목록(`--disallowedTools`)이 아니라 `--tools ""` 로 통째로 끈다.
   * 빈 문자열은 독립 원소여야 하고(합쳐지거나 빠지면 내장 도구가 다시 켜진다), 셸을 거치면 빈 인자가 사라진다.
   */
  it("C2 spawn 인자에 mcp-config·strict·내장 도구 끄기(--tools \"\")가 들어간다", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([makeInitLine(), makeResultLine()]) as never,
    );
    const { opts } = mcpOptions();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts }).execute(makeInput());
    const args = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
    expect(args).toContain("--mcp-config");
    expect(args).toContain("--strict-mcp-config");
    const i = args.indexOf("--tools");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("");
    expect(args.filter((a) => a === "--tools")).toHaveLength(1);
    // C4 — the empty value did not swallow the next element: what follows is a flag, not a value.
    if (args[i + 2] !== undefined) expect(args[i + 2]?.startsWith("--")).toBe(true);
    const a = args.indexOf("--allowedTools");
    expect(args[a + 1]).toBe("mcp__sponge");
    expect(args).not.toContain("--disallowedTools");
    expect(args.some((x) => x.includes("Bash"))).toBe(false);
    // C5
    const spawnOpts = vi.mocked(spawn).mock.calls[0]?.[2] as { shell?: unknown } | undefined;
    expect(spawnOpts?.shell).not.toBe(true);
  });

  /**
   * T-290 C6 — 첫 방어(`--tools ""`)가 미래 CLI 에서 듣지 않아 내장 도구가 섞여도 init 검사가 중단시키고,
   * 유출 이름을 오류 로그에 남긴다.
   */
  it("C6 첫 방어가 틀려 내장 도구가 광고되면 중단하고 유출 이름을 기록한다", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([
        makeInitLine({ tools: ["mcp__sponge__bash", "mcp__sponge__read_file", "Bash"] }),
        makeResultLine(),
      ]) as never,
    );
    const { opts } = mcpOptions();
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts, logger });
    await expect(executor.execute(makeInput())).rejects.toThrow(/정책 밖 도구/);
    const violated = logger.snapshot().find((e) => e.event === "claudecode.tool_isolation.violated");
    expect(JSON.stringify(violated)).toContain("Bash");
  });

  /**
   * `--tools ""`(가용성 필터)와 **다른 축**이다. `-p`는 비대화형이라 승인 표면이 없어,
   * 허용하지 않으면 MCP 도구 호출이 "you haven't granted it yet"으로 거부된다.
   * 2026-08-09 실제 왕복 검증에서 발견 — 단위 테스트가 닿지 못하던 지점이라 여기 고정한다.
   */
  it("MCP 서버를 --allowedTools로 허용한다 (권한 축)", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([makeInitLine(), makeResultLine()]) as never,
    );
    const { opts } = mcpOptions();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts }).execute(makeInput());
    const args = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
    const idx = args.indexOf("--allowedTools");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("mcp__sponge");
  });
});

// ── toolsDisabled — 도구 없이 실행 (2026-08-28, 컴팩션 요약 경로 복구) ─────────────

/** 이번 run에서 `--mcp-config`로 넘어간 config 파일의 내용을 파싱한다. */
function writtenMcpConfig(): { mcpServers: Record<string, unknown> } | undefined {
  for (const call of vi.mocked(writeFile).mock.calls) {
    const body = call[1];
    if (typeof body !== "string") continue;
    try {
      const parsed = JSON.parse(body) as { mcpServers?: Record<string, unknown> };
      if (parsed.mcpServers) return parsed as { mcpServers: Record<string, unknown> };
    } catch {
      // config가 아닌 파일(시스템 프롬프트 등) — 다음 후보로 넘어간다.
      continue;
    }
  }
  return undefined;
}

describe("ClaudeCodeAttemptExecutor — toolsDisabled", () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    vi.mocked(writeFile).mockClear();
  });

  /**
   * 회귀 고정: 압축 요약 호출의 키(`project:<id>:compaction`)는 MCP 세션 레지스트리에 없다. 토큰을 발급하면
   * 서버가 세션을 역인하지 못해 `no_session`으로 거부하고, 그게 곧 run 중단이 된다
   * (`/compact`가 claudecode에서 100% 실패하던 원인).
   */
  it("sponge MCP 서버를 붙이지 않고 토큰도 발급하지 않는다", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([makeInitLine({ tools: [], mcp_servers: [] }), makeResultLine()]) as never,
    );
    let issued = 0;
    const executor = new ClaudeCodeAttemptExecutor({
      childFilesDir: CHILD_FILES_DIR,
      locale: "ko",
      mcp: { port: 12345, issueToken: () => { issued += 1; return "tok-1"; }, revokeToken: () => {} },
      oneshotWorkFolder: oneshotFolder(ONESHOT_DIR),
    });

    await executor.execute(makeInput({ sessionKey: normalizeStoreSessionKey("compaction"), toolsDisabled: true }));

    expect(issued).toBe(0);
    expect(writtenMcpConfig()).toEqual({ mcpServers: {} });
  });

  /**
   * 검증을 **끄지 않는다**. 서버 0개 선언으로 연결 검사를 자명하게 통과시키되, 네이티브
   * 차단은 유지해 광고 도구가 0개임이 `init`으로 검증되게 한다.
   */
  it("C3 내장 도구 끄기 인자(--tools \"\")는 유지한다", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([makeInitLine({ tools: [], mcp_servers: [] }), makeResultLine()]) as never,
    );
    const { opts } = mcpOptions();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts, oneshotWorkFolder: oneshotFolder(ONESHOT_DIR) }).execute(
      makeInput({ toolsDisabled: true }),
    );

    const args = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
    // T-290 C3 — the same `--tools ""` as the MCP branch, no name list.
    const i = args.indexOf("--tools");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("");
    if (args[i + 2] !== undefined) expect(args[i + 2]?.startsWith("--")).toBe(true);
    expect(args).not.toContain("--disallowedTools");
    expect(args).toContain("--strict-mcp-config");
    // 붙일 MCP 도구가 없으므로 권한 축은 열지 않는다.
    expect(args).not.toContain("--allowedTools");
  });

  /**
   * T-290 C7 — 첫 방어(`--tools ""`)가 틀려 네이티브가 새면 여전히 fail-closed다.
   * `"mcp"` 모드와 판정이 정반대인 지점 — 거기선 도구 0개가 실패지만 여기선 0개가 정상이고
   * 하나라도 있으면 실패다.
   */
  it("도구가 광고되면 여전히 run을 중단한다", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([
        makeInitLine({ tools: ["Read"], mcp_servers: [] }),
        makeResultLine(),
      ]) as never,
    );
    const { opts } = mcpOptions();
    await expect(
      new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts, oneshotWorkFolder: oneshotFolder(ONESHOT_DIR) }).execute(makeInput({ toolsDisabled: true })),
    ).rejects.toThrow(/도구 없이 실행하도록 선언된 run/);
  });

  it("미설정 시 기존 MCP 경로가 그대로다 (회귀 없음)", async () => {
    vi.mocked(spawn).mockReturnValue(
      makeChildMock([makeInitLine(), makeResultLine()]) as never,
    );
    const { opts, revoked } = mcpOptions();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, locale: "ko", mcp: opts }).execute(makeInput());

    const args = vi.mocked(spawn).mock.calls[0]?.[1] as string[];
    expect(args).toContain("--allowedTools");
    expect(revoked).toEqual(["tok-1"]);
    expect(writtenMcpConfig()?.mcpServers).toHaveProperty("sponge");
  });
});

// 세션 없는 단발 호출의 고정 작업 폴더(T-1884)는 실제 fs 로 `executor-oneshot-dir.test.ts` 가 본다
// (옛 T1·T4~T7·T10 의 호출마다 임시 폴더 만들기·지우기는 스펙이 바꾼 동작이라 OW-3~OW-9 로 교체, T2·T3 은 OW-10·OW-11 로 옮겼다).

// project-fs-boundary D-A1 — cwd는 `AttemptInput.workingDir`(프로젝트 디렉토리) 하나가 정한다.
// 예전에는 커널이 있으면 쓰기 목록 첫 항목, 없으면 `homedir()`라 커널 가용성에 따라 갈렸다.
describe("ClaudeCodeAttemptExecutor — 서브프로세스 cwd", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  const cwdOfLastSpawn = (): unknown => {
    const call = mockSpawn.mock.calls.at(-1);
    return (call?.[2] as { cwd?: string } | undefined)?.cwd;
  };

  it("T-A36 커널 없음 — cwd = workingDir", async () => {
    mockSpawn.mockReturnValue(makeChildMock([makeInitLine(), makeResultLine()]) as unknown as ReturnType<typeof spawn>);
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput({ workingDir: "/data/projects/daily" }));
    expect(cwdOfLastSpawn()).toBe("/data/projects/daily");
  });

  it("T-A35 커널 있음 — 쓰기 목록 첫 항목이 아니라 workingDir", async () => {
    mockSpawn.mockReturnValue(makeChildMock([makeInitLine(), makeResultLine()]) as unknown as ReturnType<typeof spawn>);
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(
      makeInput({
        workingDir: "/data/projects/daily",
        kernel: {
          backend: "macos-seatbelt",
          spec: makeSandboxSpec({ writePaths: ["/elsewhere"] }),
        },
      }),
    );
    expect(cwdOfLastSpawn()).toBe("/data/projects/daily");
  });

  it.each([
    ["없음", undefined, true],
    ["빈 글", "", true],
    ["없음, 단발 폴더도 없음", undefined, false],
  ] as const)("PM-35 T-A37 workingDir %s 인 대화 실행 — 아무것도 만들지 않고 거부한다(T-2314)", async (_label, workingDir, withFolder) => {
    const mcp = stubMcp();
    const issueToken = vi.spyOn(mcp, "issueToken");
    vi.mocked(writeFile).mockClear();
    const run = new ClaudeCodeAttemptExecutor({
      childFilesDir: CHILD_FILES_DIR,
      mcp,
      locale: "ko",
      ...(withFolder ? { oneshotWorkFolder: oneshotFolder(ONESHOT_DIR) } : {}),
    }).execute(makeInput({ workingDir }));
    await expect(run).rejects.toThrow(/no working folder: workingDir/);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(issueToken).not.toHaveBeenCalled();
  });
});

// 프롬프트 캐시 — variable이 시스템 프롬프트 끝에 섞여 매 run 캐시 쓰기가 되던 문제 (실제 캐시 관찰은 TC-HARN-06).
describe("ClaudeCodeAttemptExecutor — stable/variable 분리 전달", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  async function runAndCapture(input: Partial<AttemptInput>) {
    const child = makeChildMock([makeInitLine(), makeResultLine()]);
    mockSpawn.mockReturnValue(child as unknown as ReturnType<typeof spawn>);
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput(input));
    const args = mockSpawn.mock.calls[0]![1] as string[];
    const stdin = child.stdin.write.mock.calls[0]![0] as string;
    return { args, stdin };
  }

  it("variable은 --system-prompt에 들어가지 않고 prompt 앞머리 블록으로 간다", async () => {
    const { args, stdin } = await runAndCapture({
      systemContext: { stable: "STABLE_TEXT", variable: "DAILY_LOG_TEXT" },
    });
    expect(args[args.indexOf("--system-prompt") + 1]).toBe("STABLE_TEXT");
    expect(args.join("\n")).not.toContain("DAILY_LOG_TEXT");
    expect(stdin.startsWith("<project_context>")).toBe(true);
    expect(stdin).toContain("DAILY_LOG_TEXT");
    expect(stdin.indexOf("DAILY_LOG_TEXT")).toBeLessThan(stdin.indexOf("Human: hello"));
  });

  it("EX-5 (T-1224) history 뒤에 turn 이 한 번 — 끝 줄이 turn 과 같은 글자여도 붙인다", async () => {
    const { stdin } = await runAndCapture({
      history: [
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
      ],
      turn: "T",
    });
    expect(stdin).toBe("Human: a\n\nAssistant: b\n\nHuman: T");
    const same = await (async () => {
      mockSpawn.mockReset();
      return runAndCapture({ history: [{ role: "user", content: "T" }], turn: "T" });
    })();
    expect(same.stdin).toBe("Human: T\n\nHuman: T");
  });

  it("variable이 없으면 앞머리 블록이 없다", async () => {
    const { stdin } = await runAndCapture({ systemContext: { stable: "STABLE_TEXT" } });
    expect(stdin).not.toContain("<project_context>");
    expect(stdin).toBe("Human: hello");
  });

  it("variable이 바뀌어도 시스템 프롬프트 인자는 같다 (캐시 prefix 보존)", async () => {
    const a = await runAndCapture({ systemContext: { stable: "S", variable: "log-1" } });
    mockSpawn.mockReset();
    const b = await runAndCapture({ systemContext: { stable: "S", variable: "log-2" } });
    // The per-run mcp-config path and the new CLI session id (T-093) are random; everything else must match.
    const withoutConfigPath = (args: string[]) =>
      args.map((x, i) =>
        x.includes("sponge-mcp-") ? "<mcp-config>" : args[i - 1] === "--session-id" ? "<session-id>" : x,
      );
    expect(withoutConfigPath(a.args)).toEqual(withoutConfigPath(b.args));
  });

  it("stable이 비어 있으면 --system-prompt를 붙이지 않는다", async () => {
    const { args } = await runAndCapture({ systemContext: { stable: "", variable: "V" } });
    expect(args).not.toContain("--system-prompt");
  });
});

// 2026-10-13 — 실행 실패 문장은 언어 설정을 따른다 (design §5 N-51).
describe("ClaudeCodeAttemptExecutor — 실패 문장의 언어", () => {
  const failing = () =>
    makeChildMock([JSON.stringify({ type: "result", subtype: "error", result: "quota exceeded", is_error: true })]) as unknown as ReturnType<typeof spawn>;

  it("N-51 영어 설정이면 오류 문장에 한글이 없고 CLI 가 준 사유를 그대로 싣는다", async () => {
    mockSpawn.mockReturnValue(failing());
    const run = Promise.resolve(new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "en" }).execute(makeInput()));
    await expect(run).rejects.toThrow(new Error("claude run failed: quota exceeded"));
  });

  it("N-51 한국어 설정이면 옮기기 전의 글자다", async () => {
    mockSpawn.mockReturnValue(failing());
    await expect(new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput())).rejects.toThrow("claude 실행 실패: quota exceeded");
  });
});

// 2026-10-13 — 사용자의 Claude Code `language` 설정이 claude -p 로 새지 않는다 (design §5 X1~X5).
describe("ClaudeCodeAttemptExecutor — --settings 의 language", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  async function spawnedArgs(input: Partial<AttemptInput>, locale: "ko" | "en" = "ko"): Promise<string[]> {
    const init = input.toolsDisabled ? makeInitLine({ tools: [], mcp_servers: [] }) : makeInitLine();
    mockSpawn.mockReturnValue(makeChildMock([init, makeResultLine()]) as unknown as ReturnType<typeof spawn>);
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale, oneshotWorkFolder: oneshotFolder(ONESHOT_DIR) }).execute(makeInput(input));
    return mockSpawn.mock.calls.at(-1)![1] as string[];
  }
  const settingsOf = (args: string[]): Record<string, unknown> => {
    const at = args.indexOf("--settings");
    expect(args.filter((a) => a === "--settings")).toHaveLength(1);
    return JSON.parse(args[at + 1]!) as Record<string, unknown>;
  };

  it("X1 커널이 있는 run — --settings 하나에 샌드박스와 language 가 함께 있다", async () => {
    const kernel = {
      backend: "macos-seatbelt" as const,
      spec: makeSandboxSpec({ writePaths: ["/"] }),
    };
    const settings = settingsOf(await spawnedArgs({ kernel }));
    expect(settings["language"]).toBe("");
    expect(settings["sandbox"]).toMatchObject({ enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true });
    expect(settings["permissions"]).toBeDefined();
  });

  it("PM-06 X2·D1 단발 호출(toolsDisabled) — 커널이 없어도 language 와 모든 읽기 금지가 나간다", async () => {
    expect(settingsOf(await spawnedArgs({ sessionKey: normalizeStoreSessionKey("compaction"), toolsDisabled: true }))).toEqual({ language: "", permissions: { deny: ["Read(//**)"] } });
  });

  it("X3·D2 커널 없는 일반 run 에도 language 와 모든 읽기 금지가 나간다", async () => {
    expect(settingsOf(await spawnedArgs({}))).toEqual({ language: "", permissions: { deny: ["Read(//**)"] } });
  });

  it("X4 sponge 언어 설정이 무엇이든 값은 빈 문자열이다 — 언어는 지시문의 언어 줄이 정한다", async () => {
    expect(settingsOf(await spawnedArgs({}, "ko"))["language"]).toBe("");
    expect(settingsOf(await spawnedArgs({}, "en"))["language"]).toBe("");
  });

  // 2026-10-13 — 기대값이 뒤집혔다(전에는 "넘기지 않는다"). 사용자 설정의 폴더 하나가 상시 모드의 run 을
  // 전부 멈춰, 설정 파일을 통째로 읽지 않기로 했다(사용자 결정).
  it("X5 설정 파일을 하나도 읽지 않는다 — spawn 인자에 --setting-sources \"\" 와 --settings 가 이어서 있다", async () => {
    for (const input of [{}, { sessionKey: normalizeStoreSessionKey("compaction"), toolsDisabled: true }]) {
      const args = await spawnedArgs(input);
      const at = args.indexOf("--setting-sources");
      expect(at).toBeGreaterThan(-1);
      expect(args.slice(at, at + 3)).toEqual(["--setting-sources", "", "--settings"]);
      expect(JSON.parse(args[at + 3]!)).toMatchObject({ language: "" });
    }
  });

  it("X6 MCP 격리 인자는 그대로 나간다", async () => {
    const args = await spawnedArgs({ sessionKey: normalizeStoreSessionKey("compaction"), toolsDisabled: true });
    expect(args).toContain("--mcp-config");
    expect(args).toContain("--strict-mcp-config");
  });
});

// T-424 — a missing cwd also fails spawn with ENOENT; it must not be reported as a missing CLI.
describe("ClaudeCodeAttemptExecutor — spawn ENOENT 구분", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  const failSpawn = () => {
    const child = makeChildMock([], null);
    setImmediate(() => child.emit("error", Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" })));
    mockSpawn.mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  };

  it("T-424 없는 작업 폴더면 폴더가 없다고 알린다 — CLI 없음이 아니다", async () => {
    failSpawn();
    const run = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(
      makeInput({ workingDir: "/nonexistent/sponge-t424/alpha" }),
    );
    await expect(run).rejects.toThrow(/작업 폴더를 찾을 수 없습니다: \/nonexistent\/sponge-t424\/alpha/);
  });

  it("T-424 작업 폴더가 있는데 ENOENT 면 여전히 CLI 없음이다", async () => {
    failSpawn();
    const run = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput({ workingDir: tmpdir() }));
    await expect(run).rejects.toThrow(/claude CLI를 찾을 수 없습니다/);
  });
});

// T-543 D9 — 스트림의 깨진 줄은 건너뛰되 run 당 첫 줄에 한 번 경고(길이만, 내용은 남기지 않는다).
describe("ClaudeCodeAttemptExecutor — 깨진 스트림 줄 (T-543)", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  const assistantText = (text: string) =>
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });
  const BROKEN_A = "{broken line A";
  const BROKEN_B = "not json at all, line B";
  const unparseable = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((e) => e.event === "claudecode.stream.unparseable_line");

  const brokenRunLines = () => [makeInitLine(), assistantText("앞"), BROKEN_A, assistantText("뒤"), BROKEN_B, makeResultLine()];
  const cleanRunLines = () => [makeInitLine(), assistantText("앞"), assistantText("뒤"), makeResultLine()];

  it("D9-1 한 run 안 깨진 줄 여러 개 → 경고 1건(첫 줄 길이), 결과는 깨진 줄이 없을 때와 같다", async () => {
    mockSpawn.mockReturnValueOnce(makeChildMock(cleanRunLines()) as unknown as ReturnType<typeof spawn>);
    const clean = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput());

    mockSpawn.mockReturnValueOnce(makeChildMock(brokenRunLines()) as unknown as ReturnType<typeof spawn>);
    const logger = new InMemoryStructuredLogger();
    const broken = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(makeInput());

    const events = unparseable(logger);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: "warn", length: BROKEN_A.length });
    expect(broken.assistantText).toBe(clean.assistantText);
    expect(broken.usage).toEqual(clean.usage);
  });

  it("D9-2 같은 실행기로 깨진 run 을 두 번 → 경고 2건", async () => {
    mockSpawn
      .mockReturnValueOnce(makeChildMock(brokenRunLines()) as unknown as ReturnType<typeof spawn>)
      .mockReturnValueOnce(makeChildMock(brokenRunLines()) as unknown as ReturnType<typeof spawn>);
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger });
    await executor.execute(makeInput());
    await executor.execute(makeInput());
    expect(unparseable(logger)).toHaveLength(2);
  });

  it("D9-3 깨진 줄의 내용은 로그에 남지 않는다", async () => {
    mockSpawn.mockReturnValueOnce(
      makeChildMock([makeInitLine(), assistantText("앞"), "{SECRET_LINE_XYZ not json", makeResultLine()]) as unknown as ReturnType<typeof spawn>,
    );
    const logger = new InMemoryStructuredLogger();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(makeInput());
    expect(unparseable(logger)).toHaveLength(1);
    expect(JSON.stringify(logger.snapshot())).not.toContain("SECRET_LINE_XYZ");
  });

  it("D9-4 유효 JSON 한 줄이 data 청크 두 개로 쪼개져 와도 경고 없이 처리된다", async () => {
    const line = assistantText("쪼개진 줄");
    const cut = Math.floor(line.length / 2);
    mockSpawn.mockImplementationOnce(() => {
      const child = makeChildMock([], null);
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from(makeInitLine() + "\n" + line.slice(0, cut), "utf8"));
        child.stdout.emit("data", Buffer.from(line.slice(cut) + "\n" + makeResultLine() + "\n", "utf8"));
        child.emit("close", 0);
      });
      return child as unknown as ReturnType<typeof spawn>;
    });
    const chunks: string[] = [];
    const logger = new InMemoryStructuredLogger();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger }).execute(
      makeInput({ onChunk: (c) => chunks.push(c) }),
    );
    expect(unparseable(logger)).toHaveLength(0);
    expect(chunks).toEqual(["쪼개진 줄"]);
  });
});
