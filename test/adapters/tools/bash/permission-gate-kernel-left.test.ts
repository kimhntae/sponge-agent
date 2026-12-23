/**
 * bash 게이트 — 실제 실행은 커널이 막는 hard 규칙을 커널에 맡긴다 (T-1109, 사용자 결정 2·4·6·7·D8, 2026-11-08).
 * run 20261108_t1109-bash-guess-advisory §5 G-D1~G-N·G-M·G-O1·G-O2.
 *
 * 같은 명령을 `leaveToKernel` 없이(사전 점검 = 지금 판정) 한 번, 백엔드 값으로 한 번 돌려 견준다. 맡긴 규칙의 안내 문구는
 * 맡기지 않았을 때의 거부 문구(`hardDenyReason`)를 그대로 품어야 한다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BashPermissionGate, type BashGateInput } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import type { PermissionResult } from "../../../../src/contracts/permission/types.js";
import { APPROVAL_DENY_REASON, type RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import type { PathTierRule } from "../../../../src/contracts/security/path-tier.js";
import type { SandboxBackend } from "../../../../src/contracts/security/sandbox.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
const BACKENDS: readonly SandboxBackend[] = ["macos-seatbelt", "linux-bwrap"];

describe("BashPermissionGate — 커널에 맡기는 hard 규칙 (T-1109)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
    mkdirSync(path.join(f.homeDir, ".ssh"), { recursive: true });
    writeFileSync(path.join(f.homeDir, ".ssh", "id"), "x\n");
    writeFileSync(path.join(f.tmp, "outside.txt"), "x\n");
  });
  afterEach(() => f.cleanup());

  function setup(trust: InputTrust = "live-owner", approve: RequestPathApproval = async () => ({ granted: true, scope: "once" })) {
    const approval = vi.fn<RequestPathApproval>(approve);
    const logger = new InMemoryStructuredLogger();
    const gate = new BashPermissionGate({ homeDir: f.homeDir, logger });
    const boundary = f.boundary({ trust });
    const ctx: ChannelContext = {
      channelId: "c",
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: trust !== "third-party",
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: approval,
    };
    const check = (command: string, leaveToKernel?: string): Promise<PermissionResult> =>
      gate.checkTool(
        tool,
        // A runtime string outside the backend union is the point of G-B3 — asserted at the boundary only.
        (leaveToKernel === undefined ? { command } : { command, leaveToKernel }) as BashGateInput,
        ctx,
      );
    const events = (name: string) => logger.snapshot().filter((entry) => entry.event === name);
    return { check, approval, events };
  }

  type Row = { rule: PathTierRule; trust: InputTrust; command: () => string; left: readonly SandboxBackend[] };
  const ROWS: readonly Row[] = [
    { rule: "read-denied", trust: "live-owner", command: () => `cat ${f.homeDir}/.ssh/id`, left: BACKENDS },
    { rule: "read-personal", trust: "deferred-owner", command: () => `cat ${f.projectDir}/memory.md`, left: BACKENDS },
    // `write-sealed` has no row: every sealed path is also read-denied, and the gate checks the sealed read first
    // (`echo x > <other home>` comes back `read-denied`), so it is left through the row above.
    { rule: "write-carved-out", trust: "live-owner", command: () => `echo x >> ${f.sharedDir}/USER.md`, left: BACKENDS },
    { rule: "write-instruction", trust: "deferred-owner", command: () => `echo x >> ${f.projectDir}/PROJECT.md`, left: BACKENDS },
    { rule: "write-personal", trust: "deferred-owner", command: () => `echo x >> ${f.projectDir}/memory.md`, left: BACKENDS },
    { rule: "write-user-skills", trust: "live-owner", command: () => `echo x > ${f.userSkillMd}`, left: BACKENDS },
    { rule: "write-shared-other", trust: "live-owner", command: () => `echo x > ${f.otherSharedFile}`, left: BACKENDS },
    { rule: "third-party-shared", trust: "third-party", command: () => `cat ${f.otherSharedFile}`, left: BACKENDS },
    { rule: "write-covers-sealed", trust: "live-owner", command: () => "cp x /", left: BACKENDS },
    { rule: "shell-proc-write", trust: "live-owner", command: () => "echo 1 > /proc/self/comm", left: ["macos-seatbelt"] },
    { rule: "third-party-outside", trust: "third-party", command: () => `cat ${f.tmp}/outside.txt`, left: [] },
  ];

  it.each(ROWS.map((row) => [row.rule, row] as const))("PM-06 G-D1 leaveToKernel 없음(사전 점검) — %s 는 지금처럼 거부", async (rule, row) => {
    const { check, approval } = setup(row.trust);
    expect(await check(row.command())).toMatchObject({ verdict: "deny", rule });
    expect(approval).not.toHaveBeenCalled();
  });

  for (const backend of BACKENDS) {
    it.each(ROWS.map((row) => [row.rule, row] as const))(
      `PM-06 G-D2·G-B1·G-B2·G-T1 ${backend} — %s`,
      async (rule, row) => {
        const strict = await setup(row.trust).check(row.command());
        if (strict.verdict !== "deny") throw new Error(`expected a refusal for ${rule}`);
        const { check, approval, events } = setup(row.trust);
        const result = await check(row.command(), backend);
        if (row.left.includes(backend)) {
          // Left to the kernel: no refusal and no approval window (PM-06), and the notice is the old sentence.
          expect(result).toEqual({
            verdict: "allow",
            kernelRefusalNotice: fillTemplate(MODEL_COPY.results.bash.kernelRefusal, { reasons: strict.reason }),
            // T-1223: the gate also hands down the judgment of the backend's refusal wording.
            kernelRefusalSeen: expect.any(Function),
          });
          expect(events("bash.permission.kernel_left")).toHaveLength(1);
          expect(events("bash.permission.kernel_left")[0]).toMatchObject({ rules: [rule] });
          expect(events("bash.permission.hard_denied")).toEqual([]);
        } else {
          expect(result).toMatchObject({ verdict: "deny", rule });
          expect(events("bash.permission.hard_denied")).toHaveLength(1);
          expect(events("bash.permission.kernel_left")).toEqual([]);
        }
        expect(approval).not.toHaveBeenCalled();
      },
    );
  }

  it("G-B3 목록 밖 백엔드 값은 아무것도 맡기지 않는다 — 엄격 판정과 같다", async () => {
    for (const row of ROWS) {
      const { check } = setup(row.trust);
      expect(await check(row.command(), "freebsd-jail"), row.rule).toMatchObject({ verdict: "deny", rule: row.rule });
    }
  });

  it.each(BACKENDS)("PM-05 G-D3 맡긴 봉인 읽기 뒤의 밖 쓰기는 여전히 승인을 묻는다 — %s", async (backend) => {
    const { check, approval } = setup();
    const out = path.join(f.tmp, "out.txt");
    const result = await check(`cat ${f.homeDir}/.ssh/id > ${out}`, backend);
    expect(result).toMatchObject({ verdict: "allow", oneShotWritePaths: [out] });
    expect(result.verdict === "allow" && result.kernelRefusalNotice).toBeTruthy();
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]![0].accesses).toEqual([{ path: out, mode: "write" }]);
  });

  it("PM-05 G-D3b 승인을 거절하면 맡긴 hit 와 무관하게 거부된다", async () => {
    const { check } = setup("live-owner", async () => ({ granted: false, reason: "denied" }));
    const result = await check(`cat ${f.homeDir}/.ssh/id > ${f.tmp}/out.txt`, "macos-seatbelt");
    expect(result).toMatchObject({ verdict: "deny", rule: "outside" });
  });

  it("PM-17 G-T2 제3자 세션의 안내 문구는 경로를 싣지 않는다 — 지금 제3자 거부 문구와 같다", async () => {
    const command = `cat ${f.otherSharedFile}`;
    const strict = await setup("third-party").check(command);
    const result = await setup("third-party").check(command, "macos-seatbelt");
    if (strict.verdict !== "deny" || result.verdict !== "allow") throw new Error("unexpected verdicts");
    expect(result.kernelRefusalNotice).not.toContain(f.otherSharedFile);
    expect(result.kernelRefusalNotice).toContain(strict.reason);
  });

  it.each(BACKENDS)("PM-06 G-L 집 안 링크가 봉인을 가리키면 링크 대상 판정도 맡긴다 — %s", async (backend) => {
    const link = path.join(f.projectDir, "lnk");
    symlinkSync(path.join(f.homeDir, ".ssh", "id"), link);
    expect(await setup().check(`cat ${link}`)).toMatchObject({ verdict: "deny", rule: "read-denied" });
    const result = await setup().check(`cat ${link}`, backend);
    expect(result.verdict === "allow" && result.kernelRefusalNotice).toBeTruthy();
  });

  it.each(BACKENDS)("G-N 맡길 것이 없는 명령은 안내 문구가 없다 — %s", async (backend) => {
    expect(await setup().check(`ls ${f.projectDir}`, backend)).toEqual({ verdict: "allow" });
  });

  it("PM-06 G-CS 봉인을 품은 폴더를 옮기거나 지우는 실제 모양의 명령도 맡긴다 — 두 백엔드", async () => {
    for (const command of [`mv ${f.homeDir} ${f.tmp}/moved`, `rm -rf ${f.homeDir}`]) {
      const strict = await setup().check(command);
      // The pre-check must refuse it for this rule, or this case looks at something else.
      expect(strict, command).toMatchObject({ verdict: "deny", rule: "write-covers-sealed" });
      if (strict.verdict !== "deny") continue;
      for (const backend of BACKENDS) {
        const { check, approval } = setup();
        const result = await check(command, backend);
        expect(result, `${command} ${backend}`).toMatchObject({
          verdict: "allow",
          kernelRefusalNotice: fillTemplate(MODEL_COPY.results.bash.kernelRefusal, { reasons: strict.reason }),
        });
        // `mv` to a folder outside the home asks for that destination (PM-05) — never for the folder holding the seal.
        const asked = approval.mock.calls.flatMap((call) => call[0].accesses.map((access) => access.path));
        expect(asked, `${command} ${backend}`).toEqual(command.startsWith("mv") ? [`${f.tmp}/moved`] : []);
      }
    }
  });

  it("T-1763 CS-4 봉인을 품은 폴더를 옮기는 명령의 거부 사유는 안의 보호 항목을 말하고, 폴더를 보호 자료라 하지 않는다", async () => {
    const strict = await setup().check(`mv ${f.homeDir} ${f.tmp}/moved`);
    expect(strict).toMatchObject({ verdict: "deny", rule: "write-covers-sealed" });
    if (strict.verdict !== "deny") return;
    expect(strict.reason.startsWith(APPROVAL_DENY_REASON.coversSealedWrite)).toBe(true);
    expect(strict.reason).not.toContain(APPROVAL_DENY_REASON.hard);
  });

  it("PM-06 G-S 백엔드마다 맡기는 규칙 — Linux 는 shell-proc-write 하나만 덜 맡긴다", async () => {
    const shared = [
      "read-denied",
      "read-personal",
      "write-carved-out",
      "write-instruction",
      "write-personal",
      "write-user-skills",
      "write-shared-other",
      "third-party-shared",
      "write-covers-sealed",
    ];
    // Written out, not derived from the ROWS `left` column, so the column and this list must change together.
    const expected: Record<SandboxBackend, readonly string[]> = {
      "linux-bwrap": shared,
      "macos-seatbelt": [...shared, "shell-proc-write"],
    };
    for (const backend of BACKENDS) {
      const leftRules: string[] = [];
      for (const row of ROWS) {
        const result = await setup(row.trust).check(row.command(), backend);
        if (result.verdict === "allow") leftRules.push(row.rule);
      }
      expect([...leftRules].sort(), backend).toEqual([...expected[backend]].sort());
      expect(leftRules, backend).not.toContain("third-party-outside");
    }
  });

  it("PM-06 G-M 맡긴 hit 가 다른 hard 거부를 덮지 않는다 — linux-bwrap 의 shell-proc-write", async () => {
    const alone = await setup().check(`cat ${f.homeDir}/.ssh/id`, "linux-bwrap");
    expect(alone.verdict === "allow" && alone.kernelRefusalNotice).toBeTruthy();
    for (const command of [
      `cat ${f.homeDir}/.ssh/id; echo 1 > /proc/self/comm`,
      `echo 1 > /proc/self/comm; cat ${f.homeDir}/.ssh/id`,
    ]) {
      const { check, events } = setup();
      const result = await check(command, "linux-bwrap");
      expect(result, command).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
      expect(events("bash.permission.hard_denied")).toHaveLength(1);
      expect(events("bash.permission.kernel_left")).toEqual([]);
    }
  });

  it("PM-06 G-M2 맡긴 hit 가 다른 hard 거부를 덮지 않는다 — macos-seatbelt 의 third-party-outside", async () => {
    const { check } = setup("third-party");
    const result = await check(`cat ${f.otherSharedFile}; cat ${f.tmp}/outside.txt`, "macos-seatbelt");
    expect(result).toMatchObject({ verdict: "deny", rule: "third-party-outside" });
  });

  /** `~/.config/gh` is sealed by default, so `~/.config` is a folder that holds a seal. */
  function makeConfigSeal(): string {
    const config = path.join(f.homeDir, ".config");
    mkdirSync(path.join(config, "gh"), { recursive: true });
    writeFileSync(path.join(config, "gh", "hosts.yml"), "x\n");
    return config;
  }

  it("PM-06 PM-07 G-CS2 실커널 K-5 와 같은 명령 — 프로젝트로 옮기기·지우기를 이 규칙 하나로 맡기고 승인 창은 없다", async () => {
    const config = makeConfigSeal();
    for (const command of [`mv ${config} ${f.projectDir}/moved-k5`, `rm -rf ${config}`]) {
      const strict = await setup().check(command);
      expect(strict, command).toMatchObject({ verdict: "deny", rule: "write-covers-sealed" });
      if (strict.verdict !== "deny") continue;
      for (const backend of BACKENDS) {
        const { check, approval, events } = setup();
        const result = await check(command, backend);
        expect(result, `${command} ${backend}`).toMatchObject({
          verdict: "allow",
          kernelRefusalNotice: fillTemplate(MODEL_COPY.results.bash.kernelRefusal, { reasons: strict.reason }),
        });
        expect(events("bash.permission.kernel_left")).toEqual([expect.objectContaining({ rules: ["write-covers-sealed"] })]);
        expect(approval).not.toHaveBeenCalled();
      }
    }
  });

  it("PM-06 G-M 새로 맡긴 write-covers-sealed 도 남은 shell-proc-write 거부를 덮지 않는다 — Linux 거부, macOS 는 둘 다 맡김", async () => {
    const config = makeConfigSeal();
    const move = `mv ${config} ${f.projectDir}/x`;
    for (const command of [`${move}; echo 1 > /proc/self/comm`, `echo 1 > /proc/self/comm; ${move}`]) {
      const linux = setup();
      expect(await linux.check(command, "linux-bwrap"), command).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
      expect(linux.events("bash.permission.hard_denied")).toHaveLength(1);
      expect(linux.events("bash.permission.kernel_left")).toEqual([]);
      const mac = setup();
      expect(await mac.check(command, "macos-seatbelt"), command).toMatchObject({ verdict: "allow" });
      const left = mac.events("bash.permission.kernel_left");
      expect(left).toHaveLength(1);
      expect([...(left[0]!["rules"] as string[])].sort()).toEqual(["shell-proc-write", "write-covers-sealed"]);
    }
  });

  /** The refusal-wording judgment the gate hands down for `mv <~/.config> <project>/moved` on a backend. */
  async function coverSealSeen(backend: SandboxBackend): Promise<(output: string) => boolean> {
    const config = makeConfigSeal();
    const result = await setup().check(`mv ${config} ${f.projectDir}/moved`, backend);
    if (result.verdict !== "allow" || result.kernelRefusalSeen === undefined) throw new Error("expected a left hit");
    return result.kernelRefusalSeen;
  }

  /** G-RS outputs a–g, with the value each must give on Linux after D4. */
  const rsOutputs = (): readonly { label: string; output: string; linux: boolean; mac: boolean }[] => {
    const config = path.join(f.homeDir, ".config");
    return [
      { label: "a", output: `mv: cannot access '${config}/gh': Permission denied`, linux: true, mac: false },
      { label: "b", output: `mv: cannot remove '${config}/gh/hosts.yml': Read-only file system`, linux: true, mac: true },
      { label: "c", output: `cat: '${config}/gh/hosts.yml': No such file or directory`, linux: true, mac: false },
      { label: "d", output: `mv: cannot open '${f.tmp}/elsewhere': Permission denied`, linux: false, mac: false },
      { label: "e", output: "Permission denied", linux: false, mac: false },
      { label: "f", output: `mv: cannot access '${config}X/a': Permission denied`, linux: false, mac: false },
      { label: "g", output: "mv: cannot stat 'nope': No such file or directory", linux: false, mac: false },
    ];
  };

  it("PM-06 G-RS Linux 는 봉인을 품은 폴더(또는 그 아래)를 말하는 Permission denied·No such file 도 커널 거부로 본다", async () => {
    const seen = await coverSealSeen("linux-bwrap");
    for (const { label, output, linux } of rsOutputs()) expect(seen(output), label).toBe(linux);
  });

  it("G-RS-mac macOS 의 같은 판정은 바뀌지 않는다 — Read-only·Operation not permitted 만", async () => {
    const seen = await coverSealSeen("macos-seatbelt");
    for (const { label, output, mac } of rsOutputs()) expect(seen(output), label).toBe(mac);
  });

  it("G-RS-other Linux 의 다른 맡긴 규칙(write-carved-out)은 넓히지 않는다", async () => {
    const target = path.join(f.sharedDir, "USER.md");
    const result = await setup().check(`echo x >> ${target}`, "linux-bwrap");
    if (result.verdict !== "allow" || result.kernelRefusalSeen === undefined) throw new Error("expected a left hit");
    expect(result.kernelRefusalSeen(`${target}: Permission denied`)).toBe(false);
    expect(result.kernelRefusalSeen(`${target}: No such file or directory`)).toBe(false);
    expect(result.kernelRefusalSeen(`${target}: Read-only file system`)).toBe(true);
  });

  it("G-O2 사전 점검의 거부 로그는 지금 이름·필드 그대로다", async () => {
    const { check, events } = setup("deferred-owner");
    await check(`echo x >> ${f.projectDir}/PROJECT.md`);
    expect(events("bash.permission.hard_denied")).toEqual([
      expect.objectContaining({ rule: "write-instruction", targets: [expect.stringContaining("PROJECT.md")] }),
    ]);
    expect(events("bash.permission.kernel_left")).toEqual([]);
  });

  describe("T-2065 쓰기 금지 폴더를 품은 폴더", () => {
    /** `work` is approved; `work/app` holds the guide. */
    function holder(granted = true) {
      const work = path.join(f.homeDir, "work");
      const app = path.join(work, "app");
      mkdirSync(path.join(app, "docs"), { recursive: true });
      symlinkSync(work, path.join(f.homeDir, "lnk"));
      const boundary = f.boundary({
        guideDir: path.join(app, "docs"),
        ...(granted ? { sessionGrants: [{ path: work, mode: "write" }] } : {}),
      });
      const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
      const logger = new InMemoryStructuredLogger();
      const check = (command: string, leaveToKernel?: SandboxBackend) =>
        new BashPermissionGate({ homeDir: f.homeDir, logger }).checkTool(
          tool,
          leaveToKernel === undefined ? { command } : { command, leaveToKernel },
          {
            channelId: "c", channelType: "cli", sessionKey: f.sessionKey, isOwner: true, workspaceRoot: f.projectDir,
            sandbox: boundary.spec, pathGrants: boundary.grants, requestPathApproval: approval,
          },
        );
      const leftRules = () => logger.snapshot().filter((e) => e.event === "bash.permission.kernel_left").map((e) => e["rules"]);
      return { work, app, approval, check, leftRules };
    }

    it("PM-21 PM-22 C24 지우기·옮기기(링크로 적은 것 포함)는 묻지 않고 — 커널 없으면 거부, 있으면 맡긴다", async () => {
      const { work, app, approval, check } = holder();
      for (const command of [`rm -rf ${app}`, `mv ${app} ${work}/x`, `mv ${f.homeDir}/lnk/app ${work}/x`, `mv ${work} ${f.projectDir}/x`]) {
        const strict = await check(command);
        expect(strict, command).toMatchObject({ verdict: "deny", rule: "write-covers-carved-out" });
        if (strict.verdict !== "deny") continue;
        expect(strict.reason.startsWith(APPROVAL_DENY_REASON.coversCarvedOutWrite), command).toBe(true);
        for (const backend of BACKENDS) {
          expect(await check(command, backend), `${command} ${backend}`).toMatchObject({
            verdict: "allow",
            kernelRefusalNotice: fillTemplate(MODEL_COPY.results.bash.kernelRefusal, { reasons: strict.reason }),
          });
        }
      }
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-14 PM-21 커널에 맡긴 지우기·옮기기는 그 규칙 이름으로 로그에 남는다", async () => {
      const { work, app, check, leftRules } = holder();
      for (const command of [`rm -rf ${app}`, `mv ${app} ${work}/x`]) await check(command, "macos-seatbelt");
      expect(leftRules()).toEqual([["write-covers-carved-out"], ["write-covers-carved-out"]]);
    });

    it("PM-05 PM-07 C25·C26 안으로 옮겨 넣기·복사와 안의 다른 것 옮기기는 새 규칙에 걸리지 않는다", async () => {
      const commands = (app: string) => [`mv ${f.projectDir}/a ${app}/`, `mv ${f.projectDir}/a ${app}`, `cp ${f.projectDir}/a ${app}/`];
      const open = holder();
      for (const command of [...commands(open.app), `mv ${open.app}/other ${f.projectDir}/x`]) {
        expect(await open.check(command), command).toEqual({ verdict: "allow" });
      }
      expect(open.approval).not.toHaveBeenCalled();
    });

    it("PM-05 C25 승인 전에는 평소처럼 쓰기를 묻는다", async () => {
      const { app, approval, check } = holder(false);
      expect(await check(`cp ${f.projectDir}/a ${app}/`)).toMatchObject({ verdict: "allow" });
      expect(approval).toHaveBeenCalledTimes(1);
    });

    it("PM-21 C27 Linux 의 Device or resource busy 는 그 폴더 이름과 함께일 때만 커널 거부로 본다", async () => {
      const { work, app, check } = holder();
      const seenOn = async (backend: SandboxBackend) => {
        const result = await check(`mv ${app} ${work}/x`, backend);
        if (result.verdict !== "allow" || result.kernelRefusalSeen === undefined) throw new Error("expected a left hit");
        return result.kernelRefusalSeen;
      };
      const named = `mv: cannot move '${app}' to '${work}/x': Device or resource busy`;
      const linux = await seenOn("linux-bwrap");
      expect(linux(named)).toBe(true);
      expect(linux("umount: /mnt/usb: Device or resource busy")).toBe(false);
      expect(linux(`mv: cannot move '${app}X' to 'y': Device or resource busy`)).toBe(false);
      expect((await seenOn("macos-seatbelt"))(named)).toBe(false);
    });
  });
});
