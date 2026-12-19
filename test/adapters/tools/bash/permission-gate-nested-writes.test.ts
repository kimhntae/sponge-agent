/**
 * bash 게이트 — 서브셸·치환 안의 쓰기 대상도 쓰기로 판정한다. run 20261105_t633-write-targets-read §5 G1~G4 (T-633, 명세 PM-07 unchanged).
 *
 * 붙여 쓴 리다이렉트(`x>~/a`)는 공백으로 자르는 리터럴 목록에 경로로 나오지 않는다. 그래서 그것이 서브셸·치환 안에 있으면
 * 승인 창에 경로가 뜨지 않고 커널만 막았다. 이제 쓰기 읽기가 안쪽을 읽어 게이트가 쓰기로 묻는다.
 *
 * 조립은 `permission-gate-proc.test.ts` 와 같다 — 실제 해석기(`makeSharedZoneFixture`)가 낸 경계에 가짜 승인 함수를 단다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import { APPROVAL_DENY_REASON, type RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { refusedPath } from "../../../helpers/refused-path.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

describe("BashPermissionGate — 서브셸·치환 안의 쓰기 대상 (T-633)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  function setup() {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const gate = new BashPermissionGate({ homeDir: f.homeDir, logger: new InMemoryStructuredLogger() });
    const boundary = f.boundary({});
    const ctx: ChannelContext = {
      channelId: "c",
      channelType: "cli",
      sessionKey: f.sessionKey,
      isOwner: true,
      workspaceRoot: f.projectDir,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      requestPathApproval: approval,
    };
    const check = (command: string) => gate.checkTool(tool, { command }, ctx);
    const accesses = () => approval.mock.calls.flatMap((call) => call[0].accesses);
    return { check, approval, accesses };
  }

  it.each([
    ["G1 붙여 쓴 서브셸", "(echo x>~/outside/k)"],
    ["G2 붙여 쓴 치환", "echo $(echo x>~/outside/k)"],
  ])("PM-07 %s — 집 밖 안쪽 쓰기 대상을 쓰기로 묻는다", async (_label, command) => {
    const { check, approval, accesses } = setup();
    expect((await check(command)).verdict).toBe("allow");
    expect(approval).toHaveBeenCalledTimes(1);
    const asked = accesses();
    expect(asked.length).toBeGreaterThan(0);
    for (const access of asked) expect(access.mode).toBe("write");
    expect(asked.some((access) => access.path.includes("outside"))).toBe(true);
  });

  it.each([
    ["G3 붙여 쓴 서브셸", "(echo 1>/proc/self/oom_score_adj)"],
    ["G3 띄어 쓴 서브셸", "(echo 1 > /proc/self/oom_score_adj)"],
    ["G3 치환", "echo $(echo 1 > /proc/self/oom_score_adj)"],
  ])("%s 안의 /proc 쓰기는 바깥 쓰기와 같이 승인 창 없이 거부된다 (쓰기 대상 우선, T-197)", async (_label, command) => {
    const { check, approval } = setup();
    const outer = await setup().check("echo 1 > /proc/self/oom_score_adj");
    expect(outer).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.shellProcWrite + refusedPath("/proc/self/oom_score_adj"),
      rule: "shell-proc-write",
    });
    expect(await check(command)).toEqual(outer);
    expect(approval).not.toHaveBeenCalled();
  });

  it("G4 안쪽에 쓰기가 없으면 새 쓰기 대상이 생기지 않는다 — 읽기만 하는 /proc 는 읽기로 묻는다", async () => {
    const { check, accesses } = setup();
    expect((await check("echo $(cat /proc/self/status)")).verdict).toBe("allow");
    expect(accesses()).toEqual([{ path: "/proc/self/status", mode: "read" }]);
  });
});
