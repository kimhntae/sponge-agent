/**
 * bash 게이트 — 링크를 거쳐 셸 스트림·`/proc` 에 닿는 경로 (run 20261104_t338-shell-stream-links §5 G1~G9, T-338).
 *
 * 리터럴 스트림(T-318)·`/proc`(T-316) 과 같은 규칙: 스트림은 승인 없이 통과, `/proc` 쓰기는 `shell-proc-write` 거부,
 * `/proc` 읽기는 읽기로만. 예전에는 링크 대상을 Gateway 에서 realpath 로 풀어 Gateway 의 fd 대상(로그 파일)에 쓰기 승인을 물었다.
 * 링크는 집(프로젝트 폴더) 안에 둔다 — 링크 자신의 자리는 묻지 않는 곳이라 판정은 링크 대상에서만 갈린다.
 * 조립은 `permission-gate-proc.test.ts` 와 같다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import { APPROVAL_DENY_REASON, type RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { realpathOrSelf } from "../../../../src/platform/sandbox/normalize.js";
import { isProcessStreamPath } from "../../../../src/core/security/proc-path.js";
import { PathGrantStore, createSessionApproval } from "../../../../src/app/security/path-grant-store.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { refusedPath } from "../../../helpers/refused-path.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

describe("BashPermissionGate — 스트림·/proc 으로 가는 링크 (T-338)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  const fakeApproval = () => vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
  const accessesOf = (approval: ReturnType<typeof fakeApproval>) => approval.mock.calls.map((call) => call[0].accesses);

  function setup(
    options: Parameters<SharedZoneFixture["boundary"]>[0] = {},
    approval: RequestPathApproval = fakeApproval(),
  ) {
    const logger = new InMemoryStructuredLogger();
    const gate = new BashPermissionGate({ homeDir: f.homeDir, logger });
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
    const check = (command: string) => gate.checkTool(tool, { command }, ctx);
    return { check, logger };
  }

  const linkAt = (name: string, target: string): string => {
    const at = path.join(f.projectDir, name);
    symlinkSync(target, at);
    return at;
  };

  const outsideFile = (): string => {
    const outside = path.join(f.homeDir, "docs", "notes.txt");
    mkdirSync(path.dirname(outside), { recursive: true });
    writeFileSync(outside, "x");
    return outside;
  };

  it("PM-07 G1 링크로 /dev/stderr 에 쓰면 승인 없이 통과하고 Gateway 의 stderr 실경로가 어디에도 없다", async () => {
    const link = linkAt("x", "/dev/stderr");
    const approval = fakeApproval();
    const { check, logger } = setup({}, approval);
    const result = await check(`echo a > ${link}`);
    expect(result).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
    const gatewayTarget = realpathOrSelf("/dev/stderr");
    if (!isProcessStreamPath(gatewayTarget)) {
      expect(JSON.stringify([result, logger.snapshot()])).not.toContain(gatewayTarget);
    }
  });

  it.each(["/dev/fd/2", "/dev/stdout", "/dev/fd/987"])("G1b 링크 -> %s 쓰기도 승인 없이 통과", async (stream) => {
    const link = linkAt("x", stream);
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    expect(await check(`echo a > ${link}`)).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-07 G2 링크로 /proc 에 쓰면 승인 창 없이 shell-proc-write 거부 — 거부 문구에는 적힌 링크만", async () => {
    const link = linkAt("x", "/proc/self/environ");
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    expect(await check(`echo a > ${link}`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.shellProcWrite + refusedPath(link),
      rule: "shell-proc-write",
    });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-07 G2b bypass 세션에서도 링크 /proc 쓰기는 shell-proc-write", async () => {
    const link = linkAt("x", "/proc/self/oom_score_adj");
    const approval = fakeApproval();
    const { check } = setup({ bypassOn: true }, approval);
    expect(await check(`echo 1 > ${link}`)).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("G3 링크로 /proc 을 읽으면 리터럴 /proc 읽기와 같은 결정 — 적힌 /proc 경로를 읽기로 묻는다", async () => {
    const link = linkAt("x", "/proc/self/status");
    const viaLink = fakeApproval();
    const literal = fakeApproval();
    const a = setup({}, viaLink);
    const b = setup({}, literal);
    const linkResult = await a.check(`cat ${link}`);
    const literalResult = await b.check("cat /proc/self/status");
    expect(linkResult).toEqual(literalResult);
    expect(accessesOf(viaLink)).toEqual(accessesOf(literal));
    expect(accessesOf(viaLink)).toEqual([[{ path: "/proc/self/status", mode: "read" }]]);
  });

  it("G3b 링크 /proc 이 있는 명령이 쓰기로 추정돼도(cp) 링크 /proc 원본은 읽기로만 묻는다", async () => {
    const link = linkAt("x", "/proc/cpuinfo");
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    await check(`cp ${link} ./copy.txt`);
    expect(accessesOf(approval)).toEqual([[{ path: "/proc/cpuinfo", mode: "read" }]]);
  });

  it("PM-07 G4 부모 폴더 링크 d -> /dev/fd 아래 d/2 에 쓰면 승인 없이 통과", async () => {
    const parent = linkAt("d", "/dev/fd");
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    expect(await check(`echo a > ${path.join(parent, "2")}`)).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-04 G5 회귀 — 집 밖 실파일로 가는 링크 쓰기는 그 실경로로 쓰기 승인을 묻는다", async () => {
    const outside = outsideFile();
    const link = linkAt("x", outside);
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    await check(`echo a > ${link}`);
    expect(accessesOf(approval)).toEqual([[{ path: realpathSync(outside), mode: "write" }]]);
  });

  it("PM-06 G6 회귀 — 봉인 경로로 가는 링크 쓰기는 묻지 않고 거부", async () => {
    const link = linkAt("x", f.stateFile);
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    expect(await check(`echo a > ${link}`)).toMatchObject({ verdict: "deny" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-07 G7 스트림·/proc 링크를 rm·mv 하면 승인 요청이 없다 (링크 자신만 지운다)", async () => {
    linkAt("x", "/dev/stderr");
    linkAt("p", "/proc/self/environ");
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    for (const command of [
      `rm ${path.join(f.projectDir, "x")}`,
      `mv ${path.join(f.projectDir, "x")} ${path.join(f.projectDir, "y")}`,
      `rm ${path.join(f.projectDir, "p")}`,
    ]) {
      expect(await check(command), command).toEqual({ verdict: "allow" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-07 G7b 회귀 — 밖 파일 링크를 rm 하면 링크 자신만 판정해 묻지 않는다", async () => {
    const link = linkAt("x", outsideFile());
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    expect(await check(`rm ${link}`)).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-07 G8 밖 파일 링크 쓰기를 세션 승인하면 다음 판정은 묻지 않는다", async () => {
    const link = linkAt("x", outsideFile());
    const storeKey = normalizeStoreSessionKey(f.sessionKey);
    const store = new PathGrantStore({ notApplied: () => [],
      manifests: {
        loadManifest: () => ({ ok: false, reason: "missing" }),
        updateManifest: () => {
          throw new Error("persistent grant not expected");
        },
      },
    });
    const port = { request: vi.fn(async () => "session" as const) };
    const approve = createSessionApproval({
      port,
      store,
      sessionKey: storeKey,
      channelType: () => "cli",
      runId: () => undefined,
      trust: () => ({ reach: "owner-only", trust: "live-owner" }),
    });
    const first = setup({}, approve);
    expect(await first.check(`echo a > ${link}`)).toEqual({ verdict: "allow" });
    expect(port.request).toHaveBeenCalledTimes(1);

    const again = fakeApproval();
    const second = setup({ sessionGrants: store.sessionGrants(storeKey) }, again);
    expect(await second.check(`echo a > ${link}`)).toEqual({ verdict: "allow" });
    expect(again).not.toHaveBeenCalled();
  });

  it("PM-05 G9 링크 경유 셸 읽기와 직접 읽기가 같은 경로로 묻는다", async () => {
    const outside = outsideFile();
    const link = linkAt("x", outside);
    const viaLink = fakeApproval();
    const direct = fakeApproval();
    await setup({}, viaLink).check(`cat ${link}`);
    await setup({}, direct).check(`cat ${outside}`);
    expect(accessesOf(viaLink)).toEqual(accessesOf(direct));
    expect(accessesOf(viaLink)).toEqual([[{ path: realpathSync(outside), mode: "read" }]]);
  });
});
