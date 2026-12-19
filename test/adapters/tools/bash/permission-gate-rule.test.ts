/**
 * bash 게이트 거부에 경로 규칙(`rule`)이 실린다 — run 20261025_cron-check-bash-gate §5 CB-12·CB-13 (D2).
 * 거부 문장(`reason`)은 그대로다 — 규칙은 사전 점검이 읽는 구조일 뿐 모델에게 보이는 문장을 바꾸지 않는다.
 */
import { describe, it, expect, vi } from "vitest";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON, type RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { refusedPath } from "../../../helpers/refused-path.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
const H = "/h/u";
const D = `${H}/.sponge`;
const P = `${D}/projects/daily`;
const instruction = [`${P}/PROJECT.md`, `${P}/STRUCTURE.md`, `${P}/skills`];
const personal = [`${P}/memory.md`, `${P}/memory`];
const spec: SandboxSpec = makeSandboxSpec({
  writePaths: [P],
  denyWritePaths: [...personal, ...instruction],
  denyReadPaths: [D, `${H}/.ssh`],
  allowReadPaths: [P],
});
const view: PathGrantView = {
  home: P,
  ownSharedDir: null,
  sharedZone: { dir: `${D}/shared`, userSkillsDir: `${D}/shared/skills` },
  readGrants: [],
  degraded: false,
  outsideAskable: true,
  bypass: null,
  tempZones: [],
};
const cronView: PathGrantView = {
  ...view,
  carveOuts: { personalRead: [], instructionWrite: instruction, personalWrite: personal },
};

function ctx(overrides: Partial<ChannelContext> = {}): ChannelContext {
  return {
    channelId: "c",
    channelType: "cli",
    sessionKey: "project:daily:cron:job",
    isOwner: true,
    workspaceRoot: P,
    sandbox: spec,
    pathGrants: cronView,
    ...overrides,
  };
}

const gate = () => new BashPermissionGate({ homeDir: H });
const check = (command: string, c: ChannelContext) => gate().checkTool(tool, { command }, c);

describe("BashPermissionGate — 거부에 규칙 이름 (CB-12·CB-13)", () => {
  it("PM-25 CB-12 예약 문맥에서 PROJECT.md 쓰기 — rule write-instruction, 문장은 기존 그대로", async () => {
    const result = await check(`echo hi >> ${P}/PROJECT.md`, ctx());
    expect(result).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.instructionWrite + refusedPath(`${P}/PROJECT.md`),
      rule: "write-instruction",
    });
  });

  it("PM-15 CB-12b 예약 문맥에서 memory.md 쓰기 — rule write-personal, 문장은 개인층 쓰기 전용 (T-197 D3)", async () => {
    const result = await check(`echo hi >> ${P}/memory.md`, ctx());
    expect(result).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.personalWrite + refusedPath(`${P}/memory.md`),
      rule: "write-personal",
    });
  });

  it("CB-13 승인 함수 없는 문맥의 집 밖 쓰기 — no-surface 거부(기존 문장), rule outside", async () => {
    const result = await check("echo hi > /o/x", ctx());
    expect(result).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.unavailable, rule: "outside", approval: "unavailable" });
  });

  it("CB-13 승인 저장소 불능(degraded) — 기존 문장, rule outside", async () => {
    const approval = vi.fn<RequestPathApproval>();
    const result = await check(
      "echo hi > /o/x",
      ctx({ pathGrants: { ...cronView, degraded: true }, requestPathApproval: approval }),
    );
    expect(result).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.degraded, rule: "outside" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("CB-13 사용자 거부 — 기존 문장, rule outside", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
    const result = await check("echo hi > /o/x", ctx({ requestPathApproval: approval }));
    expect(result).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.denied, rule: "outside", approval: "denied" });
  });

  it("CB-13 승인 함수가 던짐 — 기존 문장, rule outside", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => {
      throw new Error("boom");
    });
    const result = await check("echo hi > /o/x", ctx({ requestPathApproval: approval }));
    expect(result).toEqual({
      verdict: "deny",
      reason: MODEL_COPY.deny.bashGate.approvalError,
      rule: "outside",
    });
  });

  it("CB-13 대조 — 등급 입력 없는 조립의 거부에는 rule 키가 없다", async () => {
    const result = await check("ls", { channelId: "c", channelType: "cli", sessionKey: "k", isOwner: false });
    expect(result).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.noBoundary });
    expect("rule" in result).toBe(false);
  });
});

describe("BashPermissionGate — 거부를 정한 승인 결과 칸 (T-1953 G1~G4)", () => {
  it("G1 사용자 거부 → approval denied", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
    const result = await check("echo hi > /o/x", ctx({ requestPathApproval: approval }));
    expect(result).toMatchObject({ verdict: "deny", reason: APPROVAL_DENY_REASON.denied, rule: "outside", approval: "denied" });
  });

  it("G2 답 없음 → approval unanswered", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "unanswered" }));
    const result = await check("echo hi > /o/x", ctx({ requestPathApproval: approval }));
    expect(result).toMatchObject({ verdict: "deny", reason: APPROVAL_DENY_REASON.unanswered, rule: "outside", approval: "unanswered" });
  });

  it("G3 승인 함수 없음 → approval unavailable", async () => {
    const result = await check("echo hi > /o/x", ctx());
    expect(result).toMatchObject({ verdict: "deny", reason: APPROVAL_DENY_REASON.unavailable, rule: "outside", approval: "unavailable" });
  });

  it("G4 승인 창을 거치지 않은 정책 거부 → approval 칸 없음", async () => {
    const approval = vi.fn<RequestPathApproval>();
    const result = await check(`echo hi >> ${P}/PROJECT.md`, ctx({ requestPathApproval: approval }));
    expect(result.verdict).toBe("deny");
    expect("approval" in result).toBe(false);
    expect(approval).not.toHaveBeenCalled();
  });
});
