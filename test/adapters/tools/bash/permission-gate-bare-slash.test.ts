/**
 * bash 게이트 — 다시 읽은 글자·heredoc 본문의 단독 `/` 는 봉인 쓰기로 거부되지 않는다.
 * run 20261108_t1108-bash-bare-slash §5 G-1~G-4 (T-1108, 명세 PM-06 unchanged).
 *
 * crawl 실사용(11-08): 스크립트를 만드는 heredoc·sed 명령이 `targets: ["/"]`·`write-covers-sealed` 로 hard 거부됐다.
 * 조립은 `permission-gate-nested-writes.test.ts` 와 같다 — 실제 해석기(`makeSharedZoneFixture`)가 낸 경계에 가짜 승인 함수를 단다.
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

describe("BashPermissionGate — 다시 읽은 글자·heredoc 본문의 단독 `/` (T-1108)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  function setup() {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const logger = new InMemoryStructuredLogger();
    const gate = new BashPermissionGate({ homeDir: f.homeDir, logger });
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
    const hardDenied = () => logger.snapshot().filter((entry) => entry.event === "bash.permission.hard_denied");
    return { check, approval, hardDenied };
  }

  it.each([
    "python3 - <<'EOF' > out.py\np = a / b\nEOF",
    'sed -e "s|x|a / b|" f > g',
    'echo "a / b" > n.txt',
  ])("G-1 집 안 스크립트 쓰기는 `/` 때문에 거부되지 않는다 — %j", async (command) => {
    const { check, approval, hardDenied } = setup();
    expect(await check(command)).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
    expect(hardDenied()).toEqual([]);
  });

  it.each(["cp x /", "echo x > /"])("G-2 맨 위 낱말의 `/` 쓰기는 그대로 hard 거부 — %j", async (command) => {
    const { check, approval } = setup();
    expect(await check(command)).toMatchObject({ verdict: "deny", rule: "write-covers-sealed" });
    expect(approval).not.toHaveBeenCalled();
  });

  // T-1109 (user decision 1, spec PM-12): program text is not read, so the gate does not see the sealed path at
  // all; the kernel read deny refuses it (`guess-advisory-kernel.test.ts` K-1). Still no approval window (PM-06).
  it.each(['bash -c "cat ~/.ssh/id_rsa"', 'sh -c "cp a ~/.ssh/x"'])(
    "G-3 PM-06 다시 읽은 글자 속 봉인 경로는 게이트가 읽지 않고 승인 창도 없다 — 커널 몫 (T-1109) — %j",
    async (command) => {
      const { check, approval } = setup();
      expect(await check(command)).toEqual({ verdict: "allow" });
      expect(approval).not.toHaveBeenCalled();
    },
  );

  it("G-4 맨 위 `rm -rf /` 는 게이트도 `/` 를 보고 거부한다", async () => {
    const { check, hardDenied } = setup();
    expect(await check("rm -rf /")).toMatchObject({ verdict: "deny", rule: "write-covers-sealed" });
    expect(hardDenied()[0]).toMatchObject({ targets: ["/"] });
  });
});
