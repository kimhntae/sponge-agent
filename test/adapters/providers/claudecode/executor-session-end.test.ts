import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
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
import { stubMcp } from "../../../helpers/claudecode-mcp.js";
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
type Script = { lines: string[]; close?: number | null };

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

function makeChild(script: Script): Child {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.pid = 1;
  let closed = false;
  const close = (code: number | null) => {
    if (closed) return;
    closed = true;
    child.emit("close", code);
  };
  child.kill = vi.fn(() => {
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
  mockSpawn.mockReset();
  mockSpawn.mockImplementation(((_cmd: string, args: string[]) => {
    spawned.push({ args });
    const script = scripts.shift() ?? plain();
    const fresh = argAfter(args, "--session-id");
    // A resume the CLI cannot load writes nothing; a session it runs gets its record.
    if (fresh !== undefined) writeRecord(fresh);
    return makeChild(script);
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

function newExecutor(logger?: InMemoryStructuredLogger, opts: { dir?: boolean; hub?: ClaudeCodeSessionEnds } = {}) {
  return new ClaudeCodeAttemptExecutor({
    mcp: stubMcp(),
    locale: "ko",
    ...(logger ? { logger } : {}),
    ...(opts.dir === false ? {} : { cliProjectsDir: projects }),
    ...(opts.hub ? { sessionEnds: opts.hub } : {}),
  });
}
const logsNamed = (logger: InMemoryStructuredLogger, event: string) => logger.snapshot().filter((e) => e.event === event);
const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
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
