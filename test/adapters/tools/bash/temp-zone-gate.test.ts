/**
 * bash 게이트와 임시 구역 (명세 PM-23·PM-05) — 쓰기 목록에 구역이 든 스펙이면 뷰에 구역 필드가 없어도
 * 구역 경로는 묻지 않고, 형제 경로는 파일 도구와 같은 승인 요청이 간다.
 */
import { describe, it, expect, vi } from "vitest";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const H = "/h";
const P = "/h/.sponge/projects/daily";
const Z = "/private/tmp";
const spec: SandboxSpec = makeSandboxSpec({
  writePaths: [P, Z],
  denyReadPaths: ["/h/.sponge", "/h/.ssh"],
  allowReadPaths: [P],
});
const tool = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

function setup(approval: RequestPathApproval) {
  const gate = new BashPermissionGate({ homeDir: H });
  // The view carries no zone field: only `spec.writePaths` can open the zone (design D1).
  const ctx: ChannelContext = {
    channelId: "c",
    channelType: "cli",
    sessionKey: "project:daily:cli",
    isOwner: true,
    workspaceRoot: P,
    sandbox: spec,
    pathGrants: { home: P, ownSharedDir: null, sharedZone: { dir: "/h/.sponge/shared", userSkillsDir: "/h/.sponge/shared/skills" }, readGrants: [], degraded: false, outsideAskable: true, bypass: null, tempZones: [] },
    requestPathApproval: approval,
  };
  return (command: string) => gate.checkTool(tool, { command }, ctx);
}

describe("BashPermissionGate — 임시 구역 (PM-23)", () => {
  it("PM-23 B-1 구역 아래 쓰기·읽기 명령은 승인 요청 없이 통과한다", async () => {
    const approval = vi.fn<RequestPathApproval>();
    const check = setup(approval);
    expect((await check(`echo hi > ${Z}/a.txt`)).verdict).toBe("allow");
    expect((await check(`cat ${Z}/a.txt`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-05 B-2 이름이 구역으로 시작하는 형제 경로 쓰기는 여전히 승인 요청이 간다", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ approved: false }) as never);
    const check = setup(approval);
    await check(`echo hi > ${Z}-sib/a.txt`);
    expect(approval).toHaveBeenCalledTimes(1);
  });

  it("PM-23 GT-5 앞에 온 리다이렉트 뒤의 tee 도 구역 안은 묻지 않고 형제 폴더는 묻는다 (T-2327)", async () => {
    const inside = vi.fn<RequestPathApproval>();
    expect((await setup(inside)(`> ${Z}/r env tee ${Z}/a.txt`)).verdict).toBe("allow");
    expect(inside).not.toHaveBeenCalled();
    const sibling = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
    await setup(sibling)(`> ${Z}/r env tee ${Z}-sib/a.txt`);
    expect(sibling).toHaveBeenCalledTimes(1);
  });
});
