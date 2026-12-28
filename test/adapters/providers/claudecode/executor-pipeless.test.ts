/** T-2355 — 파일 한도에 걸려 파이프 없이 온 `claude` 로 도는 run (journal 20261226_pipeless-child-mac, design §5 E1~E4). */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { PipelessChild, rejectionOf, withoutUncaught } from "../../../helpers/pipeless-child.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";

/** 표준 입력에 쓰일 때마다 성공한 한 턴을 내는 CLI. */
function workingChild() {
  const child = Object.assign(new EventEmitter(), {
    stdio: [],
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    pid: 7,
    stdin: Object.assign(new EventEmitter(), {
      write: () => {
        const result = JSON.stringify({ type: "result", subtype: "success", result: "답", is_error: false, usage: {} });
        setImmediate(() => child.stdout.emit("data", Buffer.from(`${claudeInitLine()}\n${result}\n`)));
        return true;
      },
      end: () => undefined,
    }),
    kill: () => {
      setImmediate(() => child.emit("close", null));
      return true;
    },
  });
  return child;
}

describe("T-2355 파이프 없이 온 claude 의 run", () => {
  let root: string;
  let children: PipelessChild[];
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sponge-cli-pipeless-")));
    vi.stubEnv("TMPDIR", root);
    children = [];
    vi.mocked(spawn).mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const promptFiles = (): string[] => fs.readdirSync(root).filter((name) => name.startsWith("sponge-sp-"));
  /** 다음 스폰 하나만 파이프 없이 온다. 그때 시스템 프롬프트 파일이 있어야 지워졌다는 확인이 뜻을 갖는다. */
  const nextSpawnPipeless = (atSpawn: (child: PipelessChild) => void = () => undefined): void => {
    vi.mocked(spawn).mockImplementationOnce(((command: string) => {
      expect(promptFiles()).toHaveLength(1);
      const child = new PipelessChild(command);
      children.push(child);
      atSpawn(child);
      return child;
    }) as never);
  };
  const setUp = (warmIdleMs?: number) => {
    const mcp = stubMcp();
    const logger = new InMemoryStructuredLogger();
    const executor = new ClaudeCodeAttemptExecutor({
      childFilesDir: root,
      mcp, locale: "ko", logger, cliProjectsDir: root, ...(warmIdleMs === undefined ? {} : { warmIdleMs }),
    });
    return { mcp, logger, executor };
  };
  const input = (): AttemptInput => ({
    runId: "run-1", sessionId: "sess-1", attempt: 1, provider: "claudecode", model: "cc-sonnet",
    history: [], turn: "hello", sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal, workingDir: "/tmp",
    systemContext: { stable: "가".repeat(5_000), variable: "" },
  });
  const count = (logger: InMemoryStructuredLogger, event: string): number =>
    logger.snapshot().filter((e) => e.event === event).length;

  const failedRun = async ({ executor, mcp }: ReturnType<typeof setUp>): Promise<void> => {
    nextSpawnPipeless();
    const error = await withoutUncaught(() => rejectionOf(Promise.resolve(executor.execute(input()))));
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error.message).toContain("EMFILE");
    expect(mcp.revoked).toEqual(["tok-1"]);
    expect(promptFiles()).toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(1);
  };

  it("E1 한 번 쓰는 프로세스: 이유로 거부하고 토큰과 임시 파일을 거둔다", async () => {
    await failedRun(setUp());
  });

  it("E2 유지하는 프로세스: 같은 뒤처리, 다음 run 은 새 프로세스로 성공한다", async () => {
    const run = setUp(60_000);
    await failedRun(run);
    vi.mocked(spawn).mockImplementationOnce((() => workingChild()) as never);
    expect((await run.executor.execute(input())).assistantText).toBe("답");
    expect(spawn).toHaveBeenCalledTimes(2);
    await run.executor.endAll();
  });

  it.each(["endAll", "endAllNow"] as const)("E3 실패한 run 뒤의 %s 는 남은 것도 끝낸 것도 없다", async (end) => {
    const run = setUp(60_000);
    await failedRun(run);
    await run.executor[end]();
    expect(count(run.logger, "claudecode.session.shutdown_left")).toBe(0);
    expect(count(run.logger, "claudecode.session.shutdown_killed")).toBe(0);
    expect(children.map((c) => c.kills)).toEqual([0]);
  });

  it("E4 이유가 오기 전에 멈춰도 끝내지 못한 것으로 세지 않는다", async () => {
    const run = setUp(60_000);
    let failedBeforeStop: boolean | undefined;
    nextSpawnPipeless((child) => {
      let failed = false;
      child.once("error", () => {
        failed = true;
      });
      queueMicrotask(() => {
        failedBeforeStop = failed;
        run.executor.endAllNow();
      });
    });
    await withoutUncaught(() => rejectionOf(Promise.resolve(run.executor.execute(input()))));
    expect(failedBeforeStop).toBe(false);
    expect(count(run.logger, "claudecode.session.shutdown_left")).toBe(0);
    expect(run.mcp.revoked).toEqual(["tok-1"]);
  });
});
