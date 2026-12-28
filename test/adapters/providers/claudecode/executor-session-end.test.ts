import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import { ClaudeCodeSessionEnds } from "../../../../src/adapters/providers/claudecode/session-ends.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-1878 — sponge 세션이 끝나면(또는 Gateway 가 멈추면) 그 세션의 대화 run 이 만든 CLI 세션 기록을 모두 지운다.
// 판정은 로그가 아니라 임시 projects 폴더의 파일 유무로 한다. 가짜 CLI 는 spawn 될 때 그 id 의 기록을 만든다.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { CHILD_FILES_DIR, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { failFsCalls } from "../../../helpers/fs-failure.js";

const mockSpawn = vi.mocked(spawn);

type Child = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
  pid: number;
  kill: ReturnType<typeof vi.fn>;
};

/** stdout lines, then `close`: right away (0), or never (`null`). */
type Script = {
  lines: string[];
  close?: number | null;
  /** Which signal ends it: any (default), SIGKILL only, SIGKILL without a `close` ever, or none — sending SIGKILL fails. */
  dies?: "any" | "sigkill" | "silently" | "refuses";
};

const SPONGE_TOOLS = ["mcp__sponge__browser_screenshot"];
const init = () =>
  JSON.stringify({ type: "system", subtype: "init", tools: SPONGE_TOOLS, mcp_servers: [{ name: "sponge", status: "connected" }] });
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
            ? [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } }]
            : [{ type: "text", text: "page text" }],
        },
      ],
    },
  });
const result = (text = "done") =>
  JSON.stringify({ type: "result", subtype: "success", result: text, is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
const resumeMissing = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0 });

const plain = (over: Partial<Script> = {}): Script => ({ lines: [init(), toolUse, toolResult(false), result()], ...over });
const picture = (): Script => ({ lines: [init(), toolUse, toolResult(true), result()] });

let projects: string;
let folder: string;
let scripts: Script[] = [];
let spawned: Array<{ args: string[] }> = [];
/** Each CLI that closed, with whether its record was still there: a record goes only after its CLI is gone. */
let closedWithRecord: Array<[id: string, recordThere: boolean]> = [];

const argAfter = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const sessionIdOf = (i: number) => argAfter(spawned[i]!.args, "--session-id");
const resumeOf = (i: number) => argAfter(spawned[i]!.args, "--resume");

/** What the CLI leaves for a session: the record and its side folder. */
function writeRecord(id: string): void {
  fs.writeFileSync(path.join(folder, `${id}.jsonl`), "{}\n");
  fs.mkdirSync(path.join(folder, id, "tool-results"), { recursive: true });
  fs.writeFileSync(path.join(folder, id, "tool-results", "out.txt"), "x");
}
const recordExists = (id: string) =>
  fs.existsSync(path.join(folder, `${id}.jsonl`)) || fs.existsSync(path.join(folder, id));
const removeRecord = (id: string) => {
  fs.rmSync(path.join(folder, `${id}.jsonl`), { force: true });
  fs.rmSync(path.join(folder, id), { recursive: true, force: true });
};

function makeChild(script: Script, id?: string): Child {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.pid = 1;
  let closed = false;
  const close = (code: number | null) => {
    if (closed) return;
    closed = true;
    if (id !== undefined) closedWithRecord.push([id, recordExists(id)]);
    child.emit("close", code);
  };
  const dies = script.dies ?? "any";
  child.kill = vi.fn((signal?: string) => {
    if (dies !== "any" && signal !== "SIGKILL") return true;
    if (dies === "refuses") return false;
    if (dies === "silently") return true;
    setImmediate(() => close(null));
    return true;
  });
  setImmediate(() => {
    for (const line of script.lines) child.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
    const code = script.close === undefined ? 0 : script.close;
    if (code !== null) close(code);
  });
  return child;
}

beforeEach(() => {
  projects = fs.mkdtempSync(path.join(os.tmpdir(), "t1878-projects-"));
  folder = path.join(projects, "-proj");
  fs.mkdirSync(folder);
  scripts = [];
  spawned = [];
  closedWithRecord = [];
  mockSpawn.mockReset();
  mockSpawn.mockImplementation(((_cmd: string, args: string[]) => {
    spawned.push({ args });
    const script = scripts.shift() ?? plain();
    const fresh = argAfter(args, "--session-id");
    // A resume the CLI cannot load writes nothing; a session it runs gets its record.
    if (fresh !== undefined) writeRecord(fresh);
    return makeChild(script, fresh ?? argAfter(args, "--resume"));
  }) as never);
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(projects, { recursive: true, force: true });
});

const KEY = normalizeStoreSessionKey("project:main:test");
const OTHER = normalizeStoreSessionKey("project:main:other");

function input(over: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-sonnet",
    history: [],
    turn: "hello",
    sessionKey: KEY,
    abortSignal: new AbortController().signal,
    workingDir: "/proj",
    ...over,
  };
}
const turnPair = (u: string, a: string): AttemptInput["history"] => [
  { role: "user", content: u },
  { role: "assistant", content: a },
];

function newExecutor(logger?: InMemoryStructuredLogger, opts: { dir?: boolean; hub?: ClaudeCodeSessionEnds; temp?: string; mcp?: ReturnType<typeof stubMcp> } = {}) {
  return new ClaudeCodeAttemptExecutor({
    childFilesDir: CHILD_FILES_DIR,
    mcp: opts.mcp ?? stubMcp(),
    locale: "ko",
    ...(logger ? { logger } : {}),
    ...(opts.dir === false ? {} : { cliProjectsDir: projects }),
    ...(opts.temp !== undefined ? { cliTempDir: opts.temp } : {}),
    ...(opts.hub ? { sessionEnds: opts.hub } : {}),
  });
}
const logsNamed = (logger: InMemoryStructuredLogger, event: string) => logger.snapshot().filter((e) => e.event === event);
const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};
/**
 * Waits until a removal is waiting for its CLI to exit: its bound is then the one armed (fake) timer. The run gets there
 * through real file writes and removals, which no number of `flush` turns covers (T-2300). The fake clock is not moved.
 */
const untilWaitingForExit = async () => {
  const deadline = Date.now() + 10_000;
  while (vi.getTimerCount() !== 1) {
    if (Date.now() > deadline) {
      throw new Error(`no removal began waiting for its CLI to exit (armed timers: ${vi.getTimerCount()}, spawned: ${spawned.length})`);
    }
    await flush(1);
  }
};

describe("세션 끝에 CLI 세션 기록 지우기 (T-1878)", () => {
  it("C4 새 세션으로 버려진 앞 id 까지 끝에서 모두 지우고, 로그에는 경로·id 가 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input({ turn: "t1" }));
    // The seat moved to another conversation: the next turn starts a fresh CLI session (`session-changed`).
    await ex.execute(input({ turn: "t1", sessionId: "sess-2" }));
    const [first, second] = [sessionIdOf(0)!, sessionIdOf(1)!];
    expect(first).not.toBe(second);
    expect(recordExists(first) && recordExists(second)).toBe(true);

    await ex.endSession(KEY);

    expect(recordExists(first)).toBe(false);
    expect(recordExists(second)).toBe(false);
    const discarded = logsNamed(logger, "claudecode.session.discarded");
    expect(discarded).toHaveLength(2);
    for (const entry of discarded) {
      expect(entry).toMatchObject({ level: "info", sessionKey: KEY, reason: "session-end", removed: 2 });
    }
    expect(logsNamed(logger, "claudecode.session.discard_failed")).toHaveLength(0);
    const text = JSON.stringify(logger.snapshot());
    expect(text).not.toContain(projects);
    expect(text).not.toContain(first);
    expect(text).not.toContain(second);
  });

  it("C4b 그림 때문에 이미 지운 id·CLI 에 없던 이어 쓰기 id 는 끝에서 다시 지우려 하지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    scripts.push(picture());
    await ex.execute(input({ turn: "t1" }));
    expect(recordExists(sessionIdOf(0)!)).toBe(false);
    expect(logsNamed(logger, "claudecode.session.discarded")).toEqual([
      expect.objectContaining({ reason: "picture" }),
    ]);

    // A plain run, then a resume the CLI cannot load (its record is gone) and the flat retry.
    await ex.execute(input({ turn: "t1" }));
    removeRecord(sessionIdOf(1)!);
    scripts.push({ lines: [resumeMissing], close: 1 }, plain());
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "done") }));
    expect(resumeOf(2)).toBe(sessionIdOf(1));
    const retried = sessionIdOf(3)!;

    await ex.endSession(KEY);

    expect(recordExists(retried)).toBe(false);
    expect(logsNamed(logger, "claudecode.session.discard_failed")).toHaveLength(0);
    expect(logsNamed(logger, "claudecode.session.discarded").map((e) => e["reason"])).toEqual(["picture", "session-end"]);
  });

  it("C5 한 키의 끝은 다른 키의 기록을 건드리지 않고, endAll 은 남은 키를 모두 지운다(reason shutdown)", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input({ sessionKey: KEY }));
    await ex.execute(input({ sessionKey: OTHER }));
    const [a, b] = [sessionIdOf(0)!, sessionIdOf(1)!];

    await ex.endSession(KEY);
    expect(recordExists(a)).toBe(false);
    expect(recordExists(b)).toBe(true);

    await ex.endAll();
    expect(recordExists(b)).toBe(false);
    expect(logsNamed(logger, "claudecode.session.discarded").map((e) => [e["sessionKey"], e["reason"]])).toEqual([
      [KEY, "session-end"],
      [OTHER, "shutdown"],
    ]);

    // Twice is harmless: nothing is left to remove.
    await ex.endAll();
    expect(logsNamed(logger, "claudecode.session.discarded")).toHaveLength(2);
    expect(logsNamed(logger, "claudecode.session.discard_failed")).toHaveLength(0);
  });

  it("C6 끝을 부른 직후 같은 키에서 시작한 새 run 의 세션은 남고, 다음 턴은 그 세션을 이어 쓴다", async () => {
    const ex = newExecutor();
    await ex.execute(input({ turn: "t1" }));
    const old = sessionIdOf(0)!;

    const ending = ex.endSession(KEY);
    await ex.execute(input({ turn: "n1", sessionId: "sess-2" }));
    await ending;
    const fresh = sessionIdOf(1)!;

    expect(recordExists(old)).toBe(false);
    expect(recordExists(fresh)).toBe(true);
    await ex.execute(input({ turn: "n2", sessionId: "sess-2", history: turnPair("n1", "done") }));
    expect(resumeOf(2)).toBe(fresh);
  });

  it("C7 끝 뒤의 다음 턴은 지운 세션을 이어 쓰려 하지 않고 새 --session-id 로 시작한다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input({ turn: "t1" }));
    await ex.endSession(KEY);
    await ex.execute(input({ turn: "t2", history: turnPair("t1", "done") }));
    expect(resumeOf(1)).toBeUndefined();
    expect(sessionIdOf(1)).toBeDefined();
    expect(sessionIdOf(1)).not.toBe(sessionIdOf(0));
    expect(logsNamed(logger, "claudecode.session.resume_failed")).toHaveLength(0);
  });

  it("C11 CLI 가 아직 안 끝났으면 기다렸다가(상한 5초) 지운다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ex = newExecutor();
    scripts.push(plain({ close: null }));
    await ex.execute(input());
    const id = sessionIdOf(0)!;

    let done = false;
    const ending = ex.endSession(KEY).then(() => {
      done = true;
    });
    await flush();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(done).toBe(false);
    expect(recordExists(id)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await ending;
    expect(recordExists(id)).toBe(false);
  });

  it("C11 종료(endAll)는 CLI 를 1초까지만 기다린다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ex = newExecutor();
    scripts.push(plain({ close: null }));
    await ex.execute(input());
    const id = sessionIdOf(0)!;

    let done = false;
    const ending = ex.endAll().then(() => {
      done = true;
    });
    await flush();
    await vi.advanceTimersByTimeAsync(900);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await ending;
    expect(recordExists(id)).toBe(false);
  });

  it("C12 지우기가 실패해도 끝은 resolve 하고 경고에 경로가 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    const out = await ex.execute(input());
    expect(out.assistantText).toBe("done");
    const removal = failFsCalls(fsPromises, "rm", (p) => path.dirname(p) === folder);

    try {
      await expect(ex.endSession(KEY)).resolves.toBeUndefined();
    } finally {
      removal.restore();
    }

    const warns = logsNamed(logger, "claudecode.session.discard_failed");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ level: "warn", sessionKey: KEY, cause: "session-end", reason: "remove-failed" });
    expect(JSON.stringify(warns[0])).not.toContain(projects);
  });

  it("C13 projects 폴더를 모르면 지우지 않고 projects-dir-unknown 경고, 끝은 resolve", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger, { dir: false });
    await ex.execute(input());
    await expect(ex.endSession(KEY)).resolves.toBeUndefined();
    expect(recordExists(sessionIdOf(0)!)).toBe(true);
    expect(logsNamed(logger, "claudecode.session.discard_failed")).toEqual([
      expect.objectContaining({ level: "warn", sessionKey: KEY, cause: "session-end", reason: "projects-dir-unknown" }),
    ]);
  });

  it("C19 sponge 가 넘기지 않은 사용자 자신의 세션 기록·다른 폴더는 끝·종료 뒤에도 그대로다", async () => {
    const ex = newExecutor();
    const mine = "11111111-2222-4333-8444-555555555555";
    const otherFolder = path.join(projects, "-Users-me-code");
    fs.mkdirSync(otherFolder);
    fs.writeFileSync(path.join(otherFolder, `${mine}.jsonl`), "{}\n");
    fs.writeFileSync(path.join(folder, `${mine}.jsonl`), "{}\n");
    fs.mkdirSync(path.join(folder, mine));
    await ex.execute(input());

    await ex.endSession(KEY);
    await ex.execute(input({ sessionKey: OTHER }));
    await ex.endAll();

    expect(recordExists(sessionIdOf(0)!)).toBe(false);
    expect(recordExists(sessionIdOf(1)!)).toBe(false);
    expect(fs.existsSync(path.join(otherFolder, `${mine}.jsonl`))).toBe(true);
    expect(fs.existsSync(path.join(folder, `${mine}.jsonl`))).toBe(true);
    expect(fs.existsSync(path.join(folder, mine))).toBe(true);
  });

  it("허브에 등록되어 허브의 endSession·endAll 이 이 실행기에 닿는다", async () => {
    const hub = new ClaudeCodeSessionEnds();
    const ex = newExecutor(undefined, { hub });
    await ex.execute(input({ sessionKey: KEY }));
    await ex.execute(input({ sessionKey: OTHER }));
    await hub.endSession(KEY as StoreSessionKey);
    expect(recordExists(sessionIdOf(0)!)).toBe(false);
    expect(recordExists(sessionIdOf(1)!)).toBe(true);
    await hub.endAll();
    expect(recordExists(sessionIdOf(1)!)).toBe(false);
  });

  it("한 번짜리 호출(toolsDisabled)은 세션 id 가 없어 추적하지 않는다 — 끝에 아무것도 지우지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    // A one-shot run's CLI advertises no tools.
    scripts.push({ lines: [JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [] }), result()] });
    await ex.execute(input({ toolsDisabled: true }));
    expect(sessionIdOf(0)).toBeUndefined();
    await ex.endSession(KEY);
    expect(logsNamed(logger, "claudecode.session.discarded")).toHaveLength(0);
    expect(logsNamed(logger, "claudecode.session.discard_failed")).toHaveLength(0);
  });
});

describe("종료 때 남은 CLI 세션 기록을 한 번에 지우기 (T-2276)", () => {
  /** Two conversations whose CLIs never exit unless killed by the test. */
  async function twoOpen(logger: InMemoryStructuredLogger, closes: [number | null, number | null] = [null, null], opts: { dir?: boolean } = {}) {
    const ex = newExecutor(logger, opts);
    scripts.push(plain({ close: closes[0] }), plain({ close: closes[1] }));
    await ex.execute(input({ sessionKey: KEY }));
    await ex.execute(input({ sessionKey: OTHER }));
    return { ex, a: sessionIdOf(0)!, b: sessionIdOf(1)! };
  }
  const count = (logger: InMemoryStructuredLogger, name: string) => logsNamed(logger, `claudecode.session.${name}`).length;

  it("E1 endAll 이 기다리는 동안 endAllNow 를 부르면 바로 지우고, 뒤늦게 끝난 endAll 은 로그를 더하지 않는다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const logger = new InMemoryStructuredLogger();
    const { ex, a, b } = await twoOpen(logger);
    const ending = ex.endAll();
    await flush();
    expect(recordExists(a) && recordExists(b)).toBe(true);
    ex.endAllNow();
    expect(recordExists(a)).toBe(false);
    expect(recordExists(b)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    await ending;
    expect(logsNamed(logger, "claudecode.session.discarded").map((e) => e["reason"])).toEqual(["shutdown", "shutdown"]);
    expect(count(logger, "discard_failed")).toBe(0);
    expect(count(logger, "shutdown_left")).toBe(0);
  });

  it("E2·E3 이미 지운 뒤에 다시 부른 endAllNow·endAll 은 로그를 더하지 않는다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const logger = new InMemoryStructuredLogger();
    const { ex } = await twoOpen(logger);
    const ending = ex.endAll();
    ex.endAllNow();
    const after = logger.snapshot().length;
    ex.endAllNow();
    await vi.advanceTimersByTimeAsync(1_100);
    await ending;
    await ex.endAll();
    ex.endAllNow();
    expect(logger.snapshot()).toHaveLength(after);
    expect(count(logger, "discarded")).toBe(2);
  });

  it.each(["endAll", "endAllNow"] as const)("E4 하나를 못 지우면(%s) 남은 수를 경고로 남기고 경로·id 는 적지 않는다", async (how) => {
    const logger = new InMemoryStructuredLogger();
    const { ex, a, b } = await twoOpen(logger, how === "endAll" ? [0, 0] : [null, null]);
    const removal = failFsCalls(fs, "rmSync", (p) => path.dirname(p) === folder && path.basename(p).startsWith(a));
    try {
      const ending = ex.endAll();
      if (how === "endAllNow") ex.endAllNow();
      await ending;
    } finally {
      removal.restore();
    }
    expect(recordExists(a)).toBe(true);
    expect(recordExists(b)).toBe(false);
    expect(count(logger, "discarded")).toBe(1);
    expect(logsNamed(logger, "claudecode.session.discard_failed")).toEqual([
      expect.objectContaining({ level: "warn", sessionKey: KEY, cause: "shutdown", reason: "remove-failed" }),
    ]);
    expect(logsNamed(logger, "claudecode.session.shutdown_left")).toEqual([
      expect.objectContaining({ level: "warn", left: 1, total: 2 }),
    ]);
    const text = JSON.stringify(logger.snapshot());
    for (const secret of [projects, a, b]) expect(text).not.toContain(secret);
  });

  it("E5 projects 폴더를 모르면 모두 남은 것으로 세고, 이미 없는 기록은 경고하되 세지 않는다", async () => {
    const unknown = new InMemoryStructuredLogger();
    const first = await twoOpen(unknown, [0, 0], { dir: false });
    await first.ex.endAll();
    expect(logsNamed(unknown, "claudecode.session.discard_failed").map((e) => e["reason"])).toEqual([
      "projects-dir-unknown",
      "projects-dir-unknown",
    ]);
    expect(logsNamed(unknown, "claudecode.session.shutdown_left")).toEqual([expect.objectContaining({ left: 2, total: 2 })]);

    spawned = [];
    const gone = new InMemoryStructuredLogger();
    const second = await twoOpen(gone, [0, 0]);
    removeRecord(second.a);
    await second.ex.endAll();
    expect(logsNamed(gone, "claudecode.session.discard_failed").map((e) => e["reason"])).toEqual(["not-found"]);
    expect(count(gone, "shutdown_left")).toBe(0);
  });

  it("E6 endAllNow 도 sponge 가 넘긴 id 만 지우고 사용자 자신의 기록은 그대로 둔다", async () => {
    const mine = "11111111-2222-4333-8444-555555555555";
    const elsewhere = path.join(projects, "-Users-me-code");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, `${mine}.jsonl`), "{}\n");
    writeRecord(mine);
    const { ex, a, b } = await twoOpen(new InMemoryStructuredLogger(), [0, 0]);
    const ending = ex.endAll();
    ex.endAllNow();
    expect(recordExists(a) || recordExists(b)).toBe(false);
    await ending;
    expect(fs.existsSync(path.join(elsewhere, `${mine}.jsonl`))).toBe(true);
    expect(fs.existsSync(path.join(folder, `${mine}.jsonl`))).toBe(true);
    expect(fs.existsSync(path.join(folder, mine, "tool-results", "out.txt"))).toBe(true);
  });

  it("E7 끝나지 않는 CLI 가 둘이어도 함께 1초만 기다린다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { ex, a, b } = await twoOpen(new InMemoryStructuredLogger());
    let done = false;
    const ending = ex.endAll().then(() => {
      done = true;
    });
    await flush();
    await vi.advanceTimersByTimeAsync(900);
    expect(done).toBe(false);
    expect(recordExists(a) && recordExists(b)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    // The two are killed at 1 s (T-2278); the fake CLI's `close` comes on a real event-loop turn.
    await flush();
    expect(done).toBe(true);
    await ending;
    expect(recordExists(a) || recordExists(b)).toBe(false);
  });

  it("E8 늦게 끝나는 CLI 의 기록은 그 CLI 가 끝난 뒤에 지운다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { ex, a, b } = await twoOpen(new InMemoryStructuredLogger(), [0, null]);
    const late = mockSpawn.mock.results[1]!.value as unknown as Child;
    setTimeout(() => late.emit("close", 0), 500);
    const ending = ex.endAll();
    await flush();
    await vi.advanceTimersByTimeAsync(400);
    expect(recordExists(b)).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(recordExists(a) || recordExists(b)).toBe(false);
    await ending;
  });
});

describe("종료 때 아직 산 CLI 를 끝낸 뒤 지우기 (T-2278)", () => {
  type Dies = NonNullable<Script["dies"]>;
  const childOf = (i: number) => mockSpawn.mock.results[i]!.value as unknown as Child;
  const sigkills = (i: number) => childOf(i).kill.mock.calls.filter((c) => c[0] === "SIGKILL").length;
  const names = (logger: InMemoryStructuredLogger, event: string) => logsNamed(logger, `claudecode.session.${event}`);
  const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const open = (dies: Dies, over: Partial<Script> = {}) => plain({ close: null, dies, ...over });

  /** Two conversations whose turns are over and whose CLIs still run. */
  async function two(a: Script, b: Script, opts: Parameters<typeof newExecutor>[1] = {}) {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger, opts);
    scripts.push(a, b);
    await ex.execute(input({ sessionKey: KEY }));
    await ex.execute(input({ sessionKey: OTHER }));
    return { ex, logger, a: sessionIdOf(0)!, b: sessionIdOf(1)! };
  }
  /** Follows a promise without waiting for it. */
  function follow(p: unknown) {
    const state = { done: false };
    void Promise.resolve(p).then(() => (state.done = true), () => (state.done = true));
    return state;
  }
  /** Runs the stop as `endAll` to its end, or as `endAll` cut at once by `endAllNow`. */
  async function stop(ex: ClaudeCodeAttemptExecutor, how: "endAll" | "endAllNow") {
    const ending = ex.endAll();
    if (how === "endAllNow") ex.endAllNow();
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    await vi.advanceTimersByTimeAsync(500);
    await ending;
  }

  it("F1 1초를 넘긴 CLI 는 SIGKILL 하고, 끝난 뒤에 그 기록을 지운다", async () => {
    fakeTimers();
    const { ex, a, b } = await two(open("sigkill"), open("sigkill"));
    const ending = ex.endAll();
    const state = follow(ending);
    await flush();
    await vi.advanceTimersByTimeAsync(900);
    expect([sigkills(0), sigkills(1)]).toEqual([0, 0]);
    expect(recordExists(a) && recordExists(b)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(state.done).toBe(true);
    expect([sigkills(0), sigkills(1)]).toEqual([1, 1]);
    expect(recordExists(a) || recordExists(b)).toBe(false);
    expect(closedWithRecord).toEqual([[a, true], [b, true]]);
  });

  it("F2 스스로 끝난 CLI 에는 신호를 보내지 않고, 보낸 수를 경고 한 줄로 남긴다", async () => {
    fakeTimers();
    const { ex, logger, a, b } = await two(open("sigkill"), open("sigkill"));
    setTimeout(() => childOf(0).emit("close", 0), 500);
    await stop(ex, "endAll");
    expect([sigkills(0), sigkills(1)]).toEqual([0, 1]);
    expect(recordExists(a) || recordExists(b)).toBe(false);
    expect(names(logger, "shutdown_killed")).toEqual([expect.objectContaining({ level: "warn", killed: 1 })]);
  });

  it("F3 모두 스스로 끝나면 신호도 새 경고도 없다", async () => {
    const { ex, logger } = await two(plain(), plain());
    await ex.endAll();
    expect([sigkills(0), sigkills(1)]).toEqual([0, 0]);
    expect(names(logger, "shutdown_killed")).toHaveLength(0);
    expect(names(logger, "shutdown_left")).toHaveLength(0);
  });

  it("F4 SIGKILL 뒤에도 끝났다는 소식이 없으면 0.5초만 더 기다리고 지운다", async () => {
    fakeTimers();
    const { ex, a, b } = await two(open("silently"), plain());
    const ending = ex.endAll();
    const state = follow(ending);
    await flush();
    await vi.advanceTimersByTimeAsync(1_400);
    await flush();
    expect(state.done).toBe(false);
    expect(recordExists(a)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(state.done).toBe(true);
    expect(recordExists(a) || recordExists(b)).toBe(false);
  });

  it("F5 endAllNow 만 불러도 기다리지 않고 SIGKILL 한 뒤 지운다", async () => {
    const { ex, logger, a, b } = await two(open("sigkill"), open("sigkill"));
    ex.endAllNow();
    expect([sigkills(0), sigkills(1)]).toEqual([1, 1]);
    expect(recordExists(a) || recordExists(b)).toBe(false);
    expect(names(logger, "shutdown_killed")).toEqual([expect.objectContaining({ killed: 2 })]);
  });

  it("F5 endAll 이 기다리는 중 endAllNow 가 와도 신호·로그는 한 번씩이다", async () => {
    fakeTimers();
    const { ex, logger } = await two(open("sigkill"), open("sigkill"));
    await stop(ex, "endAllNow");
    expect([sigkills(0), sigkills(1)]).toEqual([1, 1]);
    expect(names(logger, "shutdown_killed")).toHaveLength(1);
    expect(names(logger, "discarded")).toHaveLength(2);
    const before = logger.snapshot().length;
    ex.endAllNow();
    await ex.endAll();
    expect(logger.snapshot()).toHaveLength(before);
  });

  it.each(["endAll", "endAllNow"] as const)("F6 신호를 못 보낸 CLI 의 세션은 지웠어도 남은 수에 센다(%s)", async (how) => {
    fakeTimers();
    const { ex, logger, a, b } = await two(open("refuses"), open("sigkill"));
    await stop(ex, how);
    expect(recordExists(a) || recordExists(b)).toBe(false);
    expect(names(logger, "shutdown_left")).toEqual([expect.objectContaining({ level: "warn", left: 1, total: 2 })]);
    expect(names(logger, "shutdown_killed")).toEqual([expect.objectContaining({ killed: 1 })]);
    const text = JSON.stringify(logger.snapshot());
    for (const secret of [projects, a, b, '"pid"']) expect(text).not.toContain(secret);
  });

  it("F7 신호도 삭제도 실패한 세션은 한 번만 센다", async () => {
    const { ex, logger, a } = await two(open("refuses"), plain());
    const removal = failFsCalls(fs, "rmSync", (p) => path.dirname(p) === folder && path.basename(p).startsWith(a));
    try {
      ex.endAllNow();
    } finally {
      removal.restore();
    }
    expect(names(logger, "shutdown_left")).toEqual([expect.objectContaining({ left: 1, total: 2 })]);
  });

  it.each(["endAll", "endAllNow"] as const)("G1 세션 끝이 CLI 를 기다리는 중 멈춰도 그 세션을 지운다(%s)", async (how) => {
    fakeTimers();
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    scripts.push(open("sigkill"));
    await ex.execute(input());
    const id = sessionIdOf(0)!;
    const ending = ex.endSession(KEY);
    await flush();
    await stop(ex, how);
    expect(sigkills(0)).toBe(1);
    expect(recordExists(id)).toBe(false);
    const after = logger.snapshot().length;
    await vi.advanceTimersByTimeAsync(5_000);
    await ending;
    expect(logger.snapshot()).toHaveLength(after);
    expect(names(logger, "discarded")).toEqual([expect.objectContaining({ sessionKey: KEY, reason: "shutdown", removed: 2 })]);
    expect(names(logger, "discard_failed")).toHaveLength(0);
  });

  it.each(["endAll", "endAllNow"] as const)("G2 그림이 간 run 이 CLI 를 기다리는 중 멈춰도 그 세션을 지운다(%s)", async (how) => {
    fakeTimers();
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    scripts.push({ ...picture(), close: null, dies: "sigkill" });
    const run = ex.execute(input());
    const state = follow(run);
    await untilWaitingForExit();
    expect(state.done).toBe(false);
    await stop(ex, how);
    expect(sigkills(0)).toBe(1);
    expect(recordExists(sessionIdOf(0)!)).toBe(false);
    const after = logger.snapshot().length;
    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    expect(logger.snapshot()).toHaveLength(after);
    expect(names(logger, "discarded").map((e) => e["reason"])).toEqual(["shutdown"]);
    expect(names(logger, "discard_failed")).toHaveLength(0);
    // A second stop finds nothing the finished run left behind.
    await ex.endAll();
    expect(logger.snapshot()).toHaveLength(after);
  });

  it("G3 세션 끝이 이미 지우던 중이면, 찾지 못한 기록을 실패로 적지 않고 결과는 한 줄이다", async () => {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    await ex.execute(input());
    const id = sessionIdOf(0)!;
    // The session end has removed both entries and is held before it can say so.
    const realRm = fsPromises.rm;
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    let removed = 0;
    const spy = vi.spyOn(fsPromises, "rm").mockImplementation(async (p, o) => {
      await realRm(p, o);
      if (path.dirname(String(p)) === folder && ++removed === 2) await held;
    });
    syncBuiltinESMExports();
    try {
      const ending = ex.endSession(KEY);
      await vi.waitFor(() => expect(removed).toBe(2));
      expect(recordExists(id)).toBe(false);
      ex.endAllNow();
      release();
      await ending;
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(names(logger, "discarded")).toEqual([expect.objectContaining({ sessionKey: KEY, reason: "shutdown" })]);
    expect(names(logger, "discard_failed")).toHaveLength(0);
    expect(names(logger, "shutdown_left")).toHaveLength(0);
  });

  it("G4 세션 끝이 기다리는 동안 시작한 새 대화의 세션은 남고, 다음 턴이 이어 쓴다", async () => {
    const ex = newExecutor();
    scripts.push(open("sigkill"));
    await ex.execute(input({ turn: "t1" }));
    const ending = ex.endSession(KEY);
    await ex.execute(input({ turn: "n1", sessionId: "sess-2" }));
    const [old, fresh] = [sessionIdOf(0)!, sessionIdOf(1)!];
    expect(recordExists(old)).toBe(true);
    childOf(0).emit("close", 0);
    await ending;
    expect(recordExists(old)).toBe(false);
    expect(recordExists(fresh)).toBe(true);
    await ex.execute(input({ turn: "n2", sessionId: "sess-2", history: turnPair("n1", "done") }));
    expect(resumeOf(2)).toBe(fresh);
  });

  it("G5 그 상태에서 멈추면 앞 세션과 새 세션을 모두 지우고, 사용자 자신의 기록은 남긴다", async () => {
    const mine = "11111111-2222-4333-8444-555555555555";
    writeRecord(mine);
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    scripts.push(open("sigkill"));
    await ex.execute(input({ turn: "t1" }));
    const ending = ex.endSession(KEY);
    await ex.execute(input({ turn: "n1", sessionId: "sess-2" }));
    fakeTimers();
    ex.endAllNow();
    await flush();
    await ending;
    expect(recordExists(sessionIdOf(0)!) || recordExists(sessionIdOf(1)!)).toBe(false);
    expect(names(logger, "discarded").map((e) => e["reason"])).toEqual(["shutdown", "shutdown"]);
    expect(recordExists(mine)).toBe(true);
  });

  it.each(["endAll", "endAllNow"] as const)("T1 projects 폴더를 몰라도 임시 파일은 지운다(%s)", async (how) => {
    fakeTimers();
    const temp = path.join(projects, "tmp-root");
    const { ex, logger, a, b } = await two(plain(), plain(), { dir: false, temp });
    for (const id of [a, b]) fs.mkdirSync(path.join(temp, "-proj", id, "images"), { recursive: true });
    await stop(ex, how);
    expect(fs.readdirSync(path.join(temp, "-proj"))).toEqual([]);
    expect(names(logger, "discard_failed").map((e) => e["reason"])).toEqual(["projects-dir-unknown", "projects-dir-unknown"]);
    expect(names(logger, "shutdown_left")).toEqual([expect.objectContaining({ left: 2, total: 2 })]);
  });

  it.each(["abort", "endAll", "endAllNow"] as const)("A1·A2 CLI 를 띄우기 전에 %s 가 오면 띄우지 않고 토큰을 거둔다", async (how) => {
    const mcp = stubMcp();
    const ex = newExecutor(undefined, { mcp });
    const abort = new AbortController();
    const run = ex.execute(input({ abortSignal: abort.signal }));
    expect(mockSpawn).not.toHaveBeenCalled();
    if (how === "abort") abort.abort();
    else void ex[how]();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mcp.revoked).toEqual(["tok-1"]);
  });

  it("A3 멈춘 뒤의 run 은 CLI 를 띄우지 않는다", async () => {
    const ex = newExecutor();
    await ex.endAll();
    await expect(ex.execute(input())).rejects.toMatchObject({ name: "AbortError" });
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

describe("세션 끝·그림 정리에서 5초를 넘긴 CLI 를 끝낸 뒤 지우기 (T-2280)", () => {
  const childOf = (i: number) => mockSpawn.mock.results[i]!.value as unknown as Child;
  const sigkills = (i: number) => childOf(i).kill.mock.calls.filter((c) => c[0] === "SIGKILL").length;
  const names = (logger: InMemoryStructuredLogger, event: string) => logsNamed(logger, `claudecode.session.${event}`);
  const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  /** Waits for the removal's real file work without moving the fake clock. */
  const until = async (done: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!done()) {
      if (Date.now() > deadline) throw new Error("the removal did not finish without the clock moving");
      await flush(1);
    }
  };

  /** One conversation whose turn is over, then its session end started while its CLI still runs. */
  async function ending(dies: NonNullable<Script["dies"]>) {
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    scripts.push(plain({ close: null, dies }));
    await ex.execute(input());
    const id = sessionIdOf(0)!;
    fakeTimers();
    const state = { done: false };
    const promise = ex.endSession(KEY).then(() => {
      state.done = true;
    });
    await flush();
    const wait = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await flush();
    };
    return { ex, logger, id, state, promise, wait };
  }

  it("H1 5초를 넘긴 CLI 는 SIGKILL 하고 끝난 뒤에 지운다 — 늦게 쓰는 CLI 가 기록을 되살리지 않는다", async () => {
    const { logger, id, state, wait } = await ending("sigkill");
    // A CLI in the middle of a tool call writes its record again when it gets around to it, unless it is gone.
    let gone = false;
    childOf(0).once("close", () => (gone = true));
    setTimeout(() => {
      if (!gone) writeRecord(id);
    }, 5_500);
    await wait(4_900);
    expect(sigkills(0)).toBe(0);
    expect(recordExists(id)).toBe(true);
    expect(state.done).toBe(false);
    await wait(200);
    expect(sigkills(0)).toBe(1);
    await until(() => state.done);
    expect(closedWithRecord).toEqual([[id, true]]);
    await wait(900);
    expect(recordExists(id)).toBe(false);
    expect(names(logger, "discard_killed")).toEqual([
      expect.objectContaining({ level: "warn", sessionKey: KEY, cause: "session-end", killed: 1 }),
    ]);
    expect(names(logger, "discard_left")).toHaveLength(0);
  });

  it("H2 5초 안에 스스로 끝난 CLI 에는 SIGKILL 을 보내지 않는다", async () => {
    const { logger, id, state, wait } = await ending("sigkill");
    setTimeout(() => childOf(0).emit("close", 0), 2_000);
    await wait(2_100);
    await until(() => state.done);
    expect(sigkills(0)).toBe(0);
    expect(recordExists(id)).toBe(false);
    expect(names(logger, "discard_killed")).toHaveLength(0);
    expect(names(logger, "discard_left")).toHaveLength(0);
  });

  it("H3 SIGKILL 뒤에도 끝났다는 소식이 없으면 0.5초만 더 기다리고 지운다", async () => {
    const { logger, id, state, wait } = await ending("silently");
    await wait(5_300);
    expect(sigkills(0)).toBe(1);
    expect(state.done).toBe(false);
    expect(recordExists(id)).toBe(true);
    await wait(300);
    await until(() => state.done);
    expect(recordExists(id)).toBe(false);
    expect(names(logger, "discard_left")).toHaveLength(0);
  });

  it("H4 신호를 못 보낸 CLI 의 기록도 지우고 경고를 남긴다", async () => {
    const { logger, id, state, wait } = await ending("refuses");
    await wait(5_600);
    await until(() => state.done);
    expect(recordExists(id)).toBe(false);
    expect(names(logger, "discard_left")).toEqual([
      expect.objectContaining({ level: "warn", sessionKey: KEY, cause: "session-end" }),
    ]);
    expect(names(logger, "discard_killed")).toHaveLength(0);
    const text = JSON.stringify(logger.snapshot());
    expect(text).not.toContain(projects);
    expect(text).not.toContain(id);
    expect(text).not.toContain('"pid"');
  });

  it.each(["sigkill", "silently"] as const)("H5 그림 run 의 안 끝나는 CLI 도 SIGKILL 한 뒤 지운다(%s)", async (dies) => {
    fakeTimers();
    const logger = new InMemoryStructuredLogger();
    const ex = newExecutor(logger);
    scripts.push({ ...picture(), close: null, dies });
    let answer: string | undefined;
    const run = Promise.resolve(ex.execute(input())).then((o) => {
      answer = o.assistantText;
    });
    await untilWaitingForExit();
    await vi.advanceTimersByTimeAsync(4_900);
    await flush();
    const id = sessionIdOf(0)!;
    expect(answer).toBeUndefined();
    expect(recordExists(id)).toBe(true);
    await vi.advanceTimersByTimeAsync(700);
    await flush();
    await until(() => answer !== undefined);
    expect(answer).toBe("done");
    await run;
    expect(sigkills(0)).toBe(1);
    expect(recordExists(id)).toBe(false);
    expect(names(logger, "discard_killed")).toEqual([expect.objectContaining({ cause: "picture" })]);
    if (dies === "sigkill") expect(closedWithRecord).toEqual([[id, true]]);
  });

  it.each(["endAll", "endAllNow"] as const)("H6 SIGKILL 을 기다리는 중 온 종료가 넘겨받아 한 번만 지운다(%s)", async (how) => {
    const { ex, logger, id, promise, wait } = await ending("silently");
    await wait(5_100);
    const stopping = how === "endAll" ? ex.endAll() : Promise.resolve(ex.endAllNow());
    await flush();
    await wait(1_000);
    await wait(500);
    await stopping;
    expect(sigkills(0)).toBe(1);
    expect(recordExists(id)).toBe(false);
    expect(names(logger, "discarded").map((e) => e["reason"])).toEqual(["shutdown"]);
    expect(names(logger, "discard_failed")).toHaveLength(0);
    const before = logger.snapshot().length;
    await wait(500);
    await promise;
    expect(logger.snapshot()).toHaveLength(before);
  });
});
