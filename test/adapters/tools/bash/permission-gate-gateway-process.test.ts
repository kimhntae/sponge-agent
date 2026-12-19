/**
 * bash 게이트는 파일 도구의 Gateway 프로세스 봉인을 받지 않는다 — run 20261103_t319-proc-seal §5 G1·G2·S1 (T-319).
 *
 * 셸 명령의 `/proc`·`/dev/fd`·`/dev/std*` 는 셸 자신의 것이다. `/proc` 읽기는 T-316 동작(승인 창)이 그대로이고
 * (`permission-gate-proc.test.ts` 가 지킨다), `/dev/fd`·`/dev/std*` 의 새 판정은 T-318 의 몫이다 — 여기서는 어떤 경우에도
 * `gateway-process-path` 로 거부되지 않는다는 것만 본다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

describe("BashPermissionGate — gateway-process-path 를 쓰지 않는다 (T-319)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  function setup() {
    const logger = new InMemoryStructuredLogger();
    const gate = new BashPermissionGate({ homeDir: f.homeDir, logger });
    const boundary = f.boundary({});
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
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
    return { check, approval };
  }

  it("G1 cat /proc/self/status 는 거부되지 않고 읽기 승인을 묻는다", async () => {
    const { check, approval } = setup();
    const result = await check("cat /proc/self/status");
    expect(result).toEqual({ verdict: "allow" });
    expect(approval).toHaveBeenCalledTimes(1);
  });

  it("G2 echo x > /dev/stderr · cat /dev/fd/0 은 rule 이 gateway-process-path 가 아니다", async () => {
    const { check } = setup();
    for (const command of ["echo x > /dev/stderr", "cat /dev/fd/0"]) {
      const result = await check(command);
      expect(JSON.stringify(result), command).not.toContain("gateway-process-path");
    }
  });

  // S1 (every decidePathTier call passes the shell opener) reads the gate source as text:
  // test/tooling/adapters/tools/bash/permission-gate-gateway-process.test.ts.
});
