/**
 * T-1639 B1·B2 — bash 의 두 경로가 가진 AwakeTimer 를 샌드박스 시작에도 넘긴다
 * (journal 20261127_t1639-awake-sandbox-chrome, design §5). 시작 제한 자체는 `spawn-sandboxed-awake.test.ts`.
 *
 * one-shot 은 `spawnSandboxed` 를 직접 import 하므로 모듈을 모킹해 옵션을 기록한다 — 그래서 이 파일에 따로 둔다.
 */
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";
import type { SpawnSandboxedOptions } from "../../../../src/platform/sandbox/spawn-sandboxed.js";
import { fakeKernel, passThroughSpawner } from "../../../helpers/fake-kernel.js";

const recorded: SpawnSandboxedOptions[] = [];
vi.mock("../../../../src/platform/sandbox/spawn-sandboxed.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../src/platform/sandbox/spawn-sandboxed.js")>();
  return {
    ...actual,
    spawnSandboxed: (_kernel: unknown, _argv: unknown, options: SpawnSandboxedOptions) => {
      recorded.push(options);
      return { ok: false, error: new actual.SandboxStartError("start", "recorded only") };
    },
  };
});

const { runOneShot } = await import("../../../../src/adapters/tools/bash/one-shot.js");
const { PersistentShellManager } = await import("../../../../src/adapters/tools/bash/persistent-shell-manager.js");

const timer: AwakeTimer = { awakeTimeout: () => () => undefined };
const never = new AbortController().signal;

afterEach(() => {
  recorded.length = 0;
});

describe("T-1639 bash 가 샌드박스 시작에 AwakeTimer 를 넘긴다", () => {
  it("T-1639 B1 one-shot — 받은 awakeTimer 가 spawnSandboxed 의 timer 로 간다", async () => {
    await expect(
      runOneShot(fakeKernel(), "true", { cwd: tmpdir(), timeoutMs: 1_000, signal: never, awakeTimer: timer }),
    ).rejects.toThrow("recorded only");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.timer).toBe(timer);
  });

  it("T-1639 B2 상시 셸 — 매니저가 받은 awakeTimer 가 셸 시작 spawner 의 timer 로 간다", async () => {
    const pass = passThroughSpawner();
    const seen: Array<AwakeTimer | undefined> = [];
    const mgr = new PersistentShellManager({
      workingDir: tmpdir(),
      awakeTimer: timer,
      spawnSandboxed: (kernel, argv, options) => {
        seen.push(options.timer);
        return pass(kernel, argv, options);
      },
    });
    try {
      const shell = mgr.getOrCreate("s1", { kernel: fakeKernel() });
      void shell;
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(timer);
    } finally {
      await mgr.disposeAll();
    }
  });
});
