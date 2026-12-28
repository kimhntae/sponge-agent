import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";

// T-176 F-2 — socat 이 없는 Linux 커널이면 Claude Code 에 샌드박스 설정을 싣지 않고(기동 거부를 피한다) 실행기 인스턴스당 한 번
// `claudecode.sandbox.skipped` 를 warn 으로 남긴다. 둘째 방어선이 빠진 것이 로그로 보여야 한다.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));

import { spawn } from "node:child_process";
import { CHILD_FILES_DIR, stubMcp } from "../../../helpers/claudecode-mcp.js";

function makeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
    pid: number;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.pid = 1;
  child.kill = vi.fn();
  setImmediate(() => {
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [] }),
      JSON.stringify({ type: "result", subtype: "success", result: "ok", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }),
    ];
    for (const line of lines) child.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
    child.emit("close", 0);
  });
  return child;
}

const spec = makeSandboxSpec({ writePaths: ["/tmp"] });
const linuxNoSocat: KernelSandbox = { backend: "linux-bwrap", tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns" }, launchFilesDir: "/unused", spec };
const linuxSocat: KernelSandbox = { backend: "linux-bwrap", tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns", socat: "/usr/bin/socat" }, launchFilesDir: "/unused", spec };
const mac: KernelSandbox = { backend: "macos-seatbelt", spec };

function input(kernel: KernelSandbox | undefined): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-claude-sonnet-4-5",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    toolsDisabled: true,
    workingDir: "/tmp",
    ...(kernel ? { kernel } : {}),
  };
}

function skipped(logger: InMemoryStructuredLogger) {
  return logger.snapshot().filter((e) => e.event === "claudecode.sandbox.skipped");
}

describe("ClaudeCodeAttemptExecutor — claudecode.sandbox.skipped (T-176 F-2)", () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    vi.mocked(spawn).mockImplementation((() => makeChild()) as never);
  });

  it("W-1·W-4 한 인스턴스로 socat 없는 Linux run 2회 → warn 정확히 1건, 사유에 socat, run 은 끝까지 간다", async () => {
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger });
    await expect(executor.execute(input(linuxNoSocat))).resolves.toBeDefined();
    await expect(executor.execute(input(linuxNoSocat))).resolves.toBeDefined();
    const entries = skipped(logger);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.level).toBe("warn");
    expect(String(entries[0]!["reason"])).toContain("socat");
    // Settings carry no sandbox block: the CLI must not refuse to start.
    for (const call of vi.mocked(spawn).mock.calls) {
      const args = call[1] as string[];
      expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual({ language: "", permissions: { deny: ["Read(//**)"] } });
    }
  });

  it("W-2 새 인스턴스는 다시 1건을 남긴다 — 상태가 모듈 전역이 아니다", async () => {
    const first = new InMemoryStructuredLogger();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger: first }).execute(input(linuxNoSocat));
    const second = new InMemoryStructuredLogger();
    await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger: second }).execute(input(linuxNoSocat));
    expect(skipped(first)).toHaveLength(1);
    expect(skipped(second)).toHaveLength(1);
  });

  it("W-3 macOS · socat 있는 Linux · 커널 없음은 0건", async () => {
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger });
    for (const kernel of [mac, linuxSocat, undefined]) await executor.execute(input(kernel));
    expect(skipped(logger)).toHaveLength(0);
  });
});
