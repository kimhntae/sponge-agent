/**
 * T-1884 — 세션 없는 단발 호출(`toolsDisabled`, `workingDir` 없음 — 압축 요약·증류·일일 요약)은 조립이 만든
 * 고정 작업 폴더 하나에서 띄운다. 호출마다 새 임시 폴더를 쓰면 CLI 가 그만큼 `~/.claude/projects/<폴더>` 를 남겼다.
 * 폴더는 지우지 않고, 비어 있지 않으면 실행기마다 경고 한 번. 옵션이 없으면 게이트웨이 cwd 로 폴백하지 않고 실패한다
 * (2026-10-12 F-1). 이 파일은 실제 fs 를 쓴다 — spawn 만 가짜다.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { oneshotFolder } from "../../../helpers/work-folders.js";

const mockSpawn = vi.mocked(spawn);
const EVENT = "claudecode.oneshot_dir_not_empty";

function makeInput(overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-claude-sonnet-4-5",
    history: [],
    turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

const RESULT_LINE = JSON.stringify({
  type: "result",
  subtype: "success",
  result: "hello",
  is_error: false,
  usage: { input_tokens: 1, output_tokens: 1 },
});

/** A child that plays `lines` and exits with `closeCode` (`null`: never exits by itself). */
function child(lines: string[], closeCode: number | null = 0) {
  const c = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
    pid: number;
    kill: ReturnType<typeof vi.fn>;
  };
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  c.pid = 4242;
  c.kill = vi.fn(() => {
    setImmediate(() => c.emit("close", 143));
  });
  setImmediate(() => {
    for (const line of lines) c.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
    if (closeCode !== null) c.emit("close", closeCode);
  });
  return c as unknown as ReturnType<typeof spawn>;
}

const toollessOk = () => child([claudeInitLine({ tools: [], mcp_servers: [] }), RESULT_LINE]);
const toolOk = () => child([claudeInitLine(), RESULT_LINE]);
const cwdOf = (i: number): unknown => (mockSpawn.mock.calls[i]?.[2] as { cwd?: string } | undefined)?.cwd;

let root: string;
let oneshotDir: string;

beforeEach(() => {
  mockSpawn.mockReset();
  root = mkdtempSync(join(tmpdir(), "sponge-t1884-oneshot-"));
  oneshotDir = join(root, "oneshot");
  // The assembly makes the folder; the test stands in for it.
  mkdirSync(oneshotDir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("T-1884 단발 호출의 고정 작업 폴더", () => {
  it("OW-3 단발 호출 두 번의 spawn cwd 가 둘 다 주입한 폴더다", async () => {
    mockSpawn.mockImplementation(() => toollessOk());
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", oneshotWorkFolder: oneshotFolder(oneshotDir) });
    await executor.execute(makeInput({ toolsDisabled: true }));
    await executor.execute(makeInput({ toolsDisabled: true }));
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(cwdOf(0)).toBe(oneshotDir);
    expect(cwdOf(1)).toBe(oneshotDir);
    expect(cwdOf(1)).not.toBe(process.cwd());
  });

  it("OW-4 정상 종료 뒤 폴더가 남는다", async () => {
    mockSpawn.mockImplementation(() => toollessOk());
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", oneshotWorkFolder: oneshotFolder(oneshotDir) }).execute(
      makeInput({ toolsDisabled: true }),
    );
    expect(existsSync(oneshotDir)).toBe(true);
  });

  it("OW-5 자식이 비정상 종료해도 폴더와 심은 파일이 그대로다", async () => {
    writeFileSync(join(oneshotDir, "planted"), "x");
    mockSpawn.mockImplementation(() => child([], 1));
    await expect(
      new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", oneshotWorkFolder: oneshotFolder(oneshotDir) }).execute(
        makeInput({ toolsDisabled: true }),
      ),
    ).rejects.toThrow();
    expect(existsSync(join(oneshotDir, "planted"))).toBe(true);
  });

  it("OW-6 abort 로 중단돼도 폴더와 심은 파일이 그대로다", async () => {
    writeFileSync(join(oneshotDir, "planted"), "x");
    mockSpawn.mockImplementation(() => child([], null));
    const ac = new AbortController();
    const run = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", oneshotWorkFolder: oneshotFolder(oneshotDir) }).execute(
      makeInput({ toolsDisabled: true, abortSignal: ac.signal }),
    );
    setImmediate(() => setImmediate(() => ac.abort()));
    // The outcome of the abort (rejection or a normal return) is not this case's concern — only the folder is.
    await Promise.resolve(run).catch(() => undefined);
    expect(existsSync(join(oneshotDir, "planted"))).toBe(true);
  });

  it("OW-7 옵션 없이 단발 호출 — spawn 없이 실패하고 오류 글에 이유가 있다(게이트웨이 cwd 로 폴백하지 않는다)", async () => {
    mockSpawn.mockImplementation(() => toollessOk());
    const run = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(makeInput({ toolsDisabled: true }));
    await expect(run).rejects.toThrow(/\S/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("OW-8 빈 폴더면 두 번 호출해도 경고가 없다", async () => {
    mockSpawn.mockImplementation(() => toollessOk());
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger, oneshotWorkFolder: oneshotFolder(oneshotDir) });
    await executor.execute(makeInput({ toolsDisabled: true }));
    await executor.execute(makeInput({ toolsDisabled: true }));
    expect(logger.snapshot().filter((e) => e.event === EVENT)).toHaveLength(0);
  });

  it("OW-9 폴더에 파일이 있으면 두 번 호출에 경고는 한 번 — path·entries, 파일은 지우지 않는다", async () => {
    writeFileSync(join(oneshotDir, "stray"), "x");
    mockSpawn.mockImplementation(() => toollessOk());
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger, oneshotWorkFolder: oneshotFolder(oneshotDir) });
    await executor.execute(makeInput({ toolsDisabled: true }));
    await executor.execute(makeInput({ toolsDisabled: true }));
    const warns = logger.snapshot().filter((e) => e.event === EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ level: "warn", path: oneshotDir, entries: 1 });
    expect(readdirSync(oneshotDir)).toEqual(["stray"]);
  });

  it("T2 OW-10 호출부가 workingDir 를 명시했으면 그것을 따르고 고정 폴더를 쓰지 않는다", async () => {
    const given = join(root, "daily");
    mkdirSync(given);
    mockSpawn.mockImplementation(() => toollessOk());
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", oneshotWorkFolder: oneshotFolder(oneshotDir) }).execute(
      makeInput({ toolsDisabled: true, workingDir: given }),
    );
    expect(cwdOf(0)).toBe(given);
  });

  it("T3 OW-11 toolsDisabled 가 아닌 일반 run 은 고정 폴더를 쓰지 않고 받은 폴더에서 뜬다", async () => {
    mockSpawn.mockImplementation(() => toolOk());
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", oneshotWorkFolder: oneshotFolder(oneshotDir) }).execute(
      makeInput({ workingDir: root }),
    );
    expect(cwdOf(0)).toBe(root);
  });

  it("OW-11b 폴더가 실행 중 지워졌으면 폴더 없음으로 실패하고 다시 만들지 않는다", async () => {
    rmSync(oneshotDir, { recursive: true });
    // A real spawn in a missing cwd fails with ENOENT; the fake does the same.
    mockSpawn.mockImplementation(() => {
      const c = child([], null);
      setImmediate(() => (c as unknown as EventEmitter).emit("error", Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" })));
      return c;
    });
    await expect(
      new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", oneshotWorkFolder: oneshotFolder(oneshotDir) }).execute(
        makeInput({ toolsDisabled: true }),
      ),
    ).rejects.toThrow(oneshotDir);
    expect(existsSync(oneshotDir)).toBe(false);
  });
});
