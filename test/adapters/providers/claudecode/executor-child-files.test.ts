/** T-2366 — claude 에 넘기는 파일은 어느 갈래에서나 주입한 폴더에만 생기고, 끝나면 없다. spawn 만 가짜, fs 는 실제다. */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { fakeClaudeChild } from "../../../helpers/fake-claude-child.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { oneshotFolder } from "../../../helpers/work-folders.js";

const KEY = normalizeStoreSessionKey("project:main:test");
const LONG = "가".repeat(5_000);
const result = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: "result", subtype: "success", result: "답", is_error: false, usage: {}, ...over });

let root: string;
let dir: string;
let tmp: string;
let seen: { dir: string; mode: number }[];

const ours = (folder: string): string[] => fs.readdirSync(folder).filter((n) => /^sponge-(mcp|sp)-/.test(n));

beforeEach(() => {
  root = makeTempDir("sponge-exec-files-");
  dir = path.join(root, "cli-files");
  tmp = path.join(root, "tmp");
  for (const d of [dir, tmp]) fs.mkdirSync(d);
  vi.stubEnv("TMPDIR", tmp);
  seen = [];
  vi.mocked(spawn).mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupDir(root);
});

/** 띄우는 순간 두 파일이 어디에 어떤 권한으로 있는지 적고 `turns` 로 답한다. */
function claudeAnswers(turns: string[][], exitCode = 0, onSpawn: () => void = () => undefined): void {
  vi.mocked(spawn).mockImplementation(((_command: string, args: string[]) => {
    for (const flag of ["--mcp-config", "--system-prompt-file"]) {
      const file = args[args.indexOf(flag) + 1]!;
      expect(args).toContain(flag);
      seen.push({ dir: path.dirname(file), mode: fs.statSync(file).mode & 0o777 });
    }
    expect(ours(tmp)).toEqual([]);
    queueMicrotask(onSpawn);
    return fakeClaudeChild(turns, exitCode);
  }) as never);
}

const executor = (warm = false, childFilesDir = dir) =>
  new ClaudeCodeAttemptExecutor({
    mcp: stubMcp(), locale: "ko", childFilesDir, oneshotWorkFolder: oneshotFolder(root), ...(warm ? { warmIdleMs: 60_000 } : {}),
  });

const input = (over: Partial<AttemptInput> = {}): AttemptInput => ({
  runId: "run-1", sessionId: "sess-1", attempt: 1, provider: "claudecode", model: "cc-sonnet",
  history: [], turn: "hello", sessionKey: KEY, abortSignal: new AbortController().signal, workingDir: root,
  systemContext: { stable: LONG, variable: "" }, ...over,
});

const inPlace = (): void => {
  expect(seen).toEqual([{ dir, mode: 0o600 }, { dir, mode: 0o600 }]);
  expect(ours(tmp)).toEqual([]);
};

describe("PM-35 T-2366 claude 가 읽을 파일의 자리", () => {
  it("X1·X5 한 번 쓰는 프로세스", async () => {
    claudeAnswers([[claudeInitLine(), result()]]);
    expect((await executor().execute(input())).assistantText).toBe("답");
    inPlace();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("X3 도구 없는 호출", async () => {
    claudeAnswers([[claudeInitLine({ tools: [], mcp_servers: [] }), result()]]);
    await executor().execute(input({ toolsDisabled: true }));
    inPlace();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it.each(["endSession", "endAll"] as const)("X2·X7 살려 두는 프로세스 — 턴 사이에는 있고 %s 뒤에는 없다", async (end) => {
    claudeAnswers([[claudeInitLine(), result()], [claudeInitLine(), result()]]);
    const ex = executor(true);
    await ex.execute(input());
    inPlace();
    expect(fs.readdirSync(dir)).toHaveLength(2);
    await (end === "endAll" ? ex.endAll() : ex.endSession(KEY));
    await vi.waitFor(() => expect(fs.readdirSync(dir)).toEqual([]));
  });

  it("X4 폴더가 없으면 띄우지 않고 실패한다 — 다른 자리에 쓰지도, 폴더를 만들지도 않는다", async () => {
    const missing = path.join(root, "missing");
    await expect(executor(false, missing).execute(input())).rejects.toMatchObject({ code: "ENOENT" });
    expect(spawn).not.toHaveBeenCalled();
    expect(fs.existsSync(missing)).toBe(false);
    expect(ours(tmp)).toEqual([]);
  });

  it("X6 실패하거나 중단된 run 도 파일을 남기지 않는다", async () => {
    claudeAnswers([[claudeInitLine(), result({ is_error: true, subtype: "error_during_execution" })]], 1);
    await expect(executor().execute(input())).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual([]);

    const abort = new AbortController();
    claudeAnswers([[claudeInitLine()]], 0, () => abort.abort());
    await expect(executor().execute(input({ abortSignal: abort.signal }))).rejects.toMatchObject({ name: "AbortError" });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
