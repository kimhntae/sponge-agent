/** T-2355 — 파일 한도에 걸려 파이프 없이 온 로컬 `!명령` (journal 20261226_pipeless-child-mac, design §5 L1~L3). */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PipelessChild, withoutUncaught } from "../../helpers/pipeless-child.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

import { spawn } from "node:child_process";
import { runLocalShell } from "../../../src/platform/process/local-shell.js";

describe("T-2355 파이프 없이 온 로컬 셸", () => {
  let tmpRoot: string;
  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(tmpdir(), "local-shell-pipeless-"));
    vi.mocked(spawn).mockReset();
    vi.mocked(spawn).mockImplementation(((command: string) => new PipelessChild(command)) as never);
  });
  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("L1 failed 결과에 이유가 실린다", async () => {
    const result = await withoutUncaught(() => runLocalShell("echo hi", { cwd: tmpRoot, platform: "darwin", tmpRoot }));
    expect(result).toEqual({ kind: "failed", message: expect.stringContaining("EMFILE") as unknown });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("L2 시작 직후 멈춰도 이행되고 어디에도 신호를 보내지 않는다", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      const stop = new AbortController();
      await withoutUncaught(async () => {
        const running = runLocalShell("echo hi", { cwd: tmpRoot, platform: "darwin", tmpRoot, signal: stop.signal });
        stop.abort();
        await running;
      });
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  it.skipIf(process.platform !== "linux")("L3 리눅스의 실제 파이프도 닫고 폴더를 남기지 않는다", async () => {
    const result = await withoutUncaught(() => runLocalShell("echo hi", { cwd: tmpRoot, platform: "linux", tmpRoot }));
    expect(result).toEqual({ kind: "failed", message: expect.stringContaining("EMFILE") as unknown });
    expect(readdirSync(tmpRoot)).toEqual([]);
  });
});
