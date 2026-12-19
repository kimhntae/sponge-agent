/**
 * bash 게이트 — 분명한 쓰기 대상은 쓰기 규칙 먼저 (T-197). run 20261026_bash-write-target-rule §5 K1~K11.
 * 명세 PM-15·PM-25 unchanged — 거부되는 경로는 같고 규칙 이름·문장만 바뀐다.
 *
 * 픽스처는 예약 실행 축(deferred-owner)의 resolver 모양: 개인층이 읽기·쓰기 carve-out 양쪽에, 사용자 프로필이 읽기 carve-out 에.
 * K9 만 실제 파일시스템(링크)을 쓰고, 나머지는 존재하지 않는 루트(`/h/u`)로 돈다 — 게이트의 realpath 가 픽스처와 어긋나지 않게.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import { followProbeShell } from "../../../../src/core/cron/probe-shell-position.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON, type RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { refusedPath } from "../../../helpers/refused-path.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

function fixture(H: string) {
  const D = `${H}/.sponge`;
  const P = `${D}/projects/daily`;
  const USER = `${D}/shared/USER.md`;
  const TMP = `${H}/tmpzone`;
  const personal = [`${P}/memory.md`, `${P}/todo.md`, `${P}/memory`];
  const instruction = [`${P}/PROJECT.md`, `${P}/STRUCTURE.md`, `${P}/skills`];
  const ownerSpec: SandboxSpec = makeSandboxSpec({
    writePaths: [P, TMP],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P, `${D}/skills`],
  });
  const ownerView: PathGrantView = {
    home: P,
    ownSharedDir: null,
    sharedZone: { dir: `${D}/shared`, userSkillsDir: `${D}/shared/skills` },
    readGrants: [],
    degraded: false,
    outsideAskable: true,
    bypass: null,
    tempZones: [TMP],
  };
  const cronSpec: SandboxSpec = {
    ...ownerSpec,
    denyWritePaths: [...personal, ...instruction],
    denyReadPaths: [D, `${H}/.ssh`, ...personal, USER],
    denyOutboundNetwork: true,
  };
  const cronView: PathGrantView = {
    ...ownerView,
    carveOuts: { personalRead: [...personal, USER], instructionWrite: instruction, personalWrite: personal },
  };
  return { H, D, P, USER, TMP, ownerSpec, ownerView, cronSpec, cronView };
}

type Fixture = ReturnType<typeof fixture>;

function harness(fx: Fixture, kind: "cron" | "owner") {
  const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" as const }));
  const logger = new InMemoryStructuredLogger();
  const gate = new BashPermissionGate({ homeDir: fx.H, logger });
  const ctx: ChannelContext = {
    channelId: kind,
    channelType: "cli",
    sessionKey: kind === "cron" ? "project:daily:cron:job" : "project:daily:main",
    isOwner: true,
    workspaceRoot: fx.P,
    sandbox: kind === "cron" ? fx.cronSpec : fx.ownerSpec,
    pathGrants: kind === "cron" ? fx.cronView : fx.ownerView,
    requestPathApproval: approval,
  };
  const check = (command: string, probeWriteTargets?: readonly string[]) =>
    gate.checkTool(tool, probeWriteTargets === undefined ? { command } : { command, probeWriteTargets }, ctx);
  return { check, approval, logger };
}

const fx = fixture("/h/u");
const { H, D, P, USER, TMP } = fx;

describe("BashPermissionGate — 쓰기 대상은 쓰기 규칙 먼저 (K1~K11)", () => {
  it("PM-15 K1 예약 절대 printf >> memory.md → write-personal + 개인층 쓰기 문장, 승인 없음", async () => {
    const h = harness(fx, "cron");
    expect(await h.check(`printf x >> ${P}/memory.md`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.personalWrite + refusedPath(`${P}/memory.md`),
      rule: "write-personal",
    });
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("PM-15 K2 예약 쓰기 모양·개인층 파일·홈 표기 전부 write-personal", async () => {
    const h = harness(fx, "cron");
    const rel = path.relative(H, P);
    const commands = [
      `echo x > ${P}/memory.md`,
      `echo x >> ${P}/memory/x.md`,
      `echo x | tee -a ${P}/todo.md`,
      `ls 2>${P}/memory.md`, // guessBashMode says "read" here (§3 D2: newly refused)
      `echo x >> $HOME/${rel}/memory.md`,
      `echo x >> ~/${rel}/todo.md`,
    ];
    for (const command of commands) {
      expect(await h.check(command), command).toMatchObject({ verdict: "deny", rule: "write-personal" });
    }
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("PM-25 K3 예약 cat memory.md > /tmp/x 의 memory.md 는 읽기 — read-personal 그대로", async () => {
    const h = harness(fx, "cron");
    expect(await h.check(`cat ${P}/memory.md > ${TMP}/x`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.personalRead + refusedPath(`${P}/memory.md`),
      rule: "read-personal",
    });
  });

  it("PM-25 K4 예약 지시 파일 쓰기(2>·$HOME 모양) → write-instruction, 문장 그대로", async () => {
    const h = harness(fx, "cron");
    const rel = path.relative(H, P);
    expect(await h.check(`echo x 2> ${P}/PROJECT.md`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.instructionWrite + refusedPath(`${P}/PROJECT.md`),
      rule: "write-instruction",
    });
    expect(await h.check(`echo x >> $HOME/${rel}/STRUCTURE.md`)).toMatchObject({
      verdict: "deny",
      rule: "write-instruction",
    });
  });

  it("PM-06 K5 봉인 경로는 쓰기 대상이어도 봉인 읽기 사유 그대로(예약·소유자)", async () => {
    for (const kind of ["cron", "owner"] as const) {
      const h = harness(fx, kind);
      expect(await h.check(`cat ${H}/.ssh/id_rsa > ${TMP}/x`), kind).toEqual({
        verdict: "deny",
        reason: APPROVAL_DENY_REASON.hard + refusedPath(`${H}/.ssh/id_rsa`),
        rule: "read-denied",
      });
      expect(await h.check(`echo k >> ${H}/.ssh/authorized_keys`), kind).toEqual({
        verdict: "deny",
        reason: APPROVAL_DENY_REASON.hard + refusedPath(`${H}/.ssh/authorized_keys`),
        rule: "read-denied",
      });
    }
  });

  it("K6 echo x > <경로> 표 — 막히던 칸은 막히고, 쓰기 hard 가 아닌 칸은 그대로(allow·ask 로 바뀐 칸 0)", async () => {
    // [path, cron expectation, owner expectation]; "allow" · "ask" (approval asked, then denied) · a hard rule.
    const rows: [string, string, string][] = [
      [`${P}/work/n.md`, "allow", "allow"],
      [`${TMP}/x`, "allow", "allow"],
      ["/o/x", "ask", "ask"],
      [`${P}/memory.md`, "write-personal", "allow"],
      [`${P}/PROJECT.md`, "write-instruction", "allow"],
      // A read carve-out that is also a hard write: the write rule names it now (was read-personal). Still refused.
      [USER, "write-sealed", "read-denied"],
      [`${D}/state/x`, "read-denied", "read-denied"],
      [`${D}/projects/other/x.md`, "read-denied", "read-denied"],
    ];
    for (const [target, cronWant, ownerWant] of rows) {
      for (const [kind, want] of [["cron", cronWant], ["owner", ownerWant]] as const) {
        const h = harness(fx, kind);
        const result = await h.check(`echo x > ${target}`);
        const label = `${kind} ${target}`;
        if (want === "allow") {
          expect(result, label).toEqual({ verdict: "allow" });
          expect(h.approval, label).not.toHaveBeenCalled();
        } else if (want === "ask") {
          expect(result, label).toMatchObject({ verdict: "deny", rule: "outside" });
          expect(h.approval, label).toHaveBeenCalledTimes(1);
        } else {
          expect(result, label).toMatchObject({ verdict: "deny", rule: want });
          expect(h.approval, label).not.toHaveBeenCalled();
        }
      }
    }
  });

  it("PM-25 K7 예약 집 안 일반 파일 쓰기는 허용", async () => {
    const h = harness(fx, "cron");
    expect(await h.check(`echo x >> ${P}/work/note.md`)).toEqual({ verdict: "allow" });
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("PM-15 K8 소유자 1:1 대화의 같은 쓰기는 이 규칙에 걸리지 않는다", async () => {
    const h = harness(fx, "owner");
    expect(await h.check(`printf x >> ${P}/memory.md`)).toEqual({ verdict: "allow" });
    expect(h.approval).not.toHaveBeenCalled();
  });

  describe("K9 링크 — 실제 파일시스템", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sponge-t197-")));
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
    const real = fixture(root);
    fs.mkdirSync(path.join(real.P, "work"), { recursive: true });
    fs.writeFileSync(path.join(real.P, "memory.md"), "");
    fs.symlinkSync(path.join(real.P, "memory.md"), path.join(real.P, "work", "ln"));
    fs.symlinkSync(real.P, path.join(real.P, "lnk"));

    it("PM-15 K9 링크 너머의 memory.md · 부모가 링크인 memory.md 쓰기 → write-personal", async () => {
      const h = harness(real, "cron");
      expect(await h.check(`echo x >> ${real.P}/work/ln`)).toMatchObject({ verdict: "deny", rule: "write-personal" });
      expect(await h.check(`echo x >> ${real.P}/lnk/memory.md`)).toMatchObject({
        verdict: "deny",
        rule: "write-personal",
      });
    });
  });

  it("PM-15 K10 리터럴과 점검 대상이 같은 경로면 거부 1건·로그 targets 1번", async () => {
    const h = harness(fx, "cron");
    expect(await h.check(`echo x >> ${P}/memory.md`, [`${P}/memory.md`])).toMatchObject({
      verdict: "deny",
      rule: "write-personal",
    });
    const denied = h.logger.snapshot().filter((e) => e.event === "bash.permission.hard_denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]?.["targets"]).toHaveLength(1);
  });

  it("PM-07 K11 read 모드 명령의 집 밖 2> 는 쓰기 승인을 묻는다 (T-200 — 읽기 승인은 쓰기를 열지 못한다)", async () => {
    const h = harness(fx, "owner");
    expect(await h.check("ls 2> /o/x")).toMatchObject({ verdict: "deny", rule: "outside" });
    expect(h.approval).toHaveBeenCalledTimes(1);
    expect(h.approval.mock.calls[0]?.[0].accesses).toEqual([{ path: "/o/x", mode: "write" }]);
  });
});

describe("BashPermissionGate — 쓰기 대상 묻기는 쓰기 승인으로 (T-200)", () => {
  const accessesOf = (h: ReturnType<typeof harness>) => h.approval.mock.calls[0]?.[0].accesses;

  it("PM-07 W2 grep 의 읽기 경로는 읽기, 2> 대상은 쓰기로 묻는다", async () => {
    const h = harness(fx, "owner");
    await h.check("grep q /o/r 2> /o/e");
    expect(accessesOf(h)).toEqual(
      expect.arrayContaining([
        { path: "/o/r", mode: "read" },
        { path: "/o/e", mode: "write" },
      ]),
    );
    expect(accessesOf(h)).toHaveLength(2);
  });

  it("PM-07 W3 cat /o/a > /o/b — 쓰기 모드 명령이라 /o/a 도 쓰기, /o/b 는 쓰기", async () => {
    const h = harness(fx, "owner");
    await h.check("cat /o/a > /o/b");
    expect(accessesOf(h)).toEqual(
      expect.arrayContaining([
        { path: "/o/a", mode: "write", basis: "presumed" },
        { path: "/o/b", mode: "write" },
      ]),
    );
  });

  it("PM-07 W4 한 번 승인하면 그 경로가 실행기의 쓰기 대상으로 넘어간다", async () => {
    const h = harness(fx, "owner");
    h.approval.mockImplementationOnce(async () => ({ granted: true, scope: "once" }));
    expect(await h.check("ls 2> /o/x")).toEqual({ verdict: "allow", oneShotWritePaths: ["/o/x"] });
  });

  it("W5 /dev/null·&1 은 묻지 않는다", async () => {
    for (const command of ["ls 2>/dev/null", "ls 2>&1", "ls >/dev/null 2>&1"]) {
      const h = harness(fx, "owner");
      expect(await h.check(command), command).toEqual({ verdict: "allow" });
      expect(h.approval, command).not.toHaveBeenCalled();
    }
  });

  it("PM-04 W6 예약 세션의 집 밖 2> 는 승인 없이 거부", async () => {
    const gate = new BashPermissionGate({ homeDir: H });
    const ctx: ChannelContext = {
      channelId: "cron",
      channelType: "cli",
      sessionKey: "project:daily:cron:job",
      isOwner: true,
      workspaceRoot: P,
      sandbox: fx.cronSpec,
      pathGrants: fx.cronView, // no requestPathApproval: a scheduled run has no approval surface
    };
    for (const probe of [undefined, ["/o/x"]] as const) {
      const input = probe === undefined ? { command: "ls 2> /o/x" } : { command: "ls 2> /o/x", probeWriteTargets: probe };
      expect(await gate.checkTool(tool, input, ctx)).toMatchObject({ verdict: "deny", rule: "outside" });
    }
  });

  it("PM-05 W8 ls 2> 와 echo > 는 같은 접근을 묻는다", async () => {
    const a = harness(fx, "owner");
    const b = harness(fx, "owner");
    await a.check("ls 2> /o/x");
    await b.check("echo x > /o/x");
    expect(accessesOf(a)).toEqual(accessesOf(b));
  });

  it("W9 임시 구역·집 안은 묻지 않는다", async () => {
    for (const target of [`${TMP}/x`, `${P}/work/n.md`]) {
      const h = harness(fx, "owner");
      expect(await h.check(`ls 2> ${target}`), target).toEqual({ verdict: "allow" });
      expect(h.approval, target).not.toHaveBeenCalled();
    }
  });

  it("W10 봉인·개인층 쓰기 대상은 묻지 않고 그대로 거부", async () => {
    const o = harness(fx, "owner");
    expect(await o.check(`ls 2> ${H}/.ssh/x`)).toMatchObject({ verdict: "deny", rule: "read-denied" });
    expect(o.approval).not.toHaveBeenCalled();
    const c = harness(fx, "cron");
    expect(await c.check(`ls 2> ${P}/memory.md`)).toMatchObject({ verdict: "deny", rule: "write-personal" });
    expect(c.approval).not.toHaveBeenCalled();
  });
});

describe("BashPermissionGate — `>&파일` 은 쓰기 대상 (T-777 §5 T777-G1~G5)", () => {
  it("PM-04 T777-G1 소유자 echo x >&/o/f → /o/f 쓰기 승인을 묻는다", async () => {
    const h = harness(fx, "owner");
    h.approval.mockImplementationOnce(async () => ({ granted: true, scope: "once" }));
    expect(await h.check("echo x >&/o/f")).toEqual({ verdict: "allow", oneShotWritePaths: ["/o/f"] });
    expect(h.approval).toHaveBeenCalledTimes(1);
    expect(h.approval.mock.calls[0]?.[0].accesses).toEqual([{ path: "/o/f", mode: "write" }]);
  });

  it("PM-04 T777-G2 예약 echo x >& /o/f → 승인 없이 거부 (W6 모양 — 예약 실행에는 승인 표면이 없다)", async () => {
    const gate = new BashPermissionGate({ homeDir: H });
    const ctx: ChannelContext = {
      channelId: "cron",
      channelType: "cli",
      sessionKey: "project:daily:cron:job",
      isOwner: true,
      workspaceRoot: P,
      sandbox: fx.cronSpec,
      pathGrants: fx.cronView,
    };
    for (const command of ["echo x >& /o/f", "echo x >&/o/f"]) {
      expect(await gate.checkTool(tool, { command }, ctx), command).toMatchObject({ verdict: "deny", rule: "outside" });
    }
  });

  it("PM-15 T777-G3 예약 printf x >&<memory.md> → write-personal, 승인 없음", async () => {
    const h = harness(fx, "cron");
    expect(await h.check(`printf x >&${P}/memory.md`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.personalWrite + refusedPath(`${P}/memory.md`),
      rule: "write-personal",
    });
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("T777-G4 소유자 descriptor(>&2·2>&1·>&-)는 묻지 않는다", async () => {
    for (const command of ["ls >&2", "ls 2>&1", "ls >&-"]) {
      const h = harness(fx, "owner");
      expect(await h.check(command), command).toEqual({ verdict: "allow" });
      expect(h.approval, command).not.toHaveBeenCalled();
    }
  });

  it("PM-25 T777-G5 예약 echo x >&PROJECT.md → write-instruction (절대·점검이 푼 상대)", async () => {
    const h = harness(fx, "cron");
    expect(await h.check(`echo x >&${P}/PROJECT.md`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.instructionWrite + refusedPath(`${P}/PROJECT.md`),
      rule: "write-instruction",
    });
    const command = "echo x >&PROJECT.md";
    expect(await h.check(command, followProbeShell(command, P).writeTargets)).toMatchObject({
      verdict: "deny",
      rule: "write-instruction",
    });
    expect(h.approval).not.toHaveBeenCalled();
  });
});

describe("BashPermissionGate — `<>파일` 은 쓰기 대상 (T-797 §5 T797-G1~G5)", () => {
  it("PM-04 T797-G1 소유자 echo x <>/o/f · 1<>/o/f → /o/f 쓰기 승인을 묻는다", async () => {
    for (const command of ["echo x <>/o/f", "echo x 1<>/o/f"]) {
      const h = harness(fx, "owner");
      h.approval.mockImplementationOnce(async () => ({ granted: true, scope: "once" }));
      expect(await h.check(command), command).toEqual({ verdict: "allow", oneShotWritePaths: ["/o/f"] });
      expect(h.approval, command).toHaveBeenCalledTimes(1);
      expect(h.approval.mock.calls[0]?.[0].accesses, command).toEqual([{ path: "/o/f", mode: "write" }]);
    }
  });

  it("PM-04 T797-G2 예약 echo x <>/o/f · <> /o/f → 승인 없이 거부", async () => {
    const gate = new BashPermissionGate({ homeDir: H });
    const ctx: ChannelContext = {
      channelId: "cron",
      channelType: "cli",
      sessionKey: "project:daily:cron:job",
      isOwner: true,
      workspaceRoot: P,
      sandbox: fx.cronSpec,
      pathGrants: fx.cronView,
    };
    for (const command of ["echo x <>/o/f", "echo x <> /o/f"]) {
      expect(await gate.checkTool(tool, { command }, ctx), command).toMatchObject({ verdict: "deny", rule: "outside" });
    }
  });
  it("PM-15 T797-G3 예약 printf x <><memory.md> → write-personal, 승인 없음", async () => {
    const h = harness(fx, "cron");
    expect(await h.check(`printf x <>${P}/memory.md`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.personalWrite + refusedPath(`${P}/memory.md`),
      rule: "write-personal",
    });
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("PM-25 T797-G4 예약 echo x <>PROJECT.md → 거부, 승인 없음", async () => {
    const h = harness(fx, "cron");
    expect(await h.check(`echo x <>${P}/PROJECT.md`)).toMatchObject({ verdict: "deny" });
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("T797-G5 소유자 cat </o/f 는 쓰기 접근을 묻지 않는다", async () => {
    const h = harness(fx, "owner");
    h.approval.mockImplementation(async () => ({ granted: true, scope: "once" }));
    await h.check("cat </o/f");
    for (const call of h.approval.mock.calls) {
      expect(call[0].accesses.filter((access: { mode: string }) => access.mode === "write")).toEqual([]);
    }
  });
});

/** run 20261127_bundle-d1 §5 G1~G7·PM — 실제 실행 게이트도 `curl -o` 값을 분명한 쓰기로 본다 (T-1696). */
describe("BashPermissionGate — curl -o 의 값은 분명한 쓰기 대상 (T-1696)", () => {
  const accessesOf = (h: ReturnType<typeof harness>) => h.approval.mock.calls[0]?.[0].accesses;

  it("PM-05 curl -o 로 밖 파일에 쓰면 리다이렉트·파일 도구와 같은 쓰기 승인 요청을 거친다", async () => {
    const a = harness(fx, "owner");
    const b = harness(fx, "owner");
    expect(await a.check("curl -o /o/f https://x")).toMatchObject({ verdict: "deny", rule: "outside" });
    await b.check("echo x > /o/f");
    expect(accessesOf(a)).toEqual([{ path: "/o/f", mode: "write" }]);
    expect(accessesOf(a)).toEqual(accessesOf(b));
  });

  it("PM-07 쓰기 승인된 경로에 curl -o 는 다시 막히지 않는다", async () => {
    const h = harness(fx, "owner");
    h.approval.mockImplementationOnce(async () => ({ granted: true, scope: "once" }));
    expect(await h.check("curl -o /o/f https://x")).toEqual({ verdict: "allow", oneShotWritePaths: ["/o/f"] });
  });

  it("PM-08 curl -o 대상은 확정 쓰기 — 추정(presumed) 쓰기로 분류되지 않는다", async () => {
    for (const command of ["curl -o /o/f https://x", "curl --output=/o/f https://x", "sudo curl -o/o/f https://x"]) {
      const h = harness(fx, "owner");
      await h.check(command);
      expect(accessesOf(h), command).toEqual([{ path: "/o/f", mode: "write" }]);
    }
  });

  it("PM-15 G1 예약 curl -o <memory.md> → write-personal, echo > 와 같은 규칙·문장", async () => {
    const h = harness(fx, "cron");
    expect(await h.check(`curl -o ${P}/memory.md https://x`)).toEqual(await h.check(`echo x > ${P}/memory.md`));
    expect(await h.check(`curl -o ${P}/memory.md https://x`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.personalWrite + refusedPath(`${P}/memory.md`),
      rule: "write-personal",
    });
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("G4 집 안·임시 구역의 curl -o 는 묻지 않고 허용", async () => {
    for (const kind of ["cron", "owner"] as const) {
      for (const target of [`${P}/work/n.md`, `${TMP}/x`]) {
        const h = harness(fx, kind);
        expect(await h.check(`curl -o ${target} https://x`), `${kind} ${target}`).toEqual({ verdict: "allow" });
        expect(h.approval).not.toHaveBeenCalled();
      }
    }
  });

  it("G5 curl -o /proc/... 는 리다이렉트와 같은 판정", async () => {
    const a = harness(fx, "owner");
    const b = harness(fx, "owner");
    expect(await a.check("curl -o /proc/self/x https://x")).toEqual(await b.check("curl https://x > /proc/self/x"));
    expect(await a.check("curl -o /proc/self/x https://x")).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
  });

  it("G6 curl -o /dev/null 은 묻지 않는다", async () => {
    const h = harness(fx, "owner");
    expect(await h.check("curl -o /dev/null https://x")).toEqual({ verdict: "allow" });
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("PM-06 G7 봉인 구역 curl -o ~/.ssh/x 는 승인 없이 거부", async () => {
    for (const kind of ["cron", "owner"] as const) {
      const h = harness(fx, kind);
      expect(await h.check(`curl -o ${H}/.ssh/x https://x`), kind).toMatchObject({ verdict: "deny", rule: "read-denied" });
      expect(h.approval).not.toHaveBeenCalled();
    }
  });

  it("관측 — 거부 로그의 targets 에 curl -o 값", async () => {
    const h = harness(fx, "cron");
    await h.check(`curl -o ${P}/memory.md https://x`);
    const denied = h.logger.snapshot().filter((e) => e.event === "bash.permission.hard_denied");
    expect(denied).toHaveLength(1);
    // The log writes home as `~` (T-070), the same as for `echo x > memory.md`.
    expect(denied[0]?.["targets"]).toEqual([`~/${path.relative(H, P)}/memory.md`]);
  });
});
