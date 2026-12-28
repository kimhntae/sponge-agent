/**
 * bash 게이트의 등급 판정 — project-fs-boundary Phase B §5 (g) T-B65~T-B69·T-B75(게이트 절반) (D-B6·D-B7, 명세 PM-05·PM-06).
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { ManagedNamesPolicy } from "../../../../src/app/security/policies/managed-names-policy.js";
import { BashPermissionGate, type BashGateInput } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { APPROVAL_DENY_REASON } from "../../../../src/contracts/security/approval.js";
import { makeGuideBoundaryFixture, type GuideBoundaryFixture } from "../../../helpers/guide-boundary-fixture.js";
import { executeToolCall } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { GlobToolPolicy } from "../../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../../src/app/security/injection-write-policy.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { makeSharedZoneFixture, sharedZoneRows, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { refusedPath } from "../../../helpers/refused-path.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { decidePathTier, hardDenyReason } from "../../../../src/core/security/path-tier.js";
import path from "node:path";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const H = "/h";
const P = "/h/.sponge/projects/daily";
const spec: SandboxSpec = makeSandboxSpec({
  writePaths: [P],
  denyWritePaths: [`${P}/project.json`],
  denyReadPaths: ["/h/.sponge", "/h/.ssh"],
  allowReadPaths: [P],
});
const tool = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

function setup(approval?: RequestPathApproval, overrides: Partial<ChannelContext> = {}) {
  const gate = new BashPermissionGate({ homeDir: H });
  const ctx: ChannelContext = {
    channelId: "c",
    channelType: "cli",
    sessionKey: "project:daily:cli",
    isOwner: true,
    workspaceRoot: P,
    sandbox: spec,
    pathGrants: { home: P, ownSharedDir: null, sharedZone: { dir: "/h/.sponge/shared", userSkillsDir: "/h/.sponge/shared/skills" }, readGrants: [], degraded: false, outsideAskable: true, bypass: null, tempZones: [] },
    ...(approval ? { requestPathApproval: approval } : {}),
    ...overrides,
  };
  const check = (command: string) => gate.checkTool(tool, { command }, ctx);
  return { check };
}

describe("BashPermissionGate — 등급 판정 (Phase B)", () => {
  it("T-B65 PM-06 hard 경로가 하나라도 있으면 묻지 않고 거부", async () => {
    const approval = vi.fn<RequestPathApproval>();
    const { check } = setup(approval);
    const result = await check("cat /o/x /h/.sponge/sessions.json");
    // T-074: the owner is told which of the two paths was refused — only that one.
    expect(result).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.hard + refusedPath("/h/.sponge/sessions.json"), rule: "read-denied" });
    expect(JSON.stringify(result)).not.toContain("/o/x");
    expect(approval).not.toHaveBeenCalled();
  });

  /** T-074 — 거부 문구에 걸린 경로 (design 20261021_deny-reason-path §5 C14·C16–C18). */
  it("PM-06 C14 경로가 여럿인 명령 — 소유자는 걸린 경로 하나만 듣는다", async () => {
    const { check } = setup(vi.fn<RequestPathApproval>());
    const result = await check("cat ~/.ssh/id_rsa ~/proj/README.md");
    expect(result).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.hard + refusedPath("/h/.ssh/id_rsa"), rule: "read-denied" });
    expect(JSON.stringify(result)).not.toContain("README");
  });

  it("C16 ~·$HOME·${HOME} 는 펼친 모양으로 나온다 — 원문 표기가 남지 않는다", async () => {
    const { check } = setup(vi.fn<RequestPathApproval>());
    for (const token of ["~/.ssh/id_rsa", "$HOME/.ssh/id_rsa", "${HOME}/.ssh/id_rsa"]) {
      expect(await check(`cat ${token}`), token).toEqual({
        verdict: "deny",
        reason: APPROVAL_DENY_REASON.hard + refusedPath("/h/.ssh/id_rsa"),
        rule: "read-denied",
      });
    }
  });

  it("C17 T-707 절대경로의 .. 는 쓴 모양 그대로 나온다 (접지 않는다 — 판정은 그대로 봉인 거부)", async () => {
    const { check } = setup(vi.fn<RequestPathApproval>());
    expect(await check("cat /h/proj/../.ssh/id_rsa")).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.hard + refusedPath("/h/proj/../.ssh/id_rsa"),
      rule: "read-denied",
    });
  });

  it("PM-17 C18 제3자 세션은 같은 명령에서도 경로를 듣지 않는다", async () => {
    const third: PathGrantView = {
      home: P,
      ownSharedDir: null,
      sharedZone: { dir: "/h/.sponge/shared", userSkillsDir: "/h/.sponge/shared/skills" },
      readGrants: [],
      degraded: false,
      outsideAskable: false,
      bypass: null,
      tempZones: [],
    };
    const { check } = setup(vi.fn<RequestPathApproval>(), { isOwner: false, pathGrants: third });
    const result = await check("cat ~/.ssh/id_rsa ~/proj/README.md");
    expect(result).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.hard, rule: "read-denied" });
    expect(JSON.stringify(result)).not.toContain(".ssh");
  });

  it("T-B65 쓰기로 추정되는 명령도 봉인 읽기는 hard (cp ~/.ssh/id_rsa .)", async () => {
    const { check } = setup(vi.fn<RequestPathApproval>());
    expect(await check("cp ~/.ssh/id_rsa ./k")).toMatchObject({ verdict: "deny" });
  });

  // T-631: 경로 목록을 공유 렉서로 읽어도 따옴표 안 명령·리다이렉트 피연산자의 봉인 경로가 빠지지 않는다.
  it("PM-12 G12 따옴표·리다이렉트 안의 봉인 경로 읽기는 묻지 않고 거부", async () => {
    const approval = vi.fn<RequestPathApproval>();
    const { check } = setup(approval);
    for (const command of ["cat < ~/.ssh/id_rsa", "cat</h/.ssh/id_rsa", "shred ~/.ssh/id_rsa"]) {
      expect(await check(command), command).toEqual({
        verdict: "deny",
        reason: APPROVAL_DENY_REASON.hard + refusedPath("/h/.ssh/id_rsa"),
        rule: "read-denied",
      });
    }
    // T-1109 (user decision 1, spec PM-12): a quoted command read again is program text, no longer read — the
    // kernel read deny refuses the sealed path (`guess-advisory-kernel.test.ts` K-1).
    expect(await check('bash -c "cat ~/.ssh/id_rsa"')).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-06 T-2275 S1 readlink 로도 봉인 경로는 묻지 않고 거부", async () => {
    const approval = vi.fn<RequestPathApproval>();
    const { check } = setup(approval);
    for (const command of ["readlink ~/.ssh/id_rsa", "readlink -f /h/.ssh/id_rsa", "readlink /o/x ~/.ssh/id_rsa"]) {
      expect(await check(command), command).toMatchObject({ verdict: "deny", rule: "read-denied" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("T-B66 밖 경로는 파일 도구와 같은 승인 요청 — 명령 전문·경로·쓰기", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "session" }));
    const { check } = setup(approval);
    expect(await check("echo hi > /o/y")).toEqual({ verdict: "allow" });
    expect(approval).toHaveBeenCalledWith({
      kind: "bash",
      toolName: "bash",
      command: "echo hi > /o/y",
      accesses: [{ path: "/o/y", mode: "write" }],
    });
  });

  it("T-B66 읽기 명령은 읽기로 묻는다", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const { check } = setup(approval);
    expect(await check("cat /o/x")).toEqual({ verdict: "allow" });
    expect(approval.mock.calls[0]![0].accesses).toEqual([{ path: "/o/x", mode: "read" }]);
  });

  it("T-B75 한 번 승인된 쓰기는 oneShotWritePaths로 실행기에 넘긴다", async () => {
    const { check } = setup(async () => ({ granted: true, scope: "once" }));
    expect(await check("echo hi > /o/y")).toEqual({ verdict: "allow", oneShotWritePaths: ["/o/y"] });
  });

  it("T-B67 쓰기 grant가 있으면 묻지 않는다", async () => {
    const approval = vi.fn<RequestPathApproval>();
    const { check } = setup(approval, { sandbox: { ...spec, writePaths: [P, "/o"] } });
    expect(await check("echo hi > /o/y")).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("T-B68 PM-02 집 안 명령은 경로 승인을 부르지 않는다", async () => {
    const approval = vi.fn<RequestPathApproval>();
    const { check } = setup(approval);
    expect(await check(`ls ${P}`)).toEqual({ verdict: "allow" });
    expect(await check(`echo hi > ${P}/a.txt`)).toEqual({ verdict: "allow" });
    expect(await check(`rm ${P}/a.txt`)).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("T-B68 PM-05 밖 경로는 경로 승인이 곧 명령 승인이다 — 두 번 묻지 않는다", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "session" }));
    const { check } = setup(approval);
    expect(await check("echo hi > /o/y")).toEqual({ verdict: "allow" });
    expect(approval).toHaveBeenCalledTimes(1);
  });

  it("T-B69 PM-05 밖 쓰기·삭제는 승인 요청을 낸다 — 승인 없이 지나가는 설정이 없다", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
    const { check } = setup(approval);
    expect(await check("echo hi > /o/y")).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.denied, rule: "outside", approval: "denied" });
    expect(await check("rm /o/y")).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.denied, rule: "outside", approval: "denied" });
    expect(approval).toHaveBeenCalledTimes(2);
    expect(approval.mock.calls[1]![0].accesses).toEqual([{ path: "/o/y", mode: "write" }]);
  });

  it("거부·표면 없음·저장소 불능은 각자의 문구", async () => {
    expect(await setup(async () => ({ granted: false, reason: "denied" })).check("echo > /o/y")).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.denied,
      rule: "outside",
      approval: "denied",
    });
    expect(await setup().check("echo > /o/y")).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.unavailable,
      rule: "outside",
      approval: "unavailable",
    });
    expect(
      await setup(vi.fn<RequestPathApproval>(), {
        pathGrants: { home: P, ownSharedDir: null, sharedZone: { dir: "/h/.sponge/shared", userSkillsDir: "/h/.sponge/shared/skills" }, readGrants: [], degraded: true, outsideAskable: true, bypass: null, tempZones: [] },
      }).check("echo > /o/y"),
    ).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.degraded, rule: "outside" });
  });

  it("T-1929 C5 답 없음(unanswered)은 거부와 같이 막고 문구만 다르다", async () => {
    const result = await setup(async () => ({ granted: false, reason: "unanswered" })).check("echo > /o/y");
    expect(result).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.unanswered, rule: "outside", approval: "unanswered" });
    expect(APPROVAL_DENY_REASON.unanswered).not.toBe(APPROVAL_DENY_REASON.denied);
  });

  it("T-B70 숨긴 경로는 묻지 않는다 — 커널에 맡긴다(수용한 한계)", async () => {
    const approval = vi.fn<RequestPathApproval>();
    const { check } = setup(approval);
    expect(await check(`python3 -c "open('/'+'tmp/x','w')"`)).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-02 집 안 명령은 경로 승인을 묻지 않는다", async () => {
    const approval = vi.fn<RequestPathApproval>();
    expect(await setup(approval).check(`echo hi > ${P}/a.txt`)).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });
});

/** 명세 PM-17 — 세션이 밖을 승인 대상으로 삼지 않으면(`outsideAskable: false`) 게이트는 묻지 않고 거부한다. */
describe("BashPermissionGate — PM-17 outsideAskable", () => {
  const closed = { home: P, ownSharedDir: null, sharedZone: { dir: "/h/.sponge/shared", userSkillsDir: "/h/.sponge/shared/skills" }, readGrants: [], degraded: false, outsideAskable: false, bypass: null, tempZones: [] } as const;

  it("PM-17 outsideAskable:false 세션은 밖 경로(읽기·쓰기)를 묻지 않고 제3자 전용 사유로 거부한다", async () => {
    for (const command of ["cat /o/x", "echo hi > /o/y"]) {
      const approval = vi.fn<RequestPathApproval>();
      const { check } = setup(approval, { pathGrants: closed });
      expect(await check(command)).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-outside" });
      expect(approval).not.toHaveBeenCalled();
    }
  });

  it("PM-17 outsideAskable:false여도 집 안 명령은 그대로 허용", async () => {
    const approval = vi.fn<RequestPathApproval>();
    expect(await setup(approval, { pathGrants: closed }).check(`cat ${P}/a.txt`)).toEqual({
      verdict: "allow",
    });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-17 봉인 hard는 세션과 무관하게 기존 사유를 유지한다", async () => {
    const { check } = setup(vi.fn<RequestPathApproval>(), { pathGrants: closed });
    expect(await check("cat /h/.sponge/sessions.json")).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.hard, rule: "read-denied" });
  });

});

/** 가이드 폴더(명세 PM-21) — 해석기가 낸 스펙으로 셸 게이트가 파일 도구와 같은 결과를 내는지 본다. */
describe("BashPermissionGate — 가이드 폴더 (PM-21)", () => {
  let f: GuideBoundaryFixture;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
  });
  afterEach(() => f.cleanup());

  function guideSetup(options: Parameters<GuideBoundaryFixture["boundary"]>[0] = {}) {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const gate = new BashPermissionGate({ homeDir: f.homeDir });
    const boundary = f.boundary(options);
    const ctx: ChannelContext = {
      channelId: "c",
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: options.trust !== "third-party",
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: approval,
    };
    return { check: (command: string) => gate.checkTool(tool, { command }, ctx), approval };
  }

  it("PM-21 P2 소유자 세션 — cat 가이드 문서는 승인 없이 허용된다", async () => {
    const { check, approval } = guideSetup();
    expect(await check(`cat ${f.doc}`)).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-21 P4 소유자 세션 — 가이드를 지우거나 덮어쓰는 명령은 묻지 않고 거부된다", async () => {
    const { check, approval } = guideSetup();
    for (const [command, named] of [
      [`rm ${f.doc}`, f.doc],
      [`echo x > ${f.doc}`, f.doc],
      [`echo x >> ${f.doc}`, f.doc],
      [`touch ${f.guideDir}/new.md`, `${f.guideDir}/new.md`],
    ]) {
      expect(await check(command!), command).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.hard + refusedPath(named!), rule: "write-carved-out" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-21 PM-14 P5 bypass 세션에서도 같은 명령이 거부된다", async () => {
    const { check, approval } = guideSetup({ bypassOn: true });
    for (const command of [`rm ${f.doc}`, `echo x > ${f.doc}`]) {
      expect(await check(command), command).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.hard + refusedPath(f.doc), rule: "write-carved-out" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-21 P6 제3자 세션의 스펙 — cat 가이드 문서는 묻지 않고 거부된다", async () => {
    const { check, approval } = guideSetup({ trust: "third-party" });
    expect((await check(`cat ${f.doc}`)).verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-21 T-293 이어 붙인 읽기 명령도 가이드는 승인 없이 허용된다", async () => {
    const { check, approval } = guideSetup();
    for (const command of [
      `tail -n 5 ${f.doc}; wc -l ${f.doc}`,
      `cat ${f.doc} | head`,
      `ls ${f.guideDir} && cat ${f.doc}`,
      `cat ${f.doc} | grep 게이트 | wc -l`,
    ]) {
      expect(await check(command), command).toEqual({ verdict: "allow" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-21 T-293 이어 붙인 명령에 쓰기가 섞이면 가이드는 묻지 않고 거부된다", async () => {
    const { check, approval } = guideSetup();
    for (const command of [
      `cat ${f.doc}; rm ${f.doc}`,
      `cat ${f.doc} | tee ${f.doc}`,
      `cat ${f.doc} && echo x > ${f.doc}`,
      `cat ${f.doc} || rm ${f.doc}`,
      `cat ${f.doc}\nrm ${f.doc}`,
      `cat ${f.doc} | head; ls 2>${f.doc}`,
    ]) {
      expect(await check(command), JSON.stringify(command)).toMatchObject({ verdict: "deny", rule: "write-carved-out" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-21 T-299 쓰기 옵션이 붙은 find 는 가이드에서 묻지 않고 거부된다", async () => {
    const { check, approval } = guideSetup();
    for (const command of [
      `find ${f.guideDir} -delete`,
      `find ${f.guideDir} -name '*.md' -delete`,
      `find ${f.guideDir} -exec rm {} +`,
      `find ${f.guideDir} -DELETE`,
      `find ${f.guideDir} '-delete'`,
      `ls ${f.guideDir}; find ${f.guideDir} -delete`,
      `find ${f.guideDir} -fprint ${f.doc}`,
    ]) {
      expect(await check(command), command).toMatchObject({ verdict: "deny", rule: "write-carved-out" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-21 PM-14 T-299 bypass 세션에서도 쓰기 옵션이 붙은 find 는 거부된다", async () => {
    const { check, approval } = guideSetup({ bypassOn: true });
    for (const command of [`find ${f.guideDir} -delete`, `find ${f.guideDir} -exec rm {} +`]) {
      expect(await check(command), command).toMatchObject({ verdict: "deny", rule: "write-carved-out" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-21 T-299 평범한 find 는 가이드에서 승인 없이 허용된다", async () => {
    const { check, approval } = guideSetup();
    for (const command of [
      `find ${f.guideDir} -name '*.md'`,
      `find ${f.guideDir} -type f -print`,
      `find ${f.guideDir} -name '*.md' | head`,
      `ls ${f.guideDir}; find ${f.guideDir} -type f`,
    ]) {
      expect(await check(command), command).toEqual({ verdict: "allow" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-06 T-2275 S2 봉인 파일을 가리키는 링크는 readlink 로도 묻지 않고 거부된다", async () => {
    const sealed = path.join(f.homeDir, ".sponge", "sessions.json");
    writeFileSync(sealed, "{}\n");
    const link = path.join(f.projectDir, "sealed-link");
    symlinkSync(sealed, link);
    const { check, approval } = guideSetup();
    for (const command of [`cat ${link}`, `readlink ${link}`]) {
      expect((await check(command)).verdict, command).toBe("deny");
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-21 T-2275 D1 소유자 세션 — readlink 는 가이드에서 승인 없이 허용된다", async () => {
    const { check, approval } = guideSetup();
    for (const command of [`readlink ${f.doc}`, `readlink -f ${f.doc}`, `readlink ${f.doc}; ls ${f.guideDir}`]) {
      expect(await check(command), command).toEqual({ verdict: "allow" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it.each([false, true])("PM-21 T-2275 D2 쓰기가 섞인 readlink 는 가이드에서 묻지 않고 거부된다 (bypass %s)", async (bypassOn) => {
    const { check, approval } = guideSetup({ bypassOn });
    for (const command of [
      `readlink ${f.doc} > ${f.doc}`,
      `readlink ${f.doc} | tee ${f.doc}`,
      `readlink ${f.doc}; rm ${f.doc}`,
    ]) {
      expect(await check(command), command).toMatchObject({ verdict: "deny", rule: "write-carved-out" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-21 T-2275 D3 제3자 세션 — readlink 로도 가이드는 묻지 않고 거부된다", async () => {
    const { check, approval } = guideSetup({ trust: "third-party" });
    expect((await check(`readlink ${f.doc}`)).verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-17 T-293 제3자 세션 — 이어 붙인 읽기로도 가이드는 묻지 않고 거부된다", async () => {
    const { check, approval } = guideSetup({ trust: "third-party" });
    expect((await check(`cat ${f.doc} | head`)).verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-05 T-293 이어 붙인 읽기의 밖 파일은 읽기로 묻는다 — 가이드는 묻지 않는다", async () => {
    const { check, approval } = guideSetup();
    expect((await check(`cat ${f.doc}; cat ${f.outsideFile} | head`)).verdict).toBe("allow");
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]![0].accesses).toEqual([{ path: f.outsideFile, mode: "read" }]);
  });

  it("PM-05 P7 가이드가 아닌 밖 파일은 파일 도구와 같은 형태로 묻는다 — 읽기 1회", async () => {
    const { check, approval } = guideSetup();
    expect((await check(`cat ${f.outsideFile}`)).verdict).toBe("allow");
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]![0].accesses).toEqual([{ path: f.outsideFile, mode: "read" }]);
  });

  // T-1909 G-1·G-2 — TC-HARN-11 ② 에서 cc-haiku 가 가이드를 이 명령으로 읽자 범위 패턴이 밖 경로로 읽혀 쓰기 승인 창이 떴다.
  it("PM-21 T-1909 awk 범위 패턴으로 가이드를 읽어도 승인 창이 없다", async () => {
    const { check, approval } = guideSetup();
    for (const command of [
      "awk '/^## 관리 명령/,/^## 상시/' 03-gateway.md",
      "awk '/^## a/' 03-gateway.md | head",
    ]) {
      expect(await check(command), command).toEqual({ verdict: "allow" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  // T-1909 G-3 — 프로그램 낱말만 빠진다: 밖 파일 피연산자는 바뀌기 전과 같은 모양(쓰기 추정)으로 묻는다(PM-08).
  it("PM-05 T-1909 awk 의 밖 파일 피연산자는 여전히 묻는다 — 대상은 정규식이 아니라 그 파일", async () => {
    const { check, approval } = guideSetup();
    expect((await check(`awk '/^## a/,/^## b/' ${f.outsideFile}`)).verdict).toBe("allow");
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]![0].accesses).toEqual([{ path: f.outsideFile, mode: "write", basis: "presumed" }]);
  });
});

/**
 * 번들 스킬 폴더(명세 PM-22) — `path-boundary-ask.test.ts`의 같은 이름 묶음과 같은 픽스처·같은 경로로,
 * 셸 게이트가 파일 도구와 같은 결과를 내는지 본다(PM-05).
 */
describe("BashPermissionGate — 번들 스킬 폴더 (PM-22)", () => {
  let f: GuideBoundaryFixture;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
  });
  afterEach(() => f.cleanup());

  const TRUSTS = ["live-owner", "deferred-owner", "third-party"] as const;

  function bundleSetup(options: Parameters<GuideBoundaryFixture["boundary"]>[0] = {}) {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const gate = new BashPermissionGate({ homeDir: f.homeDir });
    const boundary = f.boundary({ ...options, bundledSkillsDir: f.bundledSkillsDir });
    const ctx: ChannelContext = {
      channelId: "c",
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: options.trust !== "third-party",
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: approval,
    };
    return { check: (command: string) => gate.checkTool(tool, { command }, ctx), approval };
  }

  it("PM-22 B1 세 세션 모두 — 번들 스킬을 읽는 명령은 승인 없이 허용된다", async () => {
    for (const trust of TRUSTS) {
      const { check, approval } = bundleSetup({ trust });
      for (const command of [`cat ${f.skillMd}`, `ls ${f.bundledSkillsDir}`, `cat ${f.skillScript}`]) {
        expect(await check(command), `${trust} ${command}`).toEqual({ verdict: "allow" });
      }
      expect(approval, trust).not.toHaveBeenCalled();
    }
  });

  it("PM-22 PM-14 B2 세 세션 + bypass — 번들 스킬을 지우거나 덮어쓰는 명령은 묻지 않고 거부된다", async () => {
    const cases = [...TRUSTS.map((trust) => ({ trust })), { trust: "live-owner" as const, bypassOn: true }];
    for (const options of cases) {
      const { check, approval } = bundleSetup(options);
      const label = JSON.stringify(options);
      for (const command of [
        `rm ${f.skillMd}`,
        `echo x > ${f.skillMd}`,
        `mv ${f.skillMd} ${f.skillMd}.bak`,
        `rm -rf ${f.bundledSkillsDir}`,
      ]) {
        expect((await check(command)).verdict, `${label} ${command}`).toBe("deny");
      }
      expect(approval, label).not.toHaveBeenCalled();
    }
  });

  it("PM-22 T-293 세 세션 모두 — 이어 붙인 읽기 명령도 번들 스킬은 승인 없이 허용된다", async () => {
    for (const trust of TRUSTS) {
      const { check, approval } = bundleSetup({ trust });
      for (const command of [`cat ${f.skillMd} | head -n 3`, `ls ${f.bundledSkillsDir}; cat ${f.skillScript}`]) {
        expect(await check(command), `${trust} ${command}`).toEqual({ verdict: "allow" });
      }
      expect(approval, trust).not.toHaveBeenCalled();
    }
  });

  it("PM-22 T-293 세 세션 + bypass — 이어 붙인 명령에 쓰기가 섞이면 번들 스킬은 묻지 않고 거부된다", async () => {
    const cases = [...TRUSTS.map((trust) => ({ trust })), { trust: "live-owner" as const, bypassOn: true }];
    for (const options of cases) {
      const { check, approval } = bundleSetup(options);
      const label = JSON.stringify(options);
      for (const command of [`cat ${f.skillMd}; rm ${f.skillMd}`, `cat ${f.skillMd} | tee ${f.skillMd}`, `cat ${f.skillMd}\nrm ${f.skillMd}`]) {
        expect((await check(command)).verdict, `${label} ${JSON.stringify(command)}`).toBe("deny");
      }
      expect(approval, label).not.toHaveBeenCalled();
    }
  });

  it("PM-22 PM-14 T-299 세 세션 + bypass — 쓰기 옵션이 붙은 find 는 번들 스킬에서 묻지 않고 거부된다", async () => {
    const cases = [...TRUSTS.map((trust) => ({ trust })), { trust: "live-owner" as const, bypassOn: true }];
    for (const options of cases) {
      const { check, approval } = bundleSetup(options);
      const label = JSON.stringify(options);
      for (const command of [
        `find ${f.bundledSkillsDir} -delete`,
        `find ${f.bundledSkillsDir} -exec rm {} +`,
        `find ${f.bundledSkillsDir} -execdir rm {} +`,
        `find ${f.bundledSkillsDir} -Delete`,
        `find ${f.bundledSkillsDir} -de"le"te`,
        `ls ${f.bundledSkillsDir} && find ${f.bundledSkillsDir} -delete`,
        `find ${f.bundledSkillsDir} -fprint ${f.skillMd}`,
      ]) {
        expect((await check(command)).verdict, `${label} ${command}`).toBe("deny");
      }
      expect(approval, label).not.toHaveBeenCalled();
    }
  });

  it("PM-22 T-299 세 세션 모두 — 평범한 find 는 번들 스킬에서 승인 없이 허용된다", async () => {
    for (const trust of TRUSTS) {
      const { check, approval } = bundleSetup({ trust });
      for (const command of [`find ${f.bundledSkillsDir} -name '*.md'`, `find ${f.bundledSkillsDir} -type f | head`]) {
        expect(await check(command), `${trust} ${command}`).toEqual({ verdict: "allow" });
      }
      expect(approval, trust).not.toHaveBeenCalled();
    }
  });

  it("PM-22 PM-05 B3 번들 폴더의 형제는 파일 도구와 같은 형태로 묻는다 — 읽기 1회", async () => {
    const { check, approval } = bundleSetup();
    expect((await check(`cat ${f.installSibling}`)).verdict).toBe("allow");
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]![0].accesses).toEqual([{ path: f.installSibling, mode: "read" }]);
  });
});

/**
 * 치명 경로를 셸로 옮기는 명령 — 실제 도구 경로(명세 PM-14, 결정 E).
 *
 * 운영에서 `bash` 호출은 실행기(`executeToolCall`)의 정책 엔진을 먼저 지나고, 그 뒤 도구 안에서 이 게이트가 돈다
 * (`persistent-registry.ts`). 그 순서를 도구 본체 fake 로 재현한다 — 엔진·게이트·경계 스펙은 실물이다.
 * 엔진이 거부하면 게이트에 닿지 않으므로 승인 요청도, 명령 실행도 없다.
 */
describe("BashPermissionGate — 치명 경로를 옮기는 명령은 게이트에 닿기 전에 거부된다 (PM-14)", () => {
  let f: GuideBoundaryFixture;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
  });
  afterEach(() => f.cleanup());

  function toolPath(options: { bypassOn: boolean }) {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const body = vi.fn();
    const gate = new BashPermissionGate({ homeDir: f.homeDir });
    const boundary = f.boundary(options);
    const engine = new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      injectionWritePolicy: new InjectionWritePolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, f.homeDir),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
    });
    const attempt: AttemptInput = {
      runId: "run-1",
      sessionId: "s",
      attempt: 1,
      provider: "anthropic",
      model: "m",
      history: [], turn: "",
      sessionKey: normalizeStoreSessionKey(f.sessionKey),
      abortSignal: new AbortController().signal,
      workingDir: f.projectDir,
      isOwner: true,
      sessionTrust: { reach: "owner-only", trust: "live-owner" },
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: approval,
    };
    const registry: ToolRegistry = {
      listTools: listKnownTools,
      executeTool: async (name, toolInput) => {
        const verdict = await gate.checkTool(defineTool(name, "", Type.Unknown(), TEST_TOOL_SECURITY), toolInput as BashGateInput, {
          channelId: "c",
          channelType: "cli",
          sessionKey: f.sessionKey,
          isOwner: true,
          workspaceRoot: f.projectDir,
          sandbox: boundary.spec,
          pathGrants: boundary.grants,
          requestPathApproval: approval,
        });
        if (verdict.verdict === "deny") return `[DENIED by permission mode: ${verdict.reason}]`;
        body();
        return "ok";
      },
    };
    const run = async (command: string) =>
      String(
        (await executeToolCall({ id: "t1", name: "bash", input: { command } }, attempt, new AbortController().signal, {
          model: "m",
          toolPolicy: engine,
          toolRegistry: registry,
        })).value,
      );
    return { run, approval, body, bypassed: boundary.grants.bypass !== null };
  }

  it("PM-14 GT-01 bypass 없는 소유자 세션 — 승인 요청 0회, 거부, 명령은 실행되지 않는다", async () => {
    const { run, approval, body } = toolPath({ bypassOn: false });
    const result = await run(`mv ~/Documents ${f.tmp}/moved-out`);
    expect(result).toContain("[DENIED by tool policy:");
    expect(result).toContain("cannot be deleted or moved away");
    expect(approval).not.toHaveBeenCalled();
    expect(body).not.toHaveBeenCalled();
  });

  it("GT-01 대조 — 같은 조립에서 치명 경로가 아닌 원본은 게이트에 닿아 승인을 묻는다", async () => {
    const { run, approval, body } = toolPath({ bypassOn: false });
    expect(await run(`mv ~/Documents/a.txt ${f.tmp}/moved-out`)).toBe("ok");
    expect(approval).toHaveBeenCalledTimes(1);
    expect(body).toHaveBeenCalledTimes(1);
  });

  it("PM-14 GT-02 bypass 를 켠 세션에서도 같다 — 승인 요청 0회, 거부, 실행 0회", async () => {
    const { run, approval, body, bypassed } = toolPath({ bypassOn: true });
    expect(bypassed).toBe(true);
    const result = await run(`mv ~/Documents ${f.tmp}/moved-out`);
    expect(result).toContain("[DENIED by tool policy:");
    expect(result).toContain("cannot be deleted or moved away");
    expect(approval).not.toHaveBeenCalled();
    expect(body).not.toHaveBeenCalled();
  });

  it("GT-02 대조 — bypass 세션에서 치명 경로가 아닌 원본은 묻지 않고 실행된다", async () => {
    const { run, approval, body } = toolPath({ bypassOn: true });
    expect(await run(`mv ~/Documents/a.txt ${f.tmp}/moved-out`)).toBe("ok");
    expect(approval).not.toHaveBeenCalled();
    expect(body).toHaveBeenCalledTimes(1);
  });
});

/**
 * 공용 구역(명세 PM-18·PM-19) — `path-boundary-policy.test.ts`의 같은 이름 묶음과 같은 픽스처·같은 표로,
 * 셸 관문이 파일 도구 관문과 같은 결과를 내는지 본다(C-30).
 */
describe("BashPermissionGate — 공용 구역 (PM-18·PM-19)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  function zoneSetup(options: Parameters<SharedZoneFixture["boundary"]>[0] | "no-view" = {}) {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const logger = new InMemoryStructuredLogger();
    const gate = new BashPermissionGate({ homeDir: f.homeDir, logger });
    const boundary = f.boundary(options === "no-view" ? {} : options);
    const ctx: ChannelContext = {
      channelId: "c",
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: options === "no-view" || options.trust !== "third-party",
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      ...(options === "no-view" ? {} : { pathGrants: boundary.grants }),
      requestPathApproval: approval,
    };
    const hardRule = (): unknown =>
      logger.snapshot().filter((entry) => entry.event === "bash.permission.hard_denied")[0]?.["rule"];
    return { check: (command: string) => gate.checkTool(tool, { command }, ctx), approval, hardRule, boundary, logger };
  }

  it("PM-18 PM-19 C-30 판정 표의 모든 행 — 파일 도구 관문과 같은 등급·규칙이고 승인 요청이 한 번도 없다 (R-10)", async () => {
    for (const row of sharedZoneRows(f)) {
      const { check, approval, hardRule, boundary, logger } = zoneSetup({ trust: row.trust });
      const label = `${row.label} ${row.trust} ${row.mode} ${path.relative(f.dataDir, row.path)}`;
      expect(decidePathTier({ path: row.path, mode: row.mode }, boundary.spec, boundary.grants), label).toEqual(row.expected);
      const result = await check(row.mode === "read" ? `cat ${row.path}` : `touch ${row.path}`);
      if (row.expected.tier === "free") {
        expect(result, label).toEqual({ verdict: "allow" });
      } else {
        // 사유는 규칙이 정한다 — 파일 도구 관문과 같은 함수(T-096 E-02·E-03).
        expect(result, label).toEqual({ verdict: "deny", reason: hardDenyReason(row.expected.rule, boundary.grants, path.resolve(row.path)), rule: row.expected.rule });
        expect(hardRule(), label).toBe(row.expected.rule);
        expect(JSON.stringify(logger.snapshot()), label).not.toContain(f.tmp);
      }
      expect(approval, label).not.toHaveBeenCalled();
    }
  });

  it("PM-06 PM-14 C-81 데이터 폴더 자신을 겨눈 명령은 bypass 세션에서도 묻지 않고 거부된다 (R-25)", async () => {
    for (const options of [{}, { bypassOn: true }, { trust: "third-party" as const }]) {
      const { check, approval, hardRule } = zoneSetup(options);
      // The owner's reason names the folder as written (trailing slash dropped by resolve); the third party's does not.
      const reason = "trust" in options ? APPROVAL_DENY_REASON.hard : APPROVAL_DENY_REASON.hard + refusedPath(f.dataDir);
      for (const command of [`ls ${f.dataDir}`, `stat ${f.dataDir}`, `cat ${f.dataDir}/`]) {
        expect(await check(command), `${JSON.stringify(options)} ${command}`).toEqual({ verdict: "deny", reason, rule: "read-denied" });
      }
      expect(hardRule()).toBe("read-denied");
      expect(approval).not.toHaveBeenCalled();
    }
  });

  it("PM-19 C-31 E-02 E-03 E-04 다른 프로젝트의 공유 폴더·사용자 스킬을 겨눈 쓰기 명령은 묻지 않고 거부된다 — bypass에서도, 갈래별 사유로", async () => {
    for (const options of [{}, { bypassOn: true }]) {
      const { check, approval } = zoneSetup(options);
      const commands = [
        // [command, rule sentence, the literal that was refused]
        [`echo x > ${f.otherShared}/a`, APPROVAL_DENY_REASON.sharedOtherWrite, `${f.otherShared}/a`],
        [`touch ${f.sharedDir}/top.md`, APPROVAL_DENY_REASON.sharedOtherWrite, `${f.sharedDir}/top.md`],
        [`cp ${f.projectDir}/a ${f.userSkillsDir}/`, APPROVAL_DENY_REASON.userSkillsWrite, f.userSkillsDir],
        [`echo x >> ${f.userSkillMd}`, APPROVAL_DENY_REASON.userSkillsWrite, f.userSkillMd],
        [`mv ${f.ownShared}/a ${f.otherShared}/a`, APPROVAL_DENY_REASON.sharedOtherWrite, `${f.otherShared}/a`],
        [`rm -rf ${f.otherShared}`, APPROVAL_DENY_REASON.sharedOtherWrite, f.otherShared],
        [`mkdir ${f.sharedDir}/other`, APPROVAL_DENY_REASON.sharedOtherWrite, `${f.sharedDir}/other`],
      ] as const;
      for (const [command, reason, named] of commands) {
        expect(await check(command), `${JSON.stringify(options)} ${command}`).toEqual({ verdict: "deny", reason: reason + refusedPath(named), rule: reason === APPROVAL_DENY_REASON.userSkillsWrite ? "write-user-skills" : "write-shared-other" });
      }
      expect(approval).not.toHaveBeenCalled();
    }
  });

  it("PM-16 PM-17 E-03 E-05 제3자 입력 세션 — 공용 구역 쓰기와 사용자 스킬 쓰기 모두 제3자 사유다 (T-111)", async () => {
    const { check, approval } = zoneSetup({ trust: "third-party" });
    expect(await check(`echo x > ${f.otherShared}/x`)).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-shared" });
    expect(await check(`echo x >> ${f.userSkillMd}`)).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-shared" });
    expect(approval).not.toHaveBeenCalled();
  });

  /** T-111 — 링크를 끝까지 따라간 봉인 선판정이 제3자 × 공용 구역의 새 규칙에서도 빠지지 않는다. */
  describe("T-111 집 안 링크 → 공용 구역 (봉인 선판정)", () => {
    const link = (target: string): string => {
      const l = path.join(f.projectDir, `l-${path.basename(target)}`);
      symlinkSync(target, l);
      return l;
    };

    it("PM-17 PM-18 GL-01 제3자 세션 — 공용 구역을 가리키는 집 안 링크 읽기는 묻지 않고 거부, 제3자 사유", async () => {
      const { check, approval, hardRule } = zoneSetup({ trust: "third-party" });
      expect(await check(`cat ${link(f.otherSharedFile)}`)).toEqual({
        verdict: "deny",
        reason: APPROVAL_DENY_REASON.thirdPartyOutside,
        rule: "third-party-shared",
      });
      expect(hardRule()).toBe("third-party-shared");
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-17 PM-18 PM-19 GL-02 제3자 세션 — 공용 구역 읽기·쓰기·지우기를 직접 적어도 같은 사유다", async () => {
      const { check, approval } = zoneSetup({ trust: "third-party" });
      for (const command of [`cat ${f.otherSharedFile}`, `echo y > ${f.ownShared}/out/a.md`, `rm ${f.userSkillMd}`]) {
        expect(await check(command), command).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-shared" });
      }
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-18 GL-03 소유자 세션 — 같은 링크 읽기는 묻지 않고 허용된다 (대조)", async () => {
      const { check, approval } = zoneSetup({ trust: "live-owner" });
      expect(await check(`cat ${link(f.otherSharedFile)}`)).toEqual({ verdict: "allow" });
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-17 GL-06 제3자 세션 — 일반 밖 파일을 직접 읽으면 third-party-outside 그대로다", async () => {
      const outside = path.join(f.homeDir, "notes.txt");
      writeFileSync(outside, "x");
      const { check, approval, hardRule } = zoneSetup({ trust: "third-party" });
      expect(await check(`cat ${outside}`)).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-outside" });
      expect(hardRule()).toBe("third-party-outside");
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-06 GL-04 제3자 세션 — 공용 구역 밖 봉인을 가리키는 링크는 read-denied 와 봉인 사유 그대로다", async () => {
      const { check, approval, hardRule } = zoneSetup({ trust: "third-party" });
      expect(await check(`cat ${link(f.stateFile)}`)).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.hard, rule: "read-denied" });
      expect(hardRule()).toBe("read-denied");
      expect(approval).not.toHaveBeenCalled();
    });
  });

  /**
   * T-135 — 집 안 링크가 밖 일반 파일을 가리키면, 링크 대상도 그 실경로를 직접 적은 것과 같은 판정을 받는다.
   * 읽기 추정 명령은 읽기, 쓰기 추정 명령은 쓰기 승인(D4 — 읽기 승인이면 승인해도 쓰기가 커널에 막힌다, PM-07).
   * 삭제·이동 대상은 링크 항목 자체에 작용하므로 대상 판정을 받지 않는다.
   */
  describe("T-135 집 안 링크 → 밖 일반 파일", () => {
    let outside: string;
    let n = 0;
    beforeEach(() => {
      outside = path.join(f.homeDir, "docs", "notes.txt");
      mkdirSync(path.dirname(outside), { recursive: true });
      writeFileSync(outside, "x");
    });
    /** 매번 새 링크 — 이름이 겹치지 않게. */
    const link = (target: string): string => {
      n += 1;
      const l = path.join(f.projectDir, `link-${n}`);
      symlinkSync(target, l);
      return l;
    };
    const real = (): string => realpathSync(outside);
    const accessesOf = (approval: ReturnType<typeof zoneSetup>["approval"]) =>
      approval.mock.calls.map((call) => call[0].accesses);

    it("PM-17 GL-05 제3자 세션 — 링크로 밖 파일을 읽어도 직접 읽기처럼 묻지 않고 거부, third-party-outside", async () => {
      const { check, approval, hardRule } = zoneSetup({ trust: "third-party" });
      const viaLink = await check(`cat ${link(outside)}`);
      expect(viaLink).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-outside" });
      expect(hardRule()).toBe("third-party-outside");
      expect(await check(`cat ${real()}`)).toEqual(viaLink);
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-17 GL-05b 제3자 세션 — 그 폴더의 영구 승인이 있어도 링크 읽기는 거부된다", async () => {
      const { check, approval, hardRule } = zoneSetup({
        trust: "third-party",
        permanentGrants: [{ path: path.dirname(outside), mode: "read" }],
      });
      expect(await check(`cat ${link(outside)}`)).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-outside" });
      expect(hardRule()).toBe("third-party-outside");
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-05 GL-07 소유자 세션 — 링크로 읽어도 직접 읽기와 같은 승인 요청이 실경로로 간다", async () => {
      const { check, approval } = zoneSetup({ trust: "live-owner" });
      approval.mockResolvedValue({ granted: false, reason: "denied" });
      const viaLink = await check(`cat ${link(outside)}`);
      const direct = await check(`cat ${real()}`);
      expect(viaLink.verdict).toBe("deny");
      expect(direct).toEqual(viaLink);
      expect(accessesOf(approval)).toEqual([[{ path: real(), mode: "read" }], [{ path: real(), mode: "read" }]]);

      approval.mockResolvedValue({ granted: true, scope: "once" });
      expect((await check(`cat ${link(outside)}`)).verdict).toBe("allow");
    });

    it("PM-05 PM-07 GL-08 쓰기 추정 명령이 링크 대상을 읽어도(cp) 직접 적은 것과 같이 실경로 쓰기 승인을 묻는다", async () => {
      const owner = zoneSetup({ trust: "live-owner" });
      owner.approval.mockResolvedValue({ granted: false, reason: "denied" });
      const dest = path.join(f.projectDir, "copy.txt");
      const viaLink = await owner.check(`cp ${link(outside)} ${dest}`);
      const direct = await owner.check(`cp ${real()} ${dest}`);
      expect(viaLink.verdict).toBe("deny");
      expect(direct).toEqual(viaLink);
      expect(accessesOf(owner.approval)).toEqual([[{ path: real(), mode: "write", basis: "presumed" }], [{ path: real(), mode: "write", basis: "presumed" }]]);

      const third = zoneSetup({ trust: "third-party" });
      expect(await third.check(`cp ${link(outside)} ${dest}`)).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-outside" });
      expect(third.approval).not.toHaveBeenCalled();
    });

    it("PM-05 PM-07 GL-14 링크를 거친 쓰기는 실경로 쓰기 승인을 묻고, 승인하면 그 실경로가 이번 명령에 열린다", async () => {
      const { check, approval } = zoneSetup({ trust: "live-owner" });
      approval.mockResolvedValue({ granted: false, reason: "denied" });
      const viaLink = await check(`echo x > ${link(outside)}`);
      const direct = await check(`echo x > ${real()}`);
      expect(viaLink.verdict).toBe("deny");
      expect(direct).toEqual(viaLink);
      expect(accessesOf(approval)).toEqual([[{ path: real(), mode: "write" }], [{ path: real(), mode: "write" }]]);

      approval.mockResolvedValue({ granted: true, scope: "once" });
      const granted = await check(`echo x > ${link(outside)}`);
      expect(granted).toEqual({ verdict: "allow", oneShotWritePaths: [real()] });
    });

    it("PM-17 GL-14b 제3자 세션 — 링크를 거친 쓰기도 직접 쓰기처럼 거부된다", async () => {
      const { check, approval } = zoneSetup({ trust: "third-party" });
      const viaLink = await check(`echo x > ${link(outside)}`);
      expect(viaLink).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.thirdPartyOutside, rule: "third-party-outside" });
      expect(await check(`echo x > ${real()}`)).toEqual(viaLink);
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-07 GL-09 링크 항목 자체를 지우거나 옮기는 명령은 대상 판정을 받지 않는다", async () => {
      const { check, approval } = zoneSetup({ trust: "live-owner" });
      expect(await check(`rm ${link(outside)}`)).toEqual({ verdict: "allow" });
      expect(await check(`mv ${link(outside)} ${path.join(f.projectDir, "moved")}`)).toEqual({ verdict: "allow" });
      expect(approval).not.toHaveBeenCalled();
    });

    // T-631 사용자 결정 11-05(안 A): 새로 알아본 삭제 꼴도 GL-09 를 받고, 링크를 따라 덮어쓰는 shred 만 대상 판정을 받는다.
    it("PM-07 GL-09b 중괄호·치환·따옴표 안 명령의 rm 도 링크 항목 삭제라 대상 판정을 받지 않는다", async () => {
      const { check, approval } = zoneSetup({ trust: "live-owner" });
      for (const command of [`{ rm ${link(outside)}; }`, `echo $(rm ${link(outside)})`, `bash -c "rm ${link(outside)}"`]) {
        expect(await check(command), command).toEqual({ verdict: "allow" });
      }
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-05 PM-07 GL-09c shred 는 링크를 따라 대상에 쓰므로 직접 적은 것과 같이 실경로 쓰기 승인을 묻는다", async () => {
      const { check, approval } = zoneSetup({ trust: "live-owner" });
      approval.mockResolvedValue({ granted: false, reason: "denied" });
      for (const command of [`shred -u ${link(outside)}`, `{ shred ${link(outside)}; }`]) {
        expect((await check(command)).verdict, command).toBe("deny");
      }
      expect(accessesOf(approval)).toEqual([[{ path: real(), mode: "write" }], [{ path: real(), mode: "write" }]]);
    });

    // T-1584 (Checkpoint A 수정 ①, 사용자 2026-11-26): 공유 명령 해석으로 감싼 rm(`then rm`·`nohup rm`)도 삭제 피연산자로
    // 읽힌다. 하지만 링크 항목 면제(GL-09)는 지금 접두 셋만 받고, 링크 대상의 명시적 쓰기는 링크를 따라가는 피연산자뿐이다 —
    // 감싼 rm 의 링크 대상은 전처럼 추정 쓰기로 남아 영구 쓰기 승인을 내지 않는다.
    describe("감싼 rm 의 링크 대상 (T-1584)", () => {
      const WRAPPED = (l: string) => [`if true; then rm ${l}; fi`, `nohup rm ${l}`];

      it("PM-07 PM-08 L1 L2 승인 없음 — 링크 대상은 추정 쓰기로 묻는다(명시적 쓰기 아님)", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        approval.mockResolvedValue({ granted: false, reason: "denied" });
        for (const command of WRAPPED(link(outside))) expect((await check(command)).verdict, command).toBe("deny");
        expect(accessesOf(approval)).toEqual([
          [{ path: real(), mode: "write", basis: "presumed" }],
          [{ path: real(), mode: "write", basis: "presumed" }],
        ]);
      });

      it("PM-07 PM-09 L1 대상 폴더 읽기 승인 — 추정 쓰기라 묻지 않고 돈다(쓰면 커널이 막는다)", async () => {
        const { check, approval } = zoneSetup({
          trust: "live-owner",
          permanentGrants: [{ path: path.dirname(outside), mode: "read" }],
        });
        for (const command of WRAPPED(link(outside))) expect((await check(command)).verdict, command).toBe("allow");
        expect(approval).not.toHaveBeenCalled();
      });

      it("PM-07 L1 승인 창구 없음 — 묻지 못하는 추정 쓰기는 거부된다(전과 같다)", async () => {
        const gate = new BashPermissionGate({ homeDir: f.homeDir, logger: new InMemoryStructuredLogger() });
        const boundary = f.boundary({ trust: "live-owner" });
        const noChannel: ChannelContext = {
          channelId: "c",
          channelType: "cli",
          sessionKey: f.sessionKey,
          isOwner: true,
          workspaceRoot: f.projectDir,
          sandbox: boundary.spec,
          pathGrants: boundary.grants,
        };
        for (const command of WRAPPED(link(outside))) {
          const viaGate = await gate.checkTool(tool, { command }, noChannel);
          expect(viaGate.verdict, command).toBe("deny");
          expect(viaGate, command).toEqual(await gate.checkTool(tool, { command: `cp ${link(outside)} /dev/null` }, noChannel));
        }
      });

      it("PM-09 L3 감싼 rm 이 집 밖 파일을 직접 지우면 맨 rm 과 같이 명시적 쓰기를 묻는다", async () => {
        const { check, approval } = zoneSetup({
          trust: "live-owner",
          permanentGrants: [{ path: path.dirname(outside), mode: "read" }],
        });
        approval.mockResolvedValue({ granted: false, reason: "denied" });
        expect((await check(`rm ${real()}`)).verdict).toBe("deny");
        expect((await check(`nohup rm ${real()}`)).verdict).toBe("deny");
        const [bare, wrapped] = accessesOf(approval);
        expect(wrapped).toEqual(bare);
        expect(bare!.every((access) => access.basis !== "presumed")).toBe(true);
      });
    });

    // T-697 사용자 결정 11-05: 끝 `/` 가 붙은 삭제·이동 피연산자는 커널이 링크를 따라 대상 폴더에 작용한다
    // (macOS 실측: `rm -r l/` 는 링크를 두고 대상 폴더를 지웠고 `mv l/ d` 는 대상 폴더를 옮겼다) — shred 와 같은 갈래.
    describe("끝 `/` 삭제·이동 피연산자 (T-697)", () => {
      const realDir = (): string => realpathSync(path.dirname(outside));
      const dirLink = (): string => link(path.dirname(outside));

      it("PM-05 PM-07 GL-09d 끝 `/` 삭제는 대상 폴더를 직접 적은 삭제와 같은 승인을 묻는다", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        approval.mockResolvedValue({ granted: false, reason: "denied" });
        const direct = await check(`rm -r ${realDir()}`);
        expect(direct.verdict).toBe("deny");
        for (const command of [`rm -r ${dirLink()}/`, `rm -rf ${dirLink()}//`, `rmdir ${dirLink()}/`]) {
          expect(await check(command), command).toEqual(direct);
        }
        const accesses = accessesOf(approval);
        expect(accesses).toHaveLength(4);
        for (const access of accesses) expect(access).toEqual(accesses[0]);
        expect(accesses[0]).toEqual([{ path: realDir(), mode: "write" }]);
      });

      it("PM-05 PM-07 GL-09e 끝 `/` 이동은 대상 폴더 실경로 승인을 묻는다", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        approval.mockResolvedValue({ granted: false, reason: "denied" });
        expect((await check(`mv ${dirLink()}/ ${path.join(f.projectDir, "moved")}`)).verdict).toBe("deny");
        expect(accessesOf(approval).flat()).toContainEqual({ path: realDir(), mode: "write" });
      });

      it("PM-07 GL-09f 승인하면 대상 폴더 실경로가 이번 명령에 열린다", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        approval.mockResolvedValue({ granted: true, scope: "once" });
        const granted = await check(`rm -r ${dirLink()}/`);
        expect(granted.verdict).toBe("allow");
        expect(granted).toMatchObject({ oneShotWritePaths: expect.arrayContaining([realDir()]) });
      });

      it("PM-07 GL-09g GL-09h 같은 링크의 항목 삭제가 옆에 있어도 대상 판정이 지워지지 않는다", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        approval.mockResolvedValue({ granted: false, reason: "denied" });
        const dir = dirLink();
        expect((await check(`rm ${dir}; rm -r ${dir}/`)).verdict).toBe("deny");
        const file = link(outside);
        expect((await check(`rm ${file} && shred ${file}`)).verdict).toBe("deny");
        expect(accessesOf(approval)).toEqual([[{ path: realDir(), mode: "write" }], [{ path: real(), mode: "write" }]]);
      });

      it("PM-07 GL-09i 동사와 무관하다 — trash 도 끝 `/` 면 대상 판정(묻는 쪽 과대 판정)", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        approval.mockResolvedValue({ granted: false, reason: "denied" });
        expect((await check(`trash ${dirLink()}/`)).verdict).toBe("deny");
        expect(accessesOf(approval)).toEqual([[{ path: realDir(), mode: "write" }]]);
      });

      // T-1109 (user decision 1): the `bash -c` form is program text, no longer read — its outside write meets the
      // kernel write allowlist instead of an approval window.
      it("PM-07 GL-09j 중괄호 안의 끝 `/` 삭제도 대상 판정을 받는다 — bash -c 안은 읽지 않는다 (T-1109)", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        approval.mockResolvedValue({ granted: false, reason: "denied" });
        expect((await check(`{ rm -r ${dirLink()}/; }`)).verdict).toBe("deny");
        expect(await check(`bash -c "rm -r ${dirLink()}/"`)).toEqual({ verdict: "allow" });
        expect(accessesOf(approval)).toEqual([[{ path: realDir(), mode: "write" }]]);
      });
    });

    // T-1593: `mv` 의 목적지가 폴더 링크면 옮긴 것이 링크 대상 폴더에 들어간다 — 끝 `/` 와 같은 대상 판정(PM-05).
    // 파일 링크·끊어진 링크·집 안 폴더 링크 목적지와 원본 링크(GL-09)는 지금 그대로다.
    describe("mv 목적지 폴더 링크 (T-1593)", () => {
      const realDir = (): string => realpathSync(path.dirname(outside));
      const dirLink = (): string => link(path.dirname(outside));
      const source = (): string => {
        const file = path.join(f.projectDir, "report.txt");
        writeFileSync(file, "x");
        return file;
      };

      it("PM-05 GL-16a 밖 폴더 링크 목적지는 링크 대상 실경로의 명시적 쓰기를 묻는다 — 끝 `/` 와 같은 요청", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        approval.mockResolvedValue({ granted: false, reason: "denied" });
        const src = source();
        expect((await check(`mv ${src} ${dirLink()}/`)).verdict).toBe("deny");
        for (const command of [`mv ${src} ${dirLink()}`, `nohup mv ${src} ${dirLink()}`, `mv -t ${dirLink()} ${src}`]) {
          expect((await check(command)).verdict, command).toBe("deny");
        }
        const [slash, ...rest] = accessesOf(approval);
        expect(slash).toEqual([{ path: realDir(), mode: "write" }]);
        expect(rest).toEqual([slash, slash, slash]);
      });

      it("PM-05 GL-16b cp 로 같은 링크에 넣어도 같은 실경로를 묻는다", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        approval.mockResolvedValue({ granted: false, reason: "denied" });
        const src = source();
        await check(`mv ${src} ${dirLink()}`);
        await check(`cp ${src} ${dirLink()}`);
        const [moved, copied] = accessesOf(approval).map((accesses) => accesses.map((access) => access.path));
        expect(moved).toEqual([realDir()]);
        expect(copied).toEqual(moved);
      });

      it("PM-07 GL-16c 승인하면 대상 폴더 실경로가 이번 명령에 열린다", async () => {
        const { check } = zoneSetup({ trust: "live-owner" });
        const granted = await check(`mv ${source()} ${dirLink()}`);
        expect(granted).toMatchObject({ verdict: "allow", oneShotWritePaths: expect.arrayContaining([realDir()]) });
      });

      it("PM-05 GL-16d 파일 링크·끊어진 링크·집 안 폴더 링크 목적지는 지금처럼 대상을 보지 않는다", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        const inside = path.join(f.projectDir, "inside-dir");
        mkdirSync(inside, { recursive: true });
        const src = source();
        for (const destination of [
          link(outside),
          link(path.join(f.homeDir, "missing", "gone")),
          link(inside),
        ]) {
          expect(await check(`mv ${src} ${destination}`), destination).toEqual({ verdict: "allow" });
        }
        expect(approval).not.toHaveBeenCalled();
      });

      it("PM-07 GL-16e 원본 폴더 링크는 그대로 링크 항목 이동이다(GL-09)", async () => {
        const { check, approval } = zoneSetup({ trust: "live-owner" });
        expect(await check(`mv ${dirLink()} ${path.join(f.projectDir, "moved-link")}`)).toEqual({ verdict: "allow" });
        expect(approval).not.toHaveBeenCalled();
      });
    });

    it("PM-05 GL-10 링크가 아니면 판정이 한 번 — 같은 경로의 요청이 두 번 들어가지 않는다", async () => {
      const { check, approval } = zoneSetup({ trust: "live-owner" });
      approval.mockResolvedValue({ granted: false, reason: "denied" });
      writeFileSync(path.join(f.projectDir, "plain.txt"), "x");
      expect(await check(`cat ${path.join(f.projectDir, "plain.txt")}`)).toEqual({ verdict: "allow" });
      await check(`cat ${real()}`);
      await check(`echo x > ${real()}`);
      expect(accessesOf(approval)).toEqual([[{ path: real(), mode: "read" }], [{ path: real(), mode: "write" }]]);
    });

    // T-2066: 전에는 링크 이름으로 판정돼 집 안 쓰기로 통과했다 — 직접 적은 대상과 같은 판정이 기대값이다.
    it("PM-04 PM-05 GL-11 끊어진 링크는 가리키는 곳으로 판정된다 — 집 밖의 없는 파일", async () => {
      const gone = path.join(f.homeDir, "missing", "gone.txt");
      const dangling = link(gone);
      const owner = zoneSetup({ trust: "live-owner" });
      owner.approval.mockResolvedValue({ granted: false, reason: "denied" });
      expect((await owner.check(`cat ${dangling}`)).verdict).toBe("deny");
      expect((await owner.check(`echo x > ${dangling}`)).verdict).toBe("deny");
      expect(accessesOf(owner.approval)).toEqual([[{ path: gone, mode: "read" }], [{ path: gone, mode: "write" }]]);
      const stranger = zoneSetup({ trust: "third-party" });
      expect((await stranger.check(`cat ${dangling}`)).verdict).toBe("deny");
      expect(stranger.approval).not.toHaveBeenCalled();
    });

    it("PM-07 GL-11b 끊어진 링크 자체를 지우고 옮기는 것은 대상을 보지 않는다 (T-2066)", async () => {
      const { check, approval } = zoneSetup({ trust: "live-owner" });
      const dangling = link(path.join(f.homeDir, "missing", "gone.txt"));
      for (const command of [`rm ${dangling}`, `unlink ${dangling}`, `mv ${dangling} ${path.join(f.projectDir, "moved")}`]) {
        expect(await check(command), command).toEqual({ verdict: "allow" });
      }
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-08 GL-12 실경로의 폴더에 승인이 있으면 링크 읽기도 묻지 않는다", async () => {
      const { check, approval } = zoneSetup({
        trust: "live-owner",
        sessionGrants: [{ path: path.dirname(real()), mode: "read" }],
      });
      expect(await check(`cat ${link(outside)}`)).toEqual({ verdict: "allow" });
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-14 PM-11 GL-15 bypass·예약 실행에서도 링크 결과가 직접 적은 결과와 같다", async () => {
      for (const options of [{ bypassOn: true }, { trust: "deferred-owner" as const }]) {
        const { check, approval } = zoneSetup(options);
        approval.mockResolvedValue({ granted: false, reason: "denied" });
        for (const command of ["cat", "echo x >"]) {
          const viaLink = await check(`${command} ${link(outside)}`);
          expect(await check(`${command} ${real()}`), `${JSON.stringify(options)} ${command}`).toEqual(viaLink);
        }
      }
    });

    it("PM-05 GL-16 밖에 둔 링크(→집 안)는 지금처럼 링크 항목 자리로 쓰기 승인을 묻는다", async () => {
      const inside = path.join(f.projectDir, "in.txt");
      writeFileSync(inside, "x");
      const outsideLink = path.join(f.homeDir, "docs", "to-inside");
      symlinkSync(inside, outsideLink);
      const { check, approval } = zoneSetup({ trust: "live-owner" });
      approval.mockResolvedValue({ granted: false, reason: "denied" });
      await check(`echo x > ${outsideLink}`);
      expect(accessesOf(approval)).toEqual([[{ path: outsideLink, mode: "write" }]]);
    });
  });

  it("PM-19 C-09 자기 공유 폴더를 만들고 쓰는 명령은 묻지 않고 허용된다 — 폴더가 아직 없어도", async () => {
    const { check, approval } = zoneSetup();
    for (const command of [`mkdir -p ${f.ownShared}/out`, `echo x > ${f.ownShared}/out/a.md`, `rm ${f.ownShared}/out/a.md`]) {
      expect(await check(command), command).toEqual({ verdict: "allow" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-19 PM-16 C-41 제3자 입력 세션의 경계에서는 자기 공유 폴더를 겨눈 명령도 묻지 않고 거부된다", async () => {
    const { check, approval } = zoneSetup({ trust: "third-party" });
    for (const command of [`touch ${f.ownShared}/x`, `cat ${f.ownShared}/x`, `ls ${f.sharedDir}`]) {
      expect((await check(command)).verdict, command).toBe("deny");
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-19 C-43 예약 실행의 경계 — 셸 명령이 자기 공유 폴더에 쓰는 것은 묻지 않고 통과하고, 다른 프로젝트의 폴더는 거부된다", async () => {
    // 관문에는 명령과 세션의 경계만 온다 (예전 `skill_run` 의 디스크 명령도 같은 관문을 탔다 — T-1179 에서 제거).
    const { check, approval, boundary } = zoneSetup({ trust: "deferred-owner" });
    expect(decidePathTier({ path: `${f.ownShared}/report.md`, mode: "write" }, boundary.spec, boundary.grants)).toEqual({
      tier: "free",
      rule: "shared-own",
    });
    expect(await check(`echo x > ${f.ownShared}/report.md`)).toEqual({ verdict: "allow" });
    // A scheduled run is not third-party input, so it is told the path too (T-074 D2).
    expect(await check(`echo x > ${f.otherShared}/x`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.sharedOtherWrite + refusedPath(`${f.otherShared}/x`),
      rule: "write-shared-other",
    });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-11 C-32 해석기의 뷰가 없는 조립(pathGrants 없음)에서는 판정 없이 거부한다 — 좁은 쪽 (대체 뷰 폐지)", async () => {
    const { check, approval } = zoneSetup("no-view");
    expect(await check(`touch ${f.ownShared}/x`)).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.noBoundary });
    expect(approval).not.toHaveBeenCalled();
  });
});
