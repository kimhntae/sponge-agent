/**
 * `SandboxedProcess.endAll` — 명령이 띄운 것까지 끝낸다, 실커널 (T-2052, 합격선 E1~E5·B2·L1·L2).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spawnSandboxed, type SandboxedProcess } from "../../../src/platform/sandbox/spawn-sandboxed.js";
import { describeKernel, machineKernel } from "../../helpers/kernel-backend.js";
import { isAlive, isGone, pgidOf, readPid, reap } from "../../helpers/process-liveness.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

let dir: string;
const started: number[] = [];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-end-all-")));
});
afterEach(() => {
  reap(started.splice(0));
  rmSync(dir, { recursive: true, force: true });
});

async function start(command: string, ownProcessGroup?: boolean): Promise<{ proc: SandboxedProcess; pid: number; exited: Promise<void> }> {
  const spawned = spawnSandboxed(machineKernel(makeSandboxSpec({ writePaths: [dir] })), ["/bin/bash", "-c", command], {
    cwd: dir,
    env: process.env,
    stdin: "ignore",
    ...(ownProcessGroup === undefined ? {} : { ownProcessGroup }),
  });
  if (!spawned.ok) throw spawned.error;
  const result = await spawned.process.started;
  if (!result.ok) throw result.error;
  const { child } = result;
  child.stdout?.resume();
  child.stderr?.resume();
  started.push(child.pid!);
  return { proc: spawned.process, pid: child.pid!, exited: new Promise((resolve) => child.once("exit", () => resolve())) };
}

async function childPid(name = "pid"): Promise<number> {
  const pid = await readPid(path.join(dir, name));
  started.push(pid);
  return pid;
}

describeKernel(
  "endAll — Seatbelt",
  () => {
    it("E1 ownProcessGroup 이면 명령이 자기 그룹의 우두머리다", async () => {
      const { proc, pid } = await start("exec sleep 30", true);
      expect(pgidOf(pid)).toBe(pid);
      expect(pgidOf(pid)).not.toBe(pgidOf(process.pid));
      await proc.endAll();
    }, 30_000);

    it("B2 옵션이 없으면 지금처럼 부른 쪽의 그룹이다", async () => {
      const { proc, pid } = await start("exec sleep 30");
      expect(pgidOf(pid)).toBe(pgidOf(process.pid));
      await proc.endAll();
      expect(await isGone(pid)).toBe(true);
    }, 30_000);

    it("E2 E5 본체와 자식이 사라지고, 따로 띄운 프로세스와 부른 쪽은 산다", async () => {
      const bystander = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
      started.push(bystander.pid!);
      const { proc, pid } = await start("sleep 30 & echo $! > pid; sleep 30; :", true);
      const child = await childPid();
      await proc.endAll();
      expect(await isGone(pid)).toBe(true);
      expect(await isGone(child)).toBe(true);
      expect(isAlive(bystander.pid!)).toBe(true);
    }, 30_000);

    it("E3 setsid 로 그룹을 떠난 자식도 사라진다", async () => {
      const { proc } = await start(`perl -MPOSIX -e 'setsid; open F, ">pid"; print F "$$\\n"; close F; exec "sleep", "30"' & sleep 30; :`, true);
      const child = await childPid();
      expect(pgidOf(child)).toBe(child);
      await proc.endAll();
      expect(await isGone(child)).toBe(true);
    }, 30_000);
  },
  { only: "macos-seatbelt" },
);

describeKernel("endAll — 두 백엔드 공통", () => {
  it("E4 이미 끝난 명령에 불러도, 두 번 불러도 던지지 않는다", async () => {
    const { proc, exited } = await start("exit 0", true);
    await exited;
    await proc.endAll();
    await proc.endAll();
  }, 30_000);
});

describeKernel(
  "endAll — bubblewrap",
  () => {
    it("L1 안쪽 배경 프로세스와 도우미가 함께 끝난다", async () => {
      const { proc } = await start("(sleep 3; touch mark) & echo $! > pid; sleep 30; :", true);
      await readPid(path.join(dir, "pid"));
      const helpers = proc.helperPids();
      await proc.endAll();
      for (const helper of helpers) expect(await isGone(helper)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      expect(existsSync(path.join(dir, "mark"))).toBe(false);
    }, 30_000);

    it("L2 ownProcessGroup 은 bwrap 의 그룹을 바꾸지 않는다", async () => {
      for (const own of [true, undefined]) {
        const { proc, pid } = await start("exec sleep 30", own);
        expect(pgidOf(pid)).toBe(pgidOf(process.pid));
        await proc.endAll();
      }
    }, 30_000);
  },
  { only: "linux-bwrap" },
);

describeKernel(
  "endAllAndConfirm — Seatbelt (PM-34)",
  () => {
    const LEAVER = `perl -MPOSIX -e 'setsid; open F, ">left"; print F "$$\\n"; close F; exec "sleep", "30"' &`;

    it("PM-34 C1 참이 돌아온 순간 본체·배경·그룹을 떠난 자식이 모두 사라져 있다", async () => {
      const bystander = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
      started.push(bystander.pid!);
      const { proc, pid } = await start(`sleep 30 & echo $! > pid; ${LEAVER} sleep 30; :`, true);
      const pids = [pid, await childPid(), await childPid("left")];
      expect(await proc.endAllAndConfirm(1_000)).toBe(true);
      expect(pids.map(isAlive)).toEqual([false, false, false]);
      expect(isAlive(bystander.pid!)).toBe(true);
    }, 30_000);

    it("PM-34 C5 신호가 닿지 않은 것이 그룹에 남으면 거짓이다", async () => {
      const { proc } = await start("sleep 30 & echo $! > pid; sleep 30; :", true);
      const child = await childPid();
      const real = process.kill.bind(process);
      const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => (signal === 0 ? real(pid, 0) : true));
      try {
        expect(await proc.endAllAndConfirm(300)).toBe(false);
      } finally {
        kill.mockRestore();
      }
      expect(isAlive(child)).toBe(true);
      await proc.endAll();
      expect(await isGone(child)).toBe(true);
    }, 30_000);

    it("C6 자기 그룹이 아니어도 자식까지 끝내고, 부른 쪽의 그룹은 산다", async () => {
      const bystander = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
      started.push(bystander.pid!);
      const { proc, pid } = await start("sleep 30 & echo $! > pid; sleep 30; :");
      const child = await childPid();
      expect(await proc.endAllAndConfirm(1_000)).toBe(true);
      expect([isAlive(pid), isAlive(child)]).toEqual([false, false]);
      expect(pgidOf(bystander.pid!)).toBe(pgidOf(process.pid));
    }, 30_000);
  },
  { only: "macos-seatbelt" },
);

describeKernel(
  "endAllAndConfirm — bubblewrap (PM-34)",
  () => {
    it("PM-34 C2 안쪽 배경까지 끝난 것을 한도 안에서 본다", async () => {
      const { proc } = await start("(sleep 3; touch mark) & echo $! > pid; sleep 30; :", true);
      await readPid(path.join(dir, "pid"));
      expect(await proc.endAllAndConfirm(1_000)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      expect(existsSync(path.join(dir, "mark"))).toBe(false);
    }, 30_000);
  },
  { only: "linux-bwrap" },
);

describeKernel("endAllAndConfirm — 두 백엔드 공통", () => {
  it("C3 이미 끝난 명령에 불러도, 두 번 불러도 참이다", async () => {
    const { proc, exited } = await start("exit 0", true);
    await exited;
    expect(await proc.endAllAndConfirm(1_000)).toBe(true);
    expect(await proc.endAllAndConfirm(1_000)).toBe(true);
  }, 30_000);

  it("C4 시작하지 못했으면 바로 참이다", async () => {
    const missing = path.join(dir, "missing");
    const spawned = spawnSandboxed(machineKernel(makeSandboxSpec({ writePaths: [dir] })), ["/bin/bash", "-c", "true"], {
      cwd: missing,
      env: process.env,
      stdin: "ignore",
      ownProcessGroup: true,
    });
    if (!spawned.ok) throw spawned.error;
    void spawned.process.started.then((result) => {
      if (result.ok) result.child.on("error", () => undefined);
    });
    const from = performance.now();
    expect(await spawned.process.endAllAndConfirm(1_000)).toBe(true);
    expect(performance.now() - from).toBeLessThan(1_000);
  }, 30_000);
});
