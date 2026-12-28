import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { UsageAggregator } from "../../../../src/platform/observability/usage.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-093 — claudecode 대화 run 은 CLI 세션을 이어 쓴다: 첫 턴 --session-id, 깨끗한 다음 턴 --resume(이번 턴만 stdin).

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));

import { spawn } from "node:child_process";
import { CATALOGS } from "../../../../src/contracts/copy/catalogs.js";
import { CHILD_FILES_DIR, claudeInitLine, MALFORMED_INIT_TOOLS, stubMcp } from "../../../helpers/claudecode-mcp.js";

const mockSpawn = vi.mocked(spawn);

type Child = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  pid: number;
  kill: ReturnType<typeof vi.fn>;
};

/** How one fake `claude` process behaves. */
type Script = "ok" | "empty" | "fail-after-init" | "resume-missing" | "hang" | RawScript;

/** Lines per stdout chunk, then an optional stdin error, then `close` with `code` (null: none). */
type RawScript = { chunks: string[][]; code: number | null; stdinError?: string };

const initLine = (tools: string[]) =>
  JSON.stringify({
    type: "system",
    subtype: "init",
    tools,
    mcp_servers: tools.length > 0 ? [{ name: "sponge", status: "connected" }] : [],
  });
const resultOk = (text: string, cacheRead: number) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    result: text,
    is_error: false,
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: cacheRead },
  });

function makeChild(script: Script, toolless: boolean, n: number): Child {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.pid = n;
  child.kill = vi.fn(() => {
    setImmediate(() => child.emit("close", null));
    return true;
  });
  const tools = toolless ? [] : ["mcp__sponge__read_file"];
  const emit = (lines: string[], code: number | null = 0) => {
    for (const line of lines) child.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
    if (code !== null) child.emit("close", code);
  };
  setImmediate(() => {
    if (typeof script === "object") {
      for (const lines of script.chunks) {
        child.stdout.emit("data", Buffer.from(lines.map((l) => l + "\n").join(""), "utf8"));
      }
      if (script.stdinError !== undefined) {
        const onError = child.stdin.on.mock.calls.find((c) => c[0] === "error")?.[1] as (e: Error) => void;
        onError(new Error(script.stdinError));
      }
      if (script.code !== null) child.emit("close", script.code);
      return;
    }
    switch (script) {
      case "ok":
        return emit([initLine(tools), resultOk(`answer-${String(n)}`, 1000 * n)]);
      case "empty":
        return emit([initLine(tools), resultOk("", 0)]);
      case "fail-after-init":
        return emit([
          initLine(tools),
          JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" }),
        ], 1);
      case "resume-missing":
        child.stderr.emit("data", Buffer.from("No conversation found with session ID: x\n"));
        return emit([
          JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0 }),
        ], 1);
      case "hang":
        return emit([initLine(tools)], null);
    }
  });
  return child;
}

let scripts: Script[] = [];
let spawned: Array<{ args: string[]; stdin: string; child: Child }> = [];

function queue(...s: Script[]) {
  scripts.push(...s);
}

beforeEach(() => {
  mockSpawn.mockReset();
  scripts = [];
  spawned = [];
  mockSpawn.mockImplementation(((_cmd: string, args: string[]) => {
    const toolless = !args.includes("--allowedTools");
    const child = makeChild(scripts.shift() ?? "ok", toolless, spawned.length + 1);
    const entry = { args, stdin: "", child };
    child.stdin.write.mockImplementation((s: string) => {
      entry.stdin += s;
      return true;
    });
    spawned.push(entry);
    return child;
  }) as never);
});

const key = normalizeStoreSessionKey("project:main:test");
const keyB = normalizeStoreSessionKey("project:other:test");

function input(over: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-sonnet",
    history: [],
    turn: "hello",
    sessionKey: key,
    abortSignal: new AbortController().signal,
    workingDir: "/proj",
    ...over,
  };
}

type H = AttemptInput["history"];
const turnPair = (u: string, a: string): H => [
  { role: "user", content: u },
  { role: "assistant", content: a },
];

const argAfter = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const sessionIdOf = (i: number) => argAfter(spawned[i]!.args, "--session-id");
const resumeOf = (i: number) => argAfter(spawned[i]!.args, "--resume");

const newExecutor = (logger?: InMemoryStructuredLogger, usageAggregator?: UsageAggregator) =>
  new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger, usageAggregator });

const warnsNamed = (logger: InMemoryStructuredLogger, event: string) =>
  logger.snapshot().filter((e) => e.event === event);

describe("ClaudeCodeAttemptExecutor — CLI 세션 이어 쓰기 (T-093)", () => {
  it("C8 같은 sessionKey 2턴 연속 성공 — 2턴째는 --resume <1턴의 uuid>, --session-id 없음", async () => {
    const ex = newExecutor();
    await ex.execute(input({ turn: "t1" }));
    const first = sessionIdOf(0);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(resumeOf(0)).toBeUndefined();
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }));
    expect(resumeOf(1)).toBe(first);
    expect(spawned[1]!.args).not.toContain("--session-id");
  });

  it("T-2314 작업 폴더가 없어 거부한 턴은 세션 기록을 지우지 않는다 — 다음 턴이 --resume", async () => {
    const ex = newExecutor();
    await ex.execute(input({ turn: "t1" }));
    const history = turnPair("t1", "answer-1");
    await expect(ex.execute(input({ turn: "t2", history, workingDir: undefined }))).rejects.toThrow(/no working folder/);
    expect(spawned).toHaveLength(1);
    await ex.execute(input({ turn: "t2", history }));
    expect(resumeOf(1)).toBe(sessionIdOf(0));
  });

  it("C10 resume 이 init 전 오류면 flat + 새 --session-id 로 한 번 다시 돌린다 — 성공·경고 1회·usage 1회", async () => {
    const logger = new InMemoryStructuredLogger();
    const usage = new UsageAggregator();
    const sent: SentPrompt[] = [];
    const ex = newExecutor(logger, usage);
    await ex.execute(input({ turn: "t1" }));
    queue("resume-missing", "ok");
    const out = await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1"), onPromptSent: (s) => sent.push(s) }));
    expect(spawned).toHaveLength(3);
    expect(resumeOf(1)).toBe(sessionIdOf(0));
    expect(resumeOf(2)).toBeUndefined();
    expect(sessionIdOf(2)).toMatch(/^[0-9a-f-]{36}$/);
    expect(sessionIdOf(2)).not.toBe(sessionIdOf(0));
    expect(spawned[2]!.stdin).toBe("Human: t1\n\nAssistant: answer-1\n\nHuman: t2");
    expect(out.assistantText).toBe("answer-3");
    expect(warnsNamed(logger, "claudecode.session.resume_failed")).toHaveLength(1);
    expect(sent).toHaveLength(1);
    // Usage: run 1 (1000) + the retried flat run (3000) only — the failed resume recorded nothing.
    expect(usage.list()).toEqual([expect.objectContaining({ sampleCount: 2, totalCacheReadTokens: 4000 })]);
    // The retry's session is the one continued next.
    await ex.execute(input({ turn: "t3", history: [...turnPair("t1", "answer-1"), ...turnPair("t2", "answer-3")] }));
    expect(resumeOf(3)).toBe(sessionIdOf(2));
  });

  it("C11 resume 이 init 후에 실패하면 다시 돌리지 않는다 — spawn 1회, reject", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input({ turn: "t1" }));
    queue("fail-after-init");
    await expect(ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }))).rejects.toThrow();
    expect(spawned).toHaveLength(2);
    expect(warnsNamed(logger, "claudecode.session.resume_failed")).toHaveLength(0);
  });

  it("C12 다시 돌린 flat run 도 init 전에 실패하면 재시도는 한 번뿐 — spawn 총 2회, reject", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input({ turn: "t1" }));
    queue("resume-missing", "resume-missing");
    await expect(ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }))).rejects.toThrow();
    expect(spawned.slice(1)).toHaveLength(2);
    expect(warnsNamed(logger, "claudecode.session.resume_failed")).toHaveLength(1);
  });

  it("C13 성공 → 실패 → 다음 턴은 --resume 없이 flat + 새 --session-id", async () => {
    const ex = newExecutor();
    await ex.execute(input({ turn: "t1" }));
    queue("fail-after-init");
    await expect(ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }))).rejects.toThrow();
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }));
    expect(resumeOf(2)).toBeUndefined();
    expect(sessionIdOf(2)).toMatch(/^[0-9a-f-]{36}$/);
    expect(spawned[2]!.stdin).toContain("Human: t1");
  });

  it("C14 성공했지만 빈 답이면 기록을 남기지 않는다 — 다음 턴 flat", async () => {
    const ex = newExecutor();
    queue("empty");
    await ex.execute(input({ turn: "t1" }));
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "") }));
    expect(resumeOf(1)).toBeUndefined();
    expect(sessionIdOf(1)).toBeDefined();
  });

  it("C15 중단(abort)되면 기록을 지운다 — 다음 턴 flat", async () => {
    const ex = newExecutor();
    await ex.execute(input({ turn: "t1" }));
    queue("hang");
    const ac = new AbortController();
    const p = ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1"), abortSignal: ac.signal }));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    ac.abort();
    await expect(p).rejects.toThrow();
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }));
    expect(resumeOf(2)).toBeUndefined();
    expect(sessionIdOf(2)).toBeDefined();
  });

  it("C16 성공한 resume 뒤 기록이 갱신된다 — 3턴째도 같은 uuid 로 --resume", async () => {
    const ex = newExecutor();
    await ex.execute(input({ turn: "t1" }));
    const h2 = turnPair("t1", "answer-1");
    await ex.execute(input({ turn: "t2", history: h2 }));
    await ex.execute(input({ turn: "t3", history: [...h2, ...turnPair("t2", "answer-2")] }));
    expect(resumeOf(2)).toBe(sessionIdOf(0));
  });

  it("C17 단발(toolsDisabled) 호출은 세션 인자가 없고 대화 기록을 건드리지 않는다", async () => {
    const ex = newExecutor();
    await ex.execute(input({ turn: "t1" }));
    await ex.execute(input({ turn: "summarize", toolsDisabled: true, history: [] }));
    expect(spawned[1]!.args).not.toContain("--session-id");
    expect(spawned[1]!.args).not.toContain("--resume");
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }));
    expect(resumeOf(2)).toBe(sessionIdOf(0));
  });

  it("C17b T-1882 단발 호출만 --no-session-persistence(1번, -p 와 함께) — 새 대화·이어 쓰는 대화에는 없다", async () => {
    const ex = newExecutor();
    await ex.execute(input({ turn: "t1" }));
    await ex.execute(input({ turn: "summarize", toolsDisabled: true, history: [] }));
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }));
    const persist = (i: number) => spawned[i]!.args.filter((a) => a === "--no-session-persistence").length;
    expect(persist(1)).toBe(1);
    expect(spawned[1]!.args).toContain("-p");
    expect(sessionIdOf(0)).toBeDefined();
    expect(persist(0)).toBe(0);
    expect(resumeOf(2)).toBe(sessionIdOf(0));
    expect(persist(2)).toBe(0);
  });

  it("C18 단발 호출이 실패해도 대화 기록은 그대로 — 다음 턴 resume", async () => {
    const ex = newExecutor();
    await ex.execute(input({ turn: "t1" }));
    queue("fail-after-init");
    await expect(ex.execute(input({ turn: "summarize", toolsDisabled: true }))).rejects.toThrow();
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }));
    expect(resumeOf(2)).toBe(sessionIdOf(0));
  });

  it("C19 서로 다른 sessionKey 를 번갈아 — 각자 자기 uuid 로 resume", async () => {
    const ex = newExecutor();
    await ex.execute(input({ turn: "a1" }));
    await ex.execute(input({ turn: "b1", sessionKey: keyB }));
    await ex.execute(input({ turn: "a2", history: turnPair("a1", "answer-1") }));
    await ex.execute(input({ turn: "b2", sessionKey: keyB, history: turnPair("b1", "answer-2") }));
    expect(resumeOf(2)).toBe(sessionIdOf(0));
    expect(resumeOf(3)).toBe(sessionIdOf(1));
    expect(sessionIdOf(0)).not.toBe(sessionIdOf(1));
  });

  it("C20 executor 인스턴스를 새로 만들면 첫 턴은 flat — 기록은 모듈 전역이 아니다", async () => {
    await newExecutor().execute(input({ turn: "t1" }));
    await newExecutor().execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }));
    expect(resumeOf(1)).toBeUndefined();
    expect(sessionIdOf(1)).toBeDefined();
  });

  it("C21 resume 턴 stdin 은 <project_context> + 이번 turn 만, flat 턴은 지금과 글자 그대로", async () => {
    const ex = newExecutor();
    const ctx = { stable: "S", variable: "MEM-1" };
    await ex.execute(input({ turn: "t1", systemContext: ctx }));
    expect(spawned[0]!.stdin).toMatch(/^<project_context>\n[\s\S]*MEM-1\n<\/project_context>\n\nHuman: t1$/);
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1"), systemContext: { stable: "S", variable: "MEM-2" } }));
    const block = spawned[0]!.stdin.slice(0, spawned[0]!.stdin.indexOf("</project_context>") + "</project_context>".length);
    expect(spawned[1]!.stdin).toBe(`${block.replace("MEM-1", "MEM-2")}\n\nt2`);
    expect(spawned[1]!.stdin).not.toMatch(/Human:|Assistant:/);
    // No variable: only the turn.
    await ex.execute(input({ turn: "t3", history: [...turnPair("t1", "answer-1"), ...turnPair("t2", "answer-2")] }));
    expect(spawned[2]!.stdin).toBe("t3");
  });

  it("C22 onPromptSent — resume 턴은 실제 stdin 그대로(kind:prompt), flat 은 기존 값", async () => {
    const ex = newExecutor();
    const sent: SentPrompt[] = [];
    await ex.execute(input({ turn: "t1", onPromptSent: (s) => sent.push(s) }));
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1"), onPromptSent: (s) => sent.push(s) }));
    expect(sent).toEqual([
      { kind: "prompt", systemPrompt: undefined, prompt: "Human: t1" },
      { kind: "prompt", systemPrompt: undefined, prompt: "t2" },
    ]);
    expect(sent[1]).toEqual({ kind: "prompt", systemPrompt: undefined, prompt: spawned[1]!.stdin });
  });

  // T-1800 — 관문이 멈춘 이어가기는 다시 돌리지 않는다. init 전 오류의 재시도는 그대로다.
  describe("init 관문 (T-1800)", () => {
    const MARK = "gate-text";
    const textOf = (text: string) =>
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });
    const toolUse = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
    });
    const errorResult = JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true, result: "boom",
    });

    /** Runs a first turn that succeeds, then returns what is needed to run and watch the resumed second turn. */
    async function afterFirstTurn() {
      const logger = new InMemoryStructuredLogger();
      const usage = new UsageAggregator();
      const onContextWindow = vi.fn();
      const ex = new ClaudeCodeAttemptExecutor({
        childFilesDir: CHILD_FILES_DIR,
        mcp: stubMcp(), locale: "ko", logger, usageAggregator: usage, onContextWindow,
      });
      await ex.execute(input({ turn: "t1" }));
      const usageBefore = usage.list().map((u) => ({ ...u }));
      const chunks: string[] = [];
      const onToolCall = vi.fn();
      const onToolResult = vi.fn();
      const resume = () =>
        Promise.resolve(
          ex.execute(
            input({
              turn: "t2",
              history: turnPair("t1", "answer-1"),
              onChunk: (t) => chunks.push(t),
              onToolCall,
              onToolResult,
            }),
          ),
        ).then(
          (o) => ({ text: o.assistantText, error: undefined }),
          (e: unknown) => ({ text: undefined, error: (e as Error).message }),
        );
      const expectNothingLeft = () => {
        expect(chunks).toEqual([]);
        expect(onToolCall).not.toHaveBeenCalled();
        expect(onToolResult).not.toHaveBeenCalled();
        expect(onContextWindow).not.toHaveBeenCalled();
        expect(usage.list()).toEqual(usageBefore);
        expect(usage.listTtft()).toEqual([]);
      };
      return { logger, chunks, resume, expectNothingLeft };
    }

    it.each([
      ["글", textOf(MARK)],
      ["도구 호출", toolUse],
      ["성공 result", resultOk(MARK, 1)],
    ])("IG-R1 이어가기에서 init 전에 온 출력은 다시 돌리지 않고 실패로 끝낸다 — %s", async (_label, line) => {
      const t = await afterFirstTurn();
      queue({ chunks: [[line]], code: 1 });
      const { error } = await t.resume();
      expect(error).toBeTypeOf("string");
      expect(error).toBe(CATALOGS.ko.claudecode.initUnverified);
      expect(spawned).toHaveLength(2);
      expect(warnsNamed(t.logger, "claudecode.session.resume_failed")).toHaveLength(0);
      t.expectNothingLeft();
    });

    it.each(MALFORMED_INIT_TOOLS)("IG-R2 이어가기의 틀린 init 은 다시 돌리지 않고 실패로 끝낸다 — tools %s", async (_label, tools) => {
      const t = await afterFirstTurn();
      queue({ chunks: [[claudeInitLine({ tools }), textOf(MARK)]], code: 1 });
      const { error } = await t.resume();
      expect(error).toBeTypeOf("string");
      expect(error).toBe(CATALOGS.ko.claudecode.initUnverified);
      expect(spawned).toHaveLength(2);
      expect(warnsNamed(t.logger, "claudecode.session.resume_failed")).toHaveLength(0);
      t.expectNothingLeft();
    });

    it("IG-R3 이어가기에서 격리 검사에 걸린 init 은 기존 문구로 끝나고 다시 돌리지 않는다", async () => {
      const t = await afterFirstTurn();
      queue({ chunks: [[claudeInitLine({ tools: ["mcp__sponge__bash", "Bash"] })]], code: 1 });
      expect((await t.resume()).error).toBe(CATALOGS.ko.claudecode.foreignToolsExposed);
      expect(spawned).toHaveLength(2);
      expect(warnsNamed(t.logger, "claudecode.session.resume_failed")).toHaveLength(0);
    });

    it.each<[string, RawScript]>([
      ["오류 result", { chunks: [[errorResult]], code: 1 }],
      ["종료 코드 1", { chunks: [], code: 1 }],
      ["stdin 오류", { chunks: [], code: null, stdinError: "write EPIPE" }],
      ["결과 없이 코드 0", { chunks: [], code: 0 }],
    ])("IG-R4 이어가기의 init 전 오류는 지금처럼 한 번 다시 돌린다 — %s", async (_label, script) => {
      const t = await afterFirstTurn();
      queue(script, "ok");
      expect(await t.resume()).toEqual({ text: "answer-3", error: undefined });
      expect(spawned).toHaveLength(3);
      expect(warnsNamed(t.logger, "claudecode.session.resume_failed")).toHaveLength(1);
    });

    it("IG-R5 다시 돌린 프로세스도 자기 init 을 확인받는다", async () => {
      const t = await afterFirstTurn();
      queue("resume-missing", { chunks: [[textOf(MARK), resultOk(MARK, 1)]], code: 0 });
      const { error } = await t.resume();
      expect(error).toBeTypeOf("string");
      expect(error).toBe(CATALOGS.ko.claudecode.initUnverified);
      expect(spawned).toHaveLength(3);
      t.expectNothingLeft();
    });

    it("IG-R6 실패한 이어가기가 init 없이 더 낸 글은 나가지 않고, 다시 돌린 프로세스의 글만 나간다", async () => {
      const t = await afterFirstTurn();
      queue(
        { chunks: [[errorResult], [textOf(MARK)]], code: 1 },
        { chunks: [[claudeInitLine(), textOf("second"), resultOk("second", 1)]], code: 0 },
      );
      expect(await t.resume()).toEqual({ text: "second", error: undefined });
      expect(spawned).toHaveLength(3);
      expect(warnsNamed(t.logger, "claudecode.session.resume_failed")).toHaveLength(1);
      expect(t.chunks).toEqual(["second"]);
    });
  });

  it("경고 resume_failed 는 정상 이어 쓰기에서 나오지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input({ turn: "t1" }));
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }));
    expect(warnsNamed(logger, "claudecode.session.resume_failed")).toHaveLength(0);
  });
});

describe("ClaudeCodeAttemptExecutor — 이어간 턴도 로그 (T-1862)", () => {
  it("E1 이어간 턴은 claudecode.session.resume 1건(sessionKey), fresh 는 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input({ turn: "t1" }));
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "answer-1") }));
    const resumed = warnsNamed(logger, "claudecode.session.resume");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ level: "info", sessionKey: key });
    expect(warnsNamed(logger, "claudecode.session.fresh")).toHaveLength(0);
  });

  it("E2 사유 있는 fresh 턴은 fresh 1건, resume 은 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input({ turn: "t1" }));
    // The history did not grow by exactly two: length-mismatch.
    await ex.execute(input({ turn: "t2", history: [...turnPair("t1", "answer-1"), ...turnPair("x", "y")] }));
    expect(warnsNamed(logger, "claudecode.session.fresh")).toEqual([
      expect.objectContaining({ sessionKey: key, reason: "length-mismatch" }),
    ]);
    expect(warnsNamed(logger, "claudecode.session.resume")).toHaveLength(0);
  });

  it("E3 기록 없는 첫 턴은 resume·fresh 둘 다 남기지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input({ turn: "t1" }));
    expect(warnsNamed(logger, "claudecode.session.resume")).toHaveLength(0);
    expect(warnsNamed(logger, "claudecode.session.fresh")).toHaveLength(0);
  });

  it("E3 단발(toolsDisabled) 호출은 대화 기록이 있어도 resume 로그를 남기지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input({ turn: "t1" }));
    await ex.execute(input({ turn: "summary", history: turnPair("t1", "answer-1"), toolsDisabled: true }));
    expect(warnsNamed(logger, "claudecode.session.resume")).toHaveLength(0);
  });
});
