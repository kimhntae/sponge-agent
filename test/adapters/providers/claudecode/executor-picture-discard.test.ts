import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-1869 — 그림이 CLI 로 간 대화 run 은 끝난 뒤(CLI 가 끝난 뒤) 그 CLI 세션을 지우고, 다음 턴은 새 세션으로 시작한다.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../../../src/adapters/providers/claudecode/cli-session-files.js", () => ({
  discardCliSessionFiles: vi.fn(),
}));

import { spawn } from "node:child_process";
import { discardCliSessionFiles } from "../../../../src/adapters/providers/claudecode/cli-session-files.js";
import { CHILD_FILES_DIR, stubMcp } from "../../../helpers/claudecode-mcp.js";

const mockSpawn = vi.mocked(spawn);
const mockDiscard = vi.mocked(discardCliSessionFiles);

type Child = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  pid: number;
  kill: ReturnType<typeof vi.fn>;
};

/** stdout lines, then `close`: right away (0), after `closeAfterMs`, or never (`null`). */
type Script = { lines: string[]; close?: number | null; closeAfterMs?: number };

const SPONGE_TOOLS = ["mcp__sponge__browser_screenshot"];
const init = (tools: string[] = SPONGE_TOOLS) =>
  JSON.stringify({
    type: "system",
    subtype: "init",
    tools,
    mcp_servers: tools.length > 0 ? [{ name: "sponge", status: "connected" }] : [],
  });
const toolUse = JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "tool_use", id: "tu-1", name: "mcp__sponge__browser_screenshot", input: {} }] },
});
const toolResult = (withImage: boolean) =>
  JSON.stringify({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "tu-1",
          content: withImage
            ? [
                { type: "text", text: "screenshot taken" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } },
                { type: "text", text: "[Image: source: /x/tool-results/mcp-sponge-blob-1-abcdef.png]" },
              ]
            : [{ type: "text", text: "page text" }],
        },
      ],
    },
  });
const result = (text = "done") =>
  JSON.stringify({ type: "result", subtype: "success", result: text, is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
const resumeMissing = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0 });

const picture = (over: Partial<Script> = {}): Script => ({ lines: [init(), toolUse, toolResult(true), result()], ...over });
const plain = (): Script => ({ lines: [init(), toolUse, toolResult(false), result()] });

let scripts: Script[] = [];
let spawned: Array<{ args: string[]; child: Child; closed: boolean }> = [];
const events: string[] = [];

function makeChild(script: Script, entry: { closed: boolean }): Child {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.pid = 1;
  const close = (code: number | null) => {
    if (entry.closed) return;
    entry.closed = true;
    events.push("close");
    child.emit("close", code);
  };
  child.kill = vi.fn(() => {
    setImmediate(() => close(null));
    return true;
  });
  setImmediate(() => {
    for (const line of script.lines) child.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
    const code = script.close === undefined ? 0 : script.close;
    if (code === null) return;
    if (script.closeAfterMs !== undefined) setTimeout(() => close(code), script.closeAfterMs);
    else close(code);
  });
  return child;
}

beforeEach(() => {
  mockSpawn.mockReset();
  mockDiscard.mockReset();
  mockDiscard.mockImplementation(async () => {
    events.push("discard");
    return { ok: true, removed: 2 };
  });
  scripts = [];
  spawned = [];
  events.length = 0;
  mockSpawn.mockImplementation(((_cmd: string, args: string[]) => {
    const entry = { args, child: undefined as unknown as Child, closed: false };
    entry.child = makeChild(scripts.shift() ?? plain(), entry);
    spawned.push(entry);
    return entry.child;
  }) as never);
});

afterEach(() => {
  vi.useRealTimers();
});

const key = normalizeStoreSessionKey("project:main:test");
const PROJECTS = "/home/u/.claude/projects";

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

const turnPair = (u: string, a: string): AttemptInput["history"] => [
  { role: "user", content: u },
  { role: "assistant", content: a },
];
const argAfter = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const sessionIdOf = (i: number) => argAfter(spawned[i]!.args, "--session-id");
const resumeOf = (i: number) => argAfter(spawned[i]!.args, "--resume");

const newExecutor = (logger?: InMemoryStructuredLogger, dir: string | null = PROJECTS) =>
  new ClaudeCodeAttemptExecutor({
    childFilesDir: CHILD_FILES_DIR,
    mcp: stubMcp(),
    locale: "ko",
    ...(logger ? { logger } : {}),
    ...(dir !== null ? { cliProjectsDir: dir } : {}),
  });
const logsNamed = (logger: InMemoryStructuredLogger, event: string) => logger.snapshot().filter((e) => e.event === event);
const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

describe("ClaudeCodeAttemptExecutor — 그림이 간 CLI 세션 지우기 (T-1869)", () => {
  it("T9 그림 없는 run 은 지우지 않고 로그도 없으며 다음 턴은 resume", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    scripts.push(plain());
    await ex.execute(input({ turn: "t1" }));
    expect(mockDiscard).not.toHaveBeenCalled();
    expect(logsNamed(logger, "claudecode.session.discarded")).toHaveLength(0);
    expect(logsNamed(logger, "claudecode.session.discard_failed")).toHaveLength(0);
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "done") }));
    expect(resumeOf(1)).toBe(sessionIdOf(0));
  });

  it("T10 원샷(toolsDisabled) run 은 image 블록이 흘러도 지우지 않는다", async () => {
    const ex = newExecutor();
    scripts.push({ lines: [init([]), toolResult(true), result()] });
    await ex.execute(input({ toolsDisabled: true }));
    expect(mockDiscard).not.toHaveBeenCalled();
  });

  it("T11 그림이 간 성공 run 은 그 --session-id 로 한 번 지우고 info discarded 를 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    scripts.push(picture({ lines: [init(), toolUse, toolResult(true), toolResult(true), result()] }));
    const out = await ex.execute(input());
    expect(out.assistantText).toBe("done");
    expect(mockDiscard).toHaveBeenCalledTimes(1);
    expect(mockDiscard).toHaveBeenCalledWith(PROJECTS, sessionIdOf(0));
    const [entry] = logsNamed(logger, "claudecode.session.discarded");
    expect(entry).toMatchObject({ level: "info", sessionKey: key, reason: "picture", removed: 2 });
  });

  it("T12 관문이 멈춘 run(격리 실패 init)의 image 줄은 감지에 쓰지 않는다", async () => {
    const ex = newExecutor();
    scripts.push({ lines: [init(["Bash"]), toolResult(true), result()] });
    await expect(ex.execute(input())).rejects.toThrow();
    expect(mockDiscard).not.toHaveBeenCalled();
  });

  it("T13 resume 이 init 전에 실패한 뒤 재시도에서 그림이 나오면 재시도의 세션 id 만 지운다", async () => {
    const ex = newExecutor();
    scripts.push(plain());
    await ex.execute(input({ turn: "t1" }));
    scripts.push({ lines: [resumeMissing], close: 1 }, picture());
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "done") }));
    expect(resumeOf(1)).toBe(sessionIdOf(0));
    expect(mockDiscard).toHaveBeenCalledTimes(1);
    expect(mockDiscard).toHaveBeenCalledWith(PROJECTS, sessionIdOf(2));
  });

  it("T14 그림을 보낸 뒤 중단돼도 CLI 가 닫힌 뒤 지운다", async () => {
    const ex = newExecutor();
    const ac = new AbortController();
    scripts.push({ lines: [init(), toolUse, toolResult(true)], close: null });
    const run = ex.execute(input({ abortSignal: ac.signal }));
    await flush();
    ac.abort();
    await expect(run).rejects.toThrow(/abort/i);
    expect(mockDiscard).toHaveBeenCalledWith(PROJECTS, sessionIdOf(0));
    expect(events).toEqual(["close", "discard"]);
  });

  it("T15 result 뒤 close 가 늦으면 close 를 기다린 뒤 지운다", async () => {
    const ex = newExecutor();
    scripts.push(picture({ closeAfterMs: 30 }));
    await ex.execute(input());
    expect(events).toEqual(["close", "discard"]);
  });

  it("T15 close 가 영영 오지 않으면 5초 상한 뒤 지운다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ex = newExecutor();
    scripts.push(picture({ close: null }));
    let finished = false;
    const run = Promise.resolve(ex.execute(input())).then((o) => {
      finished = true;
      return o;
    });
    await flush();
    expect(mockDiscard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(mockDiscard).not.toHaveBeenCalled();
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await run;
    expect(mockDiscard).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["close", "discard"]);
  });

  it.each([
    ["remove-failed", async () => ({ ok: false as const, reason: "remove-failed" as const, error: "EACCES" })],
    ["not-found", async () => ({ ok: false as const, reason: "not-found" as const })],
    ["throws", async () => Promise.reject(Object.assign(new Error("boom /home/u/secret"), { code: "EIO" }))],
  ])("T16 지우기가 %s 여도 run 결과는 그대로이고 warn discard_failed 에 경로가 없다", async (label, impl) => {
    const logger = new InMemoryStructuredLogger();
    mockDiscard.mockImplementation(impl);
    const ex = newExecutor(logger);
    scripts.push(picture());
    const out = await ex.execute(input());
    expect(out.assistantText).toBe("done");
    expect(out.cutOff).toBeUndefined();
    const warns = logsNamed(logger, "claudecode.session.discard_failed");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ level: "warn", sessionKey: key });
    expect(warns[0]!["reason"]).toBe(label === "throws" ? "remove-failed" : label);
    const text = JSON.stringify(warns[0]);
    expect(text).not.toContain("/home/u");
    expect(text.length).toBeLessThan(600);
  });

  it("T17 projects 폴더를 모르면 지우기를 시도하지 않고 projects-dir-unknown 을 남긴다, run 은 성공", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger, null);
    scripts.push(picture());
    const out = await ex.execute(input());
    expect(out.assistantText).toBe("done");
    expect(mockDiscard).not.toHaveBeenCalled();
    expect(logsNamed(logger, "claudecode.session.discard_failed")).toEqual([
      expect.objectContaining({ level: "warn", sessionKey: key, reason: "projects-dir-unknown" }),
    ]);
  });

  it("T18 그림이 간 run 뒤 다음 턴은 새 --session-id 와 fresh·picture-discarded 로그로 시작한다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    scripts.push(picture());
    await ex.execute(input({ turn: "t1" }));
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "done") }));
    expect(resumeOf(1)).toBeUndefined();
    expect(sessionIdOf(1)).toMatch(/^[0-9a-f-]{36}$/);
    expect(sessionIdOf(1)).not.toBe(sessionIdOf(0));
    expect(logsNamed(logger, "claudecode.session.fresh")).toEqual([
      expect.objectContaining({ sessionKey: key, reason: "picture-discarded" }),
    ]);
    // The turn after that has a plain record again and continues.
    await ex.execute(input({ turn: "t3", history: [...turnPair("t1", "done"), ...turnPair("t2", "done")] }));
    expect(resumeOf(2)).toBe(sessionIdOf(1));
  });

  it("T18 그림이 간 run 이 실패해도 지우고 다음 턴은 picture-discarded 로 시작한다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    scripts.push({
      lines: [init(), toolUse, toolResult(true), JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "x" })],
      close: 1,
    });
    await expect(ex.execute(input({ turn: "t1" }))).rejects.toThrow();
    expect(mockDiscard).toHaveBeenCalledWith(PROJECTS, sessionIdOf(0));
    await ex.execute(input({ turn: "t1b" }));
    expect(logsNamed(logger, "claudecode.session.fresh")).toEqual([
      expect.objectContaining({ reason: "picture-discarded" }),
    ]);
  });
});
