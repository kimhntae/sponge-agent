/**
 * bash 게이트 — 셸 자신의 스트림(`/dev/fd/N`·`/dev/std*`)은 승인 없이 통과 (run 20261104_t318-shell-streams §5 B1~B10·G8~G10, T-318).
 *
 * 이 경로들은 셸 프로세스 자신의 fd 다. 예전에는 게이트가 Gateway 에서 realpath 로 풀어 Gateway 의 fd 대상(로그 파일)에 쓰기
 * 승인을 물었다. 이제 경로 목록에서 `/dev/null` 처럼 빠져 판정도 승인 요청도 만들지 않는다. 밖 파일 쓰기는 그대로 묻는다(PM-04).
 * 조립은 `permission-gate-proc.test.ts` 와 같다 — 실제 해석기가 낸 경계에 가짜 승인 함수를 단다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { PathGrantStore, createSessionApproval } from "../../../../src/app/security/path-grant-store.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
const OUTSIDE = "/srv/sponge-t318-outside/out.txt";

describe("BashPermissionGate — 셸 자신의 스트림 (T-318)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  function setup(trust: InputTrust = "live-owner", approvalFn?: RequestPathApproval) {
    const logger = new InMemoryStructuredLogger();
    const gate = new BashPermissionGate({ homeDir: f.homeDir, logger });
    const boundary = f.boundary({ trust });
    const approval = vi.fn<RequestPathApproval>(approvalFn ?? (async () => ({ granted: true, scope: "once" })));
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
    const check = (command: string, probeWriteTargets?: readonly string[]) =>
      gate.checkTool(tool, probeWriteTargets === undefined ? { command } : { command, probeWriteTargets }, ctx);
    const asked = () => approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
    return { check, approval, logger, asked };
  }

  it("B1 echo x > /dev/stderr 는 승인 없이 허용되고 로그에 스트림이 나오지 않는다", async () => {
    const { check, approval, logger } = setup();
    expect(await check("echo x > /dev/stderr")).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.snapshot())).not.toContain("/dev/stderr");
  });

  it("B2 스트림 읽기·쓰기 여러 모양이 각각 승인 없이 허용된다", async () => {
    const { check, approval } = setup();
    for (const command of ["cat /dev/stdin", "cat /dev/fd/0", "echo x > /dev/fd/2", "printf a | tee /dev/stdout"]) {
      expect(await check(command), command).toEqual({ verdict: "allow" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("B3 프로세스 치환·fd 복제 모양도 승인 없이", async () => {
    const { check, approval } = setup();
    for (const command of ["diff <(ls) /dev/fd/63", "exec 3>&1; echo x >/dev/fd/3"]) {
      const result = await check(command);
      expect(result.verdict, command).not.toBe("deny");
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-04 B4 스트림과 밖 경로가 섞이면 밖 경로만 한 번 묻는다", async () => {
    const { check, approval, asked } = setup();
    await check(`echo x > /dev/stderr; echo y > ${OUTSIDE}`);
    expect(approval).toHaveBeenCalledTimes(1);
    expect(asked()).toEqual([OUTSIDE]);
  });

  it("PM-04 B5 echo x > 밖 파일 은 여전히 쓰기 승인을 묻는다", async () => {
    const { check, approval } = setup();
    await check(`echo x > ${OUTSIDE}`);
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]![0].accesses).toEqual([{ path: OUTSIDE, mode: "write" }]);
  });

  it("PM-04 B6 /dev/stderr.log · /dev/tty 는 무해로 새지 않고 묻는다", async () => {
    for (const command of ["echo x > /dev/stderr.log", "echo x > /dev/tty"]) {
      const { check, approval } = setup();
      await check(command);
      expect(approval, command).toHaveBeenCalledTimes(1);
    }
  });

  it("B7 /proc/self/fd/2 쓰기는 T-316 그대로 shell-proc-write 거부, 승인 0회", async () => {
    const { check, approval } = setup();
    expect(await check("echo x > /proc/self/fd/2")).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-17 PM-25 B8 제3자 입력·예약 실행 세션의 /dev/stderr 쓰기도 거부되지 않는다", async () => {
    for (const trust of ["third-party", "deferred-owner"] as const) {
      const { check, approval } = setup(trust);
      expect(await check("echo x > /dev/stderr"), trust).toEqual({ verdict: "allow" });
      expect(approval, trust).not.toHaveBeenCalled();
    }
  });

  it("B9 실제 승인 저장소를 달아도 스트림 grant 가 생기지 않는다", async () => {
    const key = normalizeStoreSessionKey(f.sessionKey);
    const store = new PathGrantStore({ notApplied: () => [],
      manifests: {
        loadManifest: () => ({ ok: false, reason: "missing" }),
        updateManifest: () => {
          throw new Error("persistent grant not expected");
        },
      },
    });
    const port = { request: vi.fn(async () => "session" as const) };
    const approvalFn = createSessionApproval({
      port,
      store,
      sessionKey: key,
      channelType: () => "cli",
      runId: () => undefined,
      trust: () => ({ reach: "owner-only", trust: "live-owner" }),
    });
    const { check } = setup("live-owner", approvalFn);
    expect(await check("echo x > /dev/stderr; cat /dev/fd/0")).toEqual({ verdict: "allow" });
    expect(port.request).not.toHaveBeenCalled();
    expect(store.sessionGrants(key)).toEqual([]);
  });

  it("B10 승인 요청의 대상에 스트림도, 그 realpath 도 없다", async () => {
    const { check, asked } = setup();
    await check(`echo x > /dev/stderr; echo y > /dev/fd/2; echo z > ${OUTSIDE}`);
    expect(asked()).toEqual([OUTSIDE]);
  });

  it("G8 probe 쓰기 대상 /dev/stderr · /dev/null · /dev/fd/1 은 승인 없이 허용", async () => {
    const { check, approval } = setup();
    expect(await check("true", ["/dev/stderr", "/dev/null", "/dev/fd/1"])).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-04 G9 probe 의 밖 쓰기 대상은 여전히 묻는다", async () => {
    const { check, approval } = setup();
    await check("true", [OUTSIDE]);
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]![0].accesses).toEqual([{ path: OUTSIDE, mode: "write" }]);
  });

  it("G10 probe /proc/self/x 는 T-316 처럼 shell-proc-write 거부", async () => {
    const { check, approval } = setup();
    expect(await check("true", ["/proc/self/x"])).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
    expect(approval).not.toHaveBeenCalled();
  });
});
