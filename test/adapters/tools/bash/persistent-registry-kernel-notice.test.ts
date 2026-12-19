/**
 * bash 레지스트리 — 실제 실행만 게이트에 커널 백엔드를 넘기고, 커널이 막았을 때 출력 끝에 안내 한 줄을 붙인다
 * (T-1109, 사용자 결정 6·7). run 20261108_t1109-bash-guess-advisory §5 G-R1~G-R4.
 *
 * 셸 매니저는 대역이다 — 출력·종료 코드를 케이스마다 정해 안내 줄의 조건만 본다. 게이트는 진짜다.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import type { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate, type BashGateInput } from "../../../../src/adapters/tools/bash/permission-gate.js";
import { PROBE_RESULT } from "../../../../src/adapters/tools/probe-result.js";
import { SandboxRefusedError } from "../../../../src/platform/sandbox/spawn-sandboxed.js";
import { APPROVAL_DENY_REASON } from "../../../../src/contracts/security/approval.js";
import type { KernelSandbox, SandboxBackend } from "../../../../src/contracts/security/sandbox.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

const signal = new AbortController().signal;
type Output = { stdout: string; stderr: string; exitCode: number };

describe("PersistentBashToolRegistry — 커널 거부 안내 (T-1109)", () => {
  let f: SharedZoneFixture;
  afterEach(() => f?.cleanup());

  function harness(backend: SandboxBackend, output: Output | Error) {
    f = makeSharedZoneFixture();
    mkdirSync(path.join(f.homeDir, ".ssh"), { recursive: true });
    writeFileSync(path.join(f.homeDir, ".ssh", "id"), "x\n");
    const boundary = f.boundary({ trust: "live-owner" });
    // The manager is a stand-in, so the Linux helper paths are never used.
    const kernel: KernelSandbox =
      backend === "linux-bwrap"
        ? { backend, tools: { bwrap: "/unused/bwrap", slirp4netns: "/unused/slirp4netns" }, spec: boundary.spec }
        : { backend, spec: boundary.spec };
    const shellRuns: string[] = [];
    const manager = {
      getOrCreate: () => ({
        cwd: f.projectDir,
        execute: async (command: string) => {
          shellRuns.push(command);
          if (output instanceof Error) throw output;
          return { ...output, cwd: f.projectDir };
        },
      }),
      consumeBoundaryRestart: () => false,
      runOnce: async () => ({ stdout: "", stderr: "", exitCode: 0, cwd: f.projectDir }),
    } as unknown as PersistentShellManager;
    const ctx: ChannelContext = {
      channelId: f.sessionKey,
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: true,
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
    };
    const realGate = new BashPermissionGate({ homeDir: f.homeDir });
    const gateInputs: BashGateInput[] = [];
    const registry = new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate: {
        checkTool: async (...args: Parameters<BashPermissionGate["checkTool"]>) => {
          gateInputs.push(args[1]);
          return realGate.checkTool(...args);
        },
      },
      workingDir: f.projectDir,
      sessionKey: f.sessionKey,
      getSessionKernel: () => kernel,
      getChannelContext: () => ctx,
    })]);
    const run = async (command: string) => String(await registry.executeTool("bash", { command }, signal));
    return { registry, run, gateInputs, shellRuns };
  }

  const sealedRead = () => `cat ${f.homeDir}/.ssh/id`;
  const refused = (stderr: string): Output => ({ stdout: "", stderr, exitCode: 1 });
  const notices = (text: string) => text.split(APPROVAL_DENY_REASON.hard).length - 1;

  it.each(["macos-seatbelt", "linux-bwrap"] as const)("G-R1 실제 실행만 게이트에 백엔드를 넘긴다 — %s", async (backend) => {
    const h = harness(backend, refused("x"));
    await h.registry.executeTool("bash", { command: sealedRead() }, signal);
    expect(await h.registry.executeProbe("bash", { command: sealedRead() }, signal)).toMatch(/^\[DENIED by permission mode:/);
    expect(h.gateInputs).toEqual([{ command: sealedRead(), leaveToKernel: backend }, { command: sealedRead() }]);
  });

  it("PM-06 G-R2a 맡긴 hit + 실패 + Operation not permitted → 출력 끝에 안내 한 줄", async () => {
    const h = harness("macos-seatbelt", refused("cat: x: Operation not permitted"));
    const out = await h.run(sealedRead());
    expect(h.shellRuns).toEqual([sealedRead()]);
    const lastLine = out.split("\n").at(-1)!;
    expect(lastLine).toContain(APPROVAL_DENY_REASON.hard);
    expect(lastLine).toContain(`${f.homeDir}/.ssh/id`);
    expect(notices(out)).toBe(1);
  });

  it("PM-06 G-R2b Read-only file system 도 커널 거부로 본다", async () => {
    const h = harness("linux-bwrap", refused("sh: x: Read-only file system"));
    expect(notices(await h.run(sealedRead()))).toBe(1);
  });

  it("G-R2c 성공하면 안내가 없다", async () => {
    const h = harness("macos-seatbelt", { stdout: "Operation not permitted", stderr: "", exitCode: 0 });
    expect(notices(await h.run(sealedRead()))).toBe(0);
  });

  it("G-R2d 실패해도 커널 거부 문구가 없으면 안내가 없다", async () => {
    const h = harness("macos-seatbelt", refused("cat: x: No such file or directory"));
    expect(notices(await h.run(sealedRead()))).toBe(0);
  });

  it("G-R2e 맡긴 hit 가 없으면 커널 거부 문구가 있어도 안내가 없다", async () => {
    const h = harness("macos-seatbelt", refused("Operation not permitted"));
    expect(notices(await h.run(`ls ${f.projectDir}`))).toBe(0);
  });

  it("G-R2f 맡긴 hit 가 여럿이어도 같은 문구는 한 번이다", async () => {
    const h = harness("macos-seatbelt", refused("Operation not permitted"));
    const id = `${f.homeDir}/.ssh/id`;
    const out = await h.run(`cat ${id} ${id} && cat ${id}`);
    expect(notices(out)).toBe(1);
    expect(out.split(id).length - 1).toBe(1);
  });

  it("PM-06 T-1223 Linux 읽기 봉인: 파일은 No such file, 폴더는 Permission denied 여도 그 경로가 출력에 있으면 안내", async () => {
    const file = harness("linux-bwrap", refused(`cat: ${f.homeDir}/.ssh/id: No such file or directory`));
    expect(notices(await file.run(sealedRead()))).toBe(1);
    const dir = harness("linux-bwrap", refused(`ls: cannot open directory '${f.homeDir}/.ssh': Permission denied`));
    expect(notices(await dir.run(`ls ${f.homeDir}/.ssh`))).toBe(1);
  });

  it("T-1223 Linux 에서 봉인 경로와 무관한 No such file 에는 안내가 없다", async () => {
    const h = harness("linux-bwrap", refused("cat: /nonexistent/zzz: No such file or directory"));
    expect(notices(await h.run(sealedRead()))).toBe(0);
  });

  it("T-1223 macOS 에서는 읽기 봉인 경로가 있어도 No such file 에 안내가 없다", async () => {
    const h = harness("macos-seatbelt", refused(`cat: ${f.homeDir}/.ssh/id: No such file or directory`));
    expect(notices(await h.run(sealedRead()))).toBe(0);
  });

  it("G-R3 모델 입력에 섞은 leaveToKernel 은 게이트에 닿지 않는다", async () => {
    const h = harness("linux-bwrap", refused("x"));
    await h.registry.executeTool("bash", { command: "ls", leaveToKernel: "macos-seatbelt" }, signal);
    await h.registry.executeProbe("bash", { command: "ls", leaveToKernel: "macos-seatbelt" }, signal);
    expect(h.gateInputs).toEqual([{ command: "ls", leaveToKernel: "linux-bwrap" }, { command: "ls" }]);
  });

  it("G-R4 커널을 못 쓰면 지금처럼 아무것도 돌지 않고 이유를 낸다", async () => {
    const h = harness("linux-bwrap", new SandboxRefusedError({ reason: "bypass" }));
    const out = await h.run(sealedRead());
    expect(out).toMatch(/^\[DENIED by the shell sandbox: bypass is on/);
  });

  it("G-R1b 점검은 셸 없이 끝난다 — 허용되는 명령은 점검 표식", async () => {
    const h = harness("macos-seatbelt", refused("x"));
    expect(await h.registry.executeProbe("bash", { command: `ls ${f.projectDir}` }, signal)).toBe(PROBE_RESULT);
    expect(h.shellRuns).toEqual([]);
  });
});
