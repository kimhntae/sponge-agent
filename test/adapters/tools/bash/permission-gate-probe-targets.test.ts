/**
 * bash 게이트의 점검 전용 추가 경로(`probeWriteTargets`) — 실행 때와 같은 판정을 받는다.
 * run 20261026_cron-check-relative-write §5 G1~G7 (T-189, 명세 PM-15·PM-25 unchanged).
 * 픽스처는 예약 실행 축(deferred-owner)의 리졸버 모양 — permission-gate.test.ts `PM-25 BG-1` 과 같은 구성에
 * 개인층 쓰기 carve-out 을 더했다.
 */
import { describe, expect, it, vi } from "vitest";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
// 실재하지 않는 루트 — 게이트의 realpath 정규화가 픽스처 스펙과 어긋나지 않게(permission-gate.test.ts 와 같은 이유).
const H = "/h/u";
const D = `${H}/.sponge`;
const P = `${D}/projects/daily`;
const personal = [`${P}/memory.md`, `${P}/todo.md`, `${P}/memory`];
const instruction = [`${P}/PROJECT.md`, `${P}/STRUCTURE.md`, `${P}/skills`];
const spec: SandboxSpec = {
  ...makeSandboxSpec({
    writePaths: [P],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P, `${D}/skills`],
  }),
  denyWritePaths: [...personal, ...instruction],
  denyOutboundNetwork: true,
};
const view: PathGrantView = {
  home: P,
  ownSharedDir: null,
  sharedZone: { dir: `${D}/shared`, userSkillsDir: `${D}/shared/skills` },
  readGrants: [],
  degraded: false,
  outsideAskable: true,
  bypass: null,
  tempZones: [],
  carveOuts: { personalRead: personal, instructionWrite: instruction, personalWrite: personal },
};

function harness() {
  const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "unavailable" as const }));
  const logger = new InMemoryStructuredLogger();
  const gate = new BashPermissionGate({ homeDir: H, logger });
  const ctx: ChannelContext = {
    channelId: "cron",
    channelType: "cli",
    sessionKey: "project:daily:cron:dry-run",
    isOwner: true,
    workspaceRoot: P,
    sandbox: spec,
    pathGrants: view,
  };
  const check = (command: string, probeWriteTargets?: readonly string[]) =>
    gate.checkTool(tool, probeWriteTargets === undefined ? { command } : { command, probeWriteTargets }, ctx);
  return { check, approval, logger };
}

describe("BashPermissionGate — probeWriteTargets (G1~G7)", () => {
  it("G1 필드가 없거나 빈 배열이면 판정이 같다", async () => {
    const h = harness();
    for (const command of [
      "printf x >> memory.md",
      `echo x > ${P}/STRUCTURE.md`,
      "echo hi",
      `cat ${H}/.ssh/id_rsa`,
      `echo a >> ${P}/notes.md`,
    ]) {
      const without = await h.check(command);
      expect(await h.check(command, []), command).toEqual(without);
    }
  });

  it("PM-15 G2 상대 memory.md 쓰기 + 푼 대상 → 절대경로 쓰기와 같은 write-personal 거부, 승인 요청 없음 (D6, T-197)", async () => {
    const h = harness();
    const result = await h.check("printf x >> memory.md", [`${P}/memory.md`]);
    expect(result).toMatchObject({ verdict: "deny", rule: "write-personal" });
    expect(result).toEqual(await h.check(`printf x >> ${P}/memory.md`));
    expect(h.approval).not.toHaveBeenCalled();
  });

  it("PM-25 G3 상대 PROJECT.md 쓰기 + 푼 대상 → write-instruction 거부", async () => {
    const h = harness();
    expect(await h.check("echo hi >> PROJECT.md", [`${P}/PROJECT.md`])).toMatchObject({
      verdict: "deny",
      rule: "write-instruction",
    });
  });

  it("PM-25 G4 집 안 일반 파일은 허용", async () => {
    const h = harness();
    expect(await h.check("echo a >> notes.md", [`${P}/notes.md`])).toEqual({ verdict: "allow" });
  });

  it("G5 같은 경로가 리터럴과 추가 경로에 함께 있어도 거부 1건·로그 targets 1번", async () => {
    const h = harness();
    const result = await h.check(`echo > ${P}/PROJECT.md`, [`${P}/PROJECT.md`]);
    expect(result).toMatchObject({ verdict: "deny", rule: "write-instruction" });
    const denied = h.logger.snapshot().filter((e) => e.event === "bash.permission.hard_denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]?.["targets"]).toHaveLength(1);
  });

  it("G6 tee 로 쓰는 STRUCTURE.md 도 쓰기로 판정 — write-instruction", async () => {
    const h = harness();
    expect(await h.check("echo a | tee STRUCTURE.md", [`${P}/STRUCTURE.md`])).toMatchObject({
      verdict: "deny",
      rule: "write-instruction",
    });
  });

  it("G7 상대 명령 + 푼 경로 ≡ 같은 쓰기를 절대경로로 쓴 명령 (D6)", async () => {
    const h = harness();
    const rows: [string, string | undefined][] = [
      // T-197: a clear write target is judged by its write rule first.
      [`${P}/memory.md`, "write-personal"],
      [`${P}/memory/x.md`, "write-personal"],
      [`${P}/todo.md`, "write-personal"],
      [`${P}/PROJECT.md`, "write-instruction"],
      [`${P}/STRUCTURE.md`, "write-instruction"],
      [`${P}/skills/x/SKILL.md`, "write-instruction"],
      [`${D}/projects/other/x.md`, "read-denied"],
      [`${D}/shared/daily/x.md`, "read-denied"],
      [`${P}/notes.md`, undefined],
    ];
    for (const [target, rule] of rows) {
      const viaProbe = await h.check("printf x >> rel.md", [target]);
      const literal = await h.check(`printf x >> ${target}`);
      expect(viaProbe, target).toEqual(literal);
      if (rule === undefined) expect(viaProbe, target).toEqual({ verdict: "allow" });
      else expect(viaProbe, target).toMatchObject({ verdict: "deny", rule });
    }
  });
});
