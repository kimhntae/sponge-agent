/**
 * T-2355 — 파일 한도에 걸려 파이프 없이 온 macOS 이어지는 셸 (journal 20261226_pipeless-child-mac, design §5 S1~S7).
 *
 * 제품의 `spawnSandboxed`(Seatbelt 갈래)에 가짜 자식만 넣는다. 셸은 제품처럼 `await` 뒤에 만든다.
 */
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { PersistentShell, type SandboxSpawner } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { spawnSandboxed } from "../../../../src/platform/sandbox/spawn-sandboxed.js";
import { allowAllGate } from "../../../helpers/allow-all-gate.js";
import { fakeKernel, passThroughSpawner } from "../../../helpers/fake-kernel.js";
import { makeLogger } from "../../../helpers/logger.js";
import { PipelessChild, rejectionOf, withoutUncaught } from "../../../helpers/pipeless-child.js";

const never = new AbortController().signal;

describe("T-2355 파이프 없이 온 이어지는 셸", () => {
  let root: string;
  let children: PipelessChild[];
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-pipeless-")));
    vi.stubEnv("TMPDIR", root);
    children = [];
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const spawner: SandboxSpawner = (kernel, argv, options) =>
    spawnSandboxed(kernel, argv, {
      ...options,
      spawnFn: ((command: string) => {
        const child = new PipelessChild(command);
        children.push(child);
        return child;
      }) as unknown as typeof spawn,
    });
  const shellDirs = (): string[] => readdirSync(root).filter((name) => name.startsWith("sponge-shell-"));
  const newShell = async (logger = makeLogger()): Promise<PersistentShell> => {
    await Promise.resolve();
    return new PersistentShell({ kernel: fakeKernel(), spawnSandboxed: spawner, workingDir: root, logger });
  };
  const expectReason = (error: Error & { code?: string }): void => {
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error.code).toBe("EMFILE");
    expect(error.message).toContain("EMFILE");
    expect(error.message).toContain(root);
  };

  it("S1 명령은 바로 EMFILE 과 작업 폴더로 거부된다", async () => {
    await withoutUncaught(async () => {
      const shell = await newShell();
      expectReason(await rejectionOf(shell.execute("echo hi", 30_000, never)));
      await shell.dispose();
    });
  });

  it("S2 동시에 부른 명령도 모두 같은 이유로 거부된다", async () => {
    await withoutUncaught(async () => {
      const shell = await newShell();
      const errors = await Promise.all([
        rejectionOf(shell.execute("echo a", 30_000, never)),
        rejectionOf(shell.execute("echo b", 30_000, never)),
      ]);
      errors.forEach(expectReason);
      await shell.dispose();
    });
  });

  it("S3 나중에 부른 명령도 같은 이유로 거부되고 다시 띄우지 않는다", async () => {
    await withoutUncaught(async () => {
      const shell = await newShell();
      await rejectionOf(shell.execute("echo a", 30_000, never));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expectReason(await rejectionOf(shell.execute("echo b", 30_000, never)));
      expect(children).toHaveLength(1);
      await shell.dispose();
    });
  });

  it("S4 콜백에서 바로 부른 bash 도구도 이유를 답하고 예외를 흘리지 않는다", async () => {
    const manager = new PersistentShellManager({ spawnSandboxed: spawner, workingDir: root });
    const tools = new CompositeToolRegistry([
      createBashTool({ manager, workingDir: root, permissionGate: allowAllGate(), getSessionKernel: () => fakeKernel() }),
    ]);
    const answer = await withoutUncaught(
      () =>
        new Promise<string>((resolve) => {
          setImmediate(() => {
            tools.executeTool("bash", { command: "echo hi" }, never).then(String, String).then(resolve, resolve);
          });
        }),
    );
    expect(answer).toContain("EMFILE");
    expect(answer).not.toContain("TypeError");
    expect(answer).not.toContain("Cannot read");
    expect(children).toHaveLength(1);
    await manager.disposeAll();
  });

  it("S5 만들자마자 닫아도 이행되고 아무것도 남기지 않는다", async () => {
    await withoutUncaught(async () => {
      const shell = await newShell();
      const started = Date.now();
      await shell.dispose();
      expect(Date.now() - started).toBeLessThan(1_000);
    });
    expect(shellDirs()).toEqual([]);
    expect(children.map((c) => c.kills)).toEqual([0]);
  });

  it("S6 매니저는 그 셸을 다시 쓰지 않고 다음 명령에 새 셸을 띄운다", async () => {
    const working = passThroughSpawner();
    const manager = new PersistentShellManager({
      spawnSandboxed: (...args) => (children.length === 0 ? spawner(...args) : working(...args)),
      workingDir: root,
    });
    try {
      await withoutUncaught(async () => {
        await Promise.resolve();
        const first = manager.getOrCreate("s", { kernel: fakeKernel() });
        expectReason(await rejectionOf(first.execute("echo hi", 30_000, never)));
        expect(first.alive).toBe(false);
        const second = manager.getOrCreate("s", { kernel: fakeKernel() });
        expect((await second.execute("echo hi", 10_000, never)).stdout.trim()).toBe("hi");
      });
      expect(children).toHaveLength(1);
      expect(working.calls).toHaveLength(1);
    } finally {
      await manager.disposeAll();
    }
  });

  it("S7 닫으면 임시 폴더를 지우고, 남은 것이 있다는 경고가 없다", async () => {
    const logger = makeLogger();
    const shell = await newShell(logger);
    expect(shellDirs()).toHaveLength(1);
    await rejectionOf(shell.execute("echo hi", 30_000, never));
    await shell.dispose();
    await shell.dispose();
    expect(shellDirs()).toEqual([]);
    expect(logger.warn.mock.calls.filter((c) => c[0] === "bash.shell.left_running")).toEqual([]);
  });
});
