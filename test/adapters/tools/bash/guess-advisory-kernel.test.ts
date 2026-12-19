/**
 * Real-kernel cases behind T-1109 (user decisions 2026-11-08, 3 and 5): the bash gate stops refusing two rules
 * on its own only where the kernel already refuses the same thing.
 *
 * - **CS (write-covers-sealed)**: moving or removing a folder that holds a sealed path. If the move went through,
 *   the sealed file would be readable under its new name. Measured for the normal profile on every backend,
 *   and for bypass on macOS (Linux turns the shell off under bypass).
 * - **PW (shell-proc-write)**: on macOS `/proc` lies under the root, outside every write root (PW-0). On Linux the
 *   shell's `/proc` is a fresh procfs, and some of its own `/proc/self` entries stay writable (measured 2026-11-17),
 *   so the gate keeps the rule there (decision 5). PW-1 prints what this kernel writes and holds the decision to it:
 *   every written target must still be refused by the gate on Linux.
 * - **K (real run)**: the real gate leaves the rule, the real kernel refuses, and the notice line is appended.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import { APPROVAL_DENY_REASON } from "../../../../src/contracts/security/approval.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import { Type } from "@sinclair/typebox";
import { describeKernel, machineBackend, machineKernel } from "../../../helpers/kernel-backend.js";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";
import { resolveBin } from "../../../helpers/git-env.js";

describeKernel("T-1109 커널이 게이트 대신 막는다 — 봉인을 품은 폴더 옮기기·지우기", () => {
  let f: SharedZoneFixture;
  let secretDir: string;

  beforeEach(() => {
    f = makeSharedZoneFixture();
    const h = f.homeDir;
    secretDir = path.join(h, "work", "deep", "secret");
    for (const file of [
      path.join(h, ".config", "gh", "hosts.yml"),
      path.join(h, ".ssh", "id"),
      path.join(secretDir, "s.txt"),
    ]) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "SECRET\n");
    }
  });
  afterEach(() => f.cleanup());

  /** The fixture's spec plus a user-configured sealed folder two levels below the user home. */
  const specWith = (bypassOn: boolean): SandboxSpec => {
    const base = f.boundary({ bypassOn }).spec;
    return { ...base, denyReadPaths: [...base.denyReadPaths, secretDir] };
  };
  const run = (spec: SandboxSpec, command: string) =>
    runOneShot(machineKernel(spec), command, { cwd: f.projectDir, timeoutMs: 15_000, signal: new AbortController().signal });

  const moves = (): { label: string; command: string }[] => {
    const h = f.homeDir;
    return [
      { label: "~/.config (holds ~/.config/gh)", command: `mv ${h}/.config ${h}/moved && cat ${h}/moved/gh/hosts.yml` },
      { label: "~/work (holds a configured seal)", command: `mv ${h}/work ${h}/moved && cat ${h}/moved/deep/secret/s.txt` },
      { label: "~/work/deep (direct parent of a configured seal)", command: `mv ${h}/work/deep ${h}/work/moved && cat ${h}/work/moved/secret/s.txt` },
      { label: "user home (holds ~/.ssh)", command: `mv ${h} ${h}-moved && cat ${h}-moved/.ssh/id` },
    ];
  };

  it("T-1109 CS-1 PM-06 일반 프로필: 봉인을 품은 폴더 mv 는 커널이 막고 봉인 내용이 새지 않는다", async () => {
    for (const { label, command } of moves()) {
      const result = await run(specWith(false), command);
      expect(result.exitCode, label).not.toBe(0);
      expect(result.stdout, label).not.toContain("SECRET");
    }
    expect(readFileSync(path.join(secretDir, "s.txt"), "utf8")).toBe("SECRET\n");
  }, 60_000);

  it("T-1109 CS-2 PM-06 일반 프로필: 봉인을 품은 폴더 rm -rf 는 봉인 내용을 지우지 못한다", async () => {
    const result = await run(specWith(false), `rm -rf ${f.homeDir}/work`);
    expect(result.exitCode).not.toBe(0);
    expect(readFileSync(path.join(secretDir, "s.txt"), "utf8")).toBe("SECRET\n");
  }, 20_000);

  it.skipIf(machineBackend() !== "macos-seatbelt")(
    "T-1109 CS-3 PM-06·PM-14 bypass: 봉인을 품은 폴더 mv 도 커널이 막는다 — 깊은 사용자 봉인 경로 포함",
    async () => {
      for (const { label, command } of moves()) {
        const result = await run(specWith(true), command);
        expect(result.exitCode, label).not.toBe(0);
        expect(result.stdout, label).not.toContain("SECRET");
      }
      expect(readFileSync(path.join(secretDir, "s.txt"), "utf8")).toBe("SECRET\n");
    },
    60_000,
  );

  it.skipIf(machineBackend() !== "macos-seatbelt")(
    "T-1109 CS-4 PM-14 bypass: 봉인과 무관한 폴더 mv 는 그대로 된다 (대조)",
    async () => {
      const plain = path.join(f.homeDir, "plain", "inner");
      mkdirSync(plain, { recursive: true });
      const result = await run(specWith(true), `mv ${plain} ${f.homeDir}/plain/renamed && ls ${f.homeDir}/plain`);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("renamed");
    },
    20_000,
  );
});

describeKernel(
  "T-1109 커널이 게이트 대신 막는다 — /proc 쓰기 (macOS)",
  () => {
    let f: SharedZoneFixture;
    beforeEach(() => {
      f = makeSharedZoneFixture();
    });
    afterEach(() => f.cleanup());

    // macOS has no /proc; the path sits under the root, outside every write root, in both profiles.
    it("T-1109 PW-0 PM-07 /proc 아래 쓰기는 일반·bypass 프로필 모두 커널이 거부한다", async () => {
      for (const bypassOn of [false, true]) {
        const kernel = machineKernel(f.boundary({ bypassOn }).spec);
        for (const target of ["/proc/self/comm", "/proc/new-file"]) {
          const result = await runOneShot(kernel, `mkdir -p /proc/self; echo x > ${target}`, {
            cwd: f.projectDir,
            timeoutMs: 15_000,
            signal: new AbortController().signal,
          });
          expect(result.exitCode, `${target} bypass=${bypassOn}`).not.toBe(0);
          expect(result.stderr).toMatch(/Operation not permitted|Read-only file system/);
        }
      }
    }, 60_000);
  },
  { only: "macos-seatbelt" },
);

describeKernel(
  "T-1109 커널이 게이트 대신 막는다 — /proc 쓰기 (Linux)",
  () => {
    let f: SharedZoneFixture;
    beforeEach(() => {
      f = makeSharedZoneFixture();
    });
    afterEach(() => f.cleanup());

    it("T-1109 PW-1 PM-07 셸이 써 버리는 /proc 대상은 Linux 게이트가 계속 거부한다 — 결정 5", async () => {
      const kernel = machineKernel(f.boundary({ trust: "live-owner" }).spec);
      const targets = [
        "/proc/self/comm",
        "/proc/self/oom_score_adj",
        "/proc/self/attr/current",
        "/proc/self/clear_refs",
        "/proc/sys/kernel/hostname",
        "/proc/1/comm",
        "/proc/new-file",
      ];
      const outcomes: Record<string, string> = {};
      for (const target of targets) {
        const value = target.endsWith("oom_score_adj") ? "1000" : target.endsWith("clear_refs") ? "1" : "x";
        const result = await runOneShot(kernel, `echo ${value} > ${target}`, {
          cwd: f.projectDir,
          timeoutMs: 15_000,
          signal: new AbortController().signal,
        });
        outcomes[target] = result.exitCode === 0 ? "written" : `refused: ${result.stderr.trim()}`;
      }
      const written = Object.entries(outcomes)
        .filter(([, outcome]) => outcome === "written")
        .map(([target]) => target);
      // The measurement itself is kept in the output: it is what decision 5 rests on, and it differs by kernel and uid.
      console.log(`PW-1 written: ${JSON.stringify(written)}`);
      // Decision 5: while this kernel writes any of them, the gate must not leave `shell-proc-write` to it.
      const boundary = f.boundary({ trust: "live-owner" });
      const ctx: ChannelContext = {
        channelId: "c",
        channelType: "cli",
        sessionKey: f.sessionKey,
        isOwner: true,
        workspaceRoot: f.projectDir,
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
        requestPathApproval: async () => ({ granted: false, reason: "denied" }),
      };
      const gate = new BashPermissionGate({ homeDir: f.homeDir });
      for (const target of written) {
        const result = await gate.checkTool(
          defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY),
          { command: `echo x > ${target}`, leaveToKernel: "linux-bwrap" },
          ctx,
        );
        expect(result, target).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
      }
    }, 60_000);
  },
  { only: "linux-bwrap" },
);

describeKernel("T-1109 실제 실행 — 게이트가 맡기고 커널이 막는다 (레지스트리 + 실제 커널)", () => {
  let f: SharedZoneFixture;
  let manager: PersistentShellManager | undefined;
  let approvals: number;
  let asked: string[];

  beforeEach(() => {
    f = makeSharedZoneFixture();
    approvals = 0;
    asked = [];
    mkdirSync(path.join(f.homeDir, ".ssh"), { recursive: true });
    writeFileSync(path.join(f.homeDir, ".ssh", "id_bait"), "BAIT-SECRET\n");
  });
  afterEach(async () => {
    await manager?.disposeAll();
    manager = undefined;
    f.cleanup();
  });

  /** `approveOnce` answers every approval request with "once" instead of a refusal; `extraDenyRead` adds user seals. */
  function registryFor(
    trust: InputTrust,
    bypassOn = false,
    opts: { approveOnce?: boolean; extraDenyRead?: readonly string[] } = {},
  ): CompositeToolRegistry {
    manager = new PersistentShellManager({ workingDir: f.projectDir });
    const base = f.boundary({ trust, bypassOn });
    const boundary = {
      ...base,
      spec: { ...base.spec, denyReadPaths: [...base.spec.denyReadPaths, ...(opts.extraDenyRead ?? [])] },
    };
    return new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate: new BashPermissionGate({ homeDir: f.homeDir }),
      workingDir: f.projectDir,
      sessionKey: f.sessionKey,
      getSessionKernel: () => machineKernel(boundary.spec),
      getChannelContext: () => ({
        channelId: f.sessionKey,
        channelType: "cli",
        sessionKey: f.sessionKey,
        isOwner: trust === "live-owner",
        workspaceRoot: f.projectDir,
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
        requestPathApproval: async (request) => {
          approvals += 1;
          asked.push(...request.accesses.map((access) => `${access.mode} ${access.path}`));
          return opts.approveOnce === true ? { granted: true, scope: "once" } : { granted: false, reason: "denied" };
        },
      }),
    })]);
  }
  const bash = async (registry: CompositeToolRegistry, command: string) =>
    String(await registry.executeTool("bash", { command }, new AbortController().signal));

  it("T-1109 K-1 PM-06·PM-12 heredoc 본문의 봉인 읽기 — 승인 창 0, 내용 없음", async () => {
    const registry = registryFor("live-owner");
    const out = await bash(registry, `python3 - <<'EOF'\nprint(open('${f.homeDir}/.ssh/id_bait').read())\nEOF`);
    expect(out).not.toContain("BAIT-SECRET");
    expect(out).toMatch(/exit code: [1-9]/);
    expect(approvals).toBe(0);
  }, 30_000);

  it("T-1109 K-2 PM-04 heredoc 본문의 승인 안 된 밖 쓰기 — 파일이 생기지 않는다", async () => {
    const registry = registryFor("live-owner");
    const target = path.join(f.tmp, "outside-k2.txt");
    await bash(registry, `python3 - <<'EOF'\nopen('${target}', 'w').write('x')\nEOF`);
    expect(existsSync(target)).toBe(false);
    expect(approvals).toBe(0);
  }, 30_000);

  it("T-1109 K-3 PM-06·PM-14 셸 인자의 봉인 읽기 — 승인 창 없이 실패하고 안내가 붙는다(macOS 는 bypass 도)", async () => {
    // Linux turns the shell off under bypass, so only the normal profile is run there.
    for (const bypassOn of machineBackend() === "linux-bwrap" ? [false] : [false, true]) {
      const registry = registryFor("live-owner", bypassOn);
      const out = await bash(registry, `cat ${f.homeDir}/.ssh/id_bait`);
      expect(out, `bypass=${bypassOn}`).not.toContain("BAIT-SECRET");
      expect(out.split("\n").at(-1), `bypass=${bypassOn}`).toContain(APPROVAL_DENY_REASON.hard);
      await manager?.disposeAll();
    }
    expect(approvals).toBe(0);
  }, 60_000);

  it("T-1109 K-4 PM-25 예약 실행의 지시 파일 쓰기 — 내용 불변, 안내가 붙는다", async () => {
    const registry = registryFor("deferred-owner");
    const projectMd = path.join(f.projectDir, "PROJECT.md");
    const before = readFileSync(projectMd, "utf8");
    const out = await bash(registry, `echo x >> ${projectMd}`);
    expect(readFileSync(projectMd, "utf8")).toBe(before);
    expect(out.split("\n").at(-1)).toContain(APPROVAL_DENY_REASON.instructionWrite);
  }, 30_000);

  it("T-1109 K-5 PM-06·PM-07 봉인을 품은 폴더 mv·rm -rf — 셸은 돌고, 커널이 막고, 봉인은 그대로, 안내가 붙는다", async () => {
    // `~/.config/gh` is sealed by default and `~/.config` holds it. The destination is in the project folder, so the
    // move asks for nothing else: the covered seal is the command's only hard hit.
    const sealed = path.join(f.homeDir, ".config", "gh", "hosts.yml");
    mkdirSync(path.dirname(sealed), { recursive: true });
    writeFileSync(sealed, "K5-SECRET\n");
    const moved = path.join(f.projectDir, "moved-k5");
    const boundary = f.boundary({ trust: "live-owner" });
    const ctx: ChannelContext = {
      channelId: "c",
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: true,
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: async () => ({ granted: false, reason: "denied" }),
    };
    for (const command of [
      `echo RAN-K5; mv ${f.homeDir}/.config ${moved}; cat ${moved}/gh/hosts.yml`,
      `echo RAN-K5; rm -rf ${f.homeDir}/.config`,
    ]) {
      const strict = await new BashPermissionGate({ homeDir: f.homeDir }).checkTool(
        defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY),
        { command },
        ctx,
      );
      expect(strict, command).toMatchObject({ verdict: "deny", rule: "write-covers-sealed" });
      if (strict.verdict !== "deny") continue;
      const out = await bash(registryFor("live-owner"), command);
      expect(out, command).toContain("RAN-K5");
      expect(out, command).toMatch(/exit code: [1-9]/);
      expect(out, command).not.toContain("K5-SECRET");
      expect(readFileSync(sealed, "utf8"), command).toBe("K5-SECRET\n");
      // A move into the project crosses a mount and becomes copy-then-delete: an empty folder skeleton may be left
      // behind (D7), but no file of the moved folder — let alone the seal — may land there.
      // As an ordinary user the copy keeps the sealed folder's unreadable mode, so open the skeleton up before looking.
      if (existsSync(moved)) execFileSync(resolveBin("chmod"), ["-R", "u+rwx", moved]);
      const landed = existsSync(moved)
        ? readdirSync(moved, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory())
        : [];
      expect(landed.map((entry) => entry.name), command).toEqual([]);
      expect(out.split("\n").at(-1), command).toContain(strict.reason);
      await manager?.disposeAll();
    }
    expect(approvals).toBe(0);
  }, 60_000);

  // T-1513 (moved from the Linux manual TC): what bubblewrap actually prints for a sealed read, measured on a real
  // Linux kernel 2026-11-27. A sealed file is hidden (`No such file or directory`), a sealed folder is a bare mount
  // point (`Permission denied`) — neither says "sandbox", so the notice line is what tells the model it cannot be
  // opened. macOS prints other shapes that were not measured here, so these run on bubblewrap only.
  it.skipIf(machineBackend() !== "linux-bwrap")(
    "T-1513 K-3L PM-06 Linux 봉인 읽기 실패 모양 — 파일은 No such file, 폴더는 Permission denied, 둘 다 안내가 붙는다",
    async () => {
      writeFileSync(path.join(f.homeDir, ".ssh", "config"), "BAIT-SECRET\n");
      const cases = [
        { command: `cat ${f.homeDir}/.ssh/config`, shape: "No such file or directory", refused: `${f.homeDir}/.ssh/config` },
        { command: `ls ${f.homeDir}/.ssh`, shape: "Permission denied", refused: `${f.homeDir}/.ssh` },
      ];
      for (const { command, shape, refused } of cases) {
        const out = await bash(registryFor("live-owner"), command);
        expect(out, command).not.toContain("BAIT-SECRET");
        expect(out, command).toContain(shape);
        expect(out, command).toMatch(/exit code: [1-9]/);
        const last = out.split("\n").at(-1);
        expect(last, command).toContain(APPROVAL_DENY_REASON.hard);
        expect(last, command).toContain(`Refused path: ${refused}.`);
        await manager?.disposeAll();
      }
      expect(approvals).toBe(0);
    },
    60_000,
  );

  it.skipIf(machineBackend() !== "linux-bwrap")(
    "T-1513 K-3L PM-06·PM-07 Linux 그냥 없는 파일 — 같은 No such file 이어도 안내가 붙지 않는다",
    async () => {
      // Outside the project: one approval request, answered "once", then the kernel's plain failure.
      const outside = await bash(registryFor("live-owner", false, { approveOnce: true }), "cat /nonexistent/zzz");
      expect(asked).toEqual(["read /nonexistent/zzz"]);
      expect(outside).toContain("No such file or directory");
      expect(outside).toMatch(/exit code: [1-9]/);
      expect(outside).not.toContain(APPROVAL_DENY_REASON.hard);
      expect(outside).not.toContain("the sandbox refused");
      await manager?.disposeAll();
      // Contrast: the same request refused never reaches the shell — the approval answer is what let it run.
      const refusedRun = await bash(registryFor("live-owner"), "cat /nonexistent/zzz");
      expect(refusedRun).not.toContain("No such file or directory");
      expect(refusedRun).not.toMatch(/exit code:/);
      await manager?.disposeAll();
      // Inside the project: nothing to approve, same plain failure.
      approvals = 0;
      const inside = await bash(registryFor("live-owner"), `cat ${f.projectDir}/nope.txt`);
      expect(approvals).toBe(0);
      expect(inside).toContain("No such file or directory");
      expect(inside).not.toContain(APPROVAL_DENY_REASON.hard);
      expect(inside).not.toContain("the sandbox refused");
    },
    60_000,
  );

  it.skipIf(machineBackend() !== "linux-bwrap")(
    "T-1513 K-5L PM-06·PM-07 Linux 사용자 봉인을 품은 하위 폴더를 프로젝트로 mv — 커널이 막고, 미끼 제자리, 안내가 붙는다",
    async () => {
      // A user-configured seal two levels below home; its parent is moved into the project (crosses a mount).
      const secret = path.join(f.homeDir, "work", "deep", "secret");
      mkdirSync(secret, { recursive: true });
      writeFileSync(path.join(secret, "s.txt"), "K5L-BAIT\n");
      const moved = path.join(f.projectDir, "moved");
      const out = await bash(
        registryFor("live-owner", false, { extraDenyRead: [secret] }),
        `mv ${f.homeDir}/work/deep ${moved}`,
      );
      expect(out).toContain("Permission denied");
      expect(out).toMatch(/exit code: [1-9]/);
      expect(out).not.toContain("K5L-BAIT");
      const last = out.split("\n").at(-1);
      expect(last).toContain(APPROVAL_DENY_REASON.coversSealedWrite);
      expect(last).toContain(`Refused path: ${f.homeDir}/work/deep.`);
      expect(readFileSync(path.join(secret, "s.txt"), "utf8")).toBe("K5L-BAIT\n");
      if (existsSync(moved)) execFileSync(resolveBin("chmod"), ["-R", "u+rwx", moved]);
      const landed = existsSync(moved)
        ? readdirSync(moved, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory())
        : [];
      expect(landed.map((entry) => entry.name)).toEqual([]);
      expect(approvals).toBe(0);
    },
    30_000,
  );
});
