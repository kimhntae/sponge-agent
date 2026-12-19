/**
 * T-1884 — claude-native 검색은 조립이 만든 고정 작업 폴더 하나에서 띄우고, 끝나도 지우지 않는다.
 * 폴더가 비어 있지 않으면 경고를 백엔드마다 한 번만 남긴다. 이 파일은 실제 fs 를 쓴다(폴더가 남는지·안의 파일이 그대로인지 본다).
 * spawn 은 가짜 — 실측 fixture 를 흘려 정상 결과를 낸다.
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClaudeNativeBackend } from "../../../../../src/adapters/tools/web/search-providers/claude-native.js";
import type { SearchRunParams } from "../../../../../src/adapters/tools/web/search-providers/types.js";
import type { AwakeTimer } from "../../../../../src/platform/clock/wake-signal.js";
import { InMemoryStructuredLogger } from "../../../../../src/platform/observability/structured-logger.js";
import { searchFolder } from "../../../../helpers/work-folders.js";

const FIXTURE_LINES = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../../../../fixtures/web/claude-native-websearch.stream.jsonl"),
  "utf8",
)
  .split("\n")
  .filter((l) => l.trim());

const EVENT = "web_search.claude_native.work_dir_not_empty";

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> };

function fakeChild(lines: readonly string[]): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => {
    setImmediate(() => child.emit("close", 143));
  });
  setImmediate(() => {
    for (const line of lines) child.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
  });
  return child;
}

/** A spawn that records each cwd and plays the fixture (or nothing, for a run that hangs). */
function recordingSpawn(lines: readonly string[] = FIXTURE_LINES) {
  const cwds: string[] = [];
  const spawnFn = vi.fn((_cmd: string, _args: string[], options: { cwd: string }) => {
    cwds.push(options.cwd);
    return fakeChild(lines);
  });
  return { spawnFn, cwds };
}

function params(overrides: Partial<SearchRunParams> = {}): SearchRunParams {
  return {
    cfg: { claudeNative: { timeoutSeconds: 5 } },
    query: "pnpm 10 release notes",
    count: 5,
    timeoutSeconds: 5,
    extras: {},
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** Fires every timeout on the next turn, so a hanging search times out at once. */
const immediateTimer: AwakeTimer = {
  awakeTimeout(_ms, fire) {
    const t = setImmediate(fire);
    return () => clearImmediate(t);
  },
};

let root: string;
let workDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sponge-t1884-search-"));
  workDir = join(root, "web-search");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The assembly makes the folder; the test stands in for it. */
function makeWorkDir(): void {
  mkdirSync(workDir);
}

describe("T-1884 claude-native 고정 작업 폴더", () => {
  it("OW-12 검색 두 번의 spawn cwd 가 둘 다 주입한 폴더다", async () => {
    makeWorkDir();
    const { spawnFn, cwds } = recordingSpawn();
    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(workDir));
    expect((await backend.run(params())).ok).toBe(true);
    expect((await backend.run(params())).ok).toBe(true);
    expect(cwds).toEqual([workDir, workDir]);
  });

  it("OW-12b 같은 백엔드로 동시에 두 건 — 둘 다 같은 폴더에서 돌고 결과를 내며 폴더는 남는다", async () => {
    makeWorkDir();
    const { spawnFn, cwds } = recordingSpawn();
    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(workDir));
    const [a, b] = await Promise.all([backend.run(params()), backend.run(params())]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(cwds).toEqual([workDir, workDir]);
    expect(existsSync(workDir)).toBe(true);
  });

  it("OW-13 성공·타임아웃·abort 뒤에도 폴더와 안에 심은 파일이 그대로다", async () => {
    makeWorkDir();
    const planted = join(workDir, "planted.txt");
    writeFileSync(planted, "x");

    const ok = createClaudeNativeBackend(recordingSpawn().spawnFn as never, searchFolder(workDir));
    expect((await ok.run(params())).ok).toBe(true);
    expect(existsSync(planted)).toBe(true);

    const slow = createClaudeNativeBackend(recordingSpawn([]).spawnFn as never, searchFolder(workDir), immediateTimer);
    expect(await slow.run(params())).toMatchObject({ ok: false, reason: "timeout" });
    expect(existsSync(planted)).toBe(true);

    const ac = new AbortController();
    const hang = createClaudeNativeBackend(recordingSpawn([]).spawnFn as never, searchFolder(workDir));
    const pending = hang.run(params({ signal: ac.signal }));
    setImmediate(() => ac.abort());
    expect(await pending).toMatchObject({ ok: false, reason: "unavailable" });
    expect(existsSync(planted)).toBe(true);
    expect(existsSync(workDir)).toBe(true);
  });

  it("OW-13b 폴더가 없으면 실패 결과(예외 아님)이고 폴더를 다시 만들지 않는다", async () => {
    const missing = join(root, "gone");
    // A real spawn in a missing cwd emits `error` (ENOENT); the fake does the same.
    const spawnFn = vi.fn(() => {
      const child = fakeChild([]);
      setImmediate(() => child.emit("error", Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" })));
      return child;
    });
    const outcome = await createClaudeNativeBackend(spawnFn as never, searchFolder(missing)).run(params());
    expect(outcome).toMatchObject({ ok: false, reason: "unavailable" });
    expect(existsSync(missing)).toBe(false);
  });

  it("OW-14 빈 폴더면 두 번 검색해도 경고가 없다", async () => {
    makeWorkDir();
    const logger = new InMemoryStructuredLogger();
    const backend = createClaudeNativeBackend(recordingSpawn().spawnFn as never, searchFolder(workDir));
    await backend.run(params({ logger }));
    await backend.run(params({ logger }));
    expect(logger.snapshot().filter((e) => e.event === EVENT)).toHaveLength(0);
  });

  it("OW-15 폴더에 무엇이 있으면 두 번 검색에 경고는 한 번 — path·entries 를 싣고 지우지 않는다", async () => {
    makeWorkDir();
    writeFileSync(join(workDir, "stray"), "x");
    const logger = new InMemoryStructuredLogger();
    const backend = createClaudeNativeBackend(recordingSpawn().spawnFn as never, searchFolder(workDir));
    await backend.run(params({ logger }));
    await backend.run(params({ logger }));
    const warns = logger.snapshot().filter((e) => e.event === EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ level: "warn", path: workDir, entries: 1 });
    expect(existsSync(join(workDir, "stray"))).toBe(true);
  });
});
