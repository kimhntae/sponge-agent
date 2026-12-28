/**
 * bash 게이트의 `/proc` 판정 — run 20261103_t316-proc-self §5 G1~G12 (T-316, 명세 PM-05·PM-07·PM-17).
 *
 * 셸은 bwrap 안에서 자기 pid 네임스페이스와 procfs 를 가지므로, 명령에 적힌 `/proc/self/…` 를 Gateway 프로세스에서
 * realpath 로 풀면 Gateway 자신(`/proc/<gateway pid>`)을 가리킨다. 게이트는 `/proc` 경로를 **적힌 그대로** 읽기로 묻고,
 * 분명한 쓰기 대상이면 승인 창 없이 `shell-proc-write` 로 거부한다.
 *
 * 조립은 `permission-gate-tier.test.ts` 의 공용 구역 묶음과 같다 — 실제 해석기(`makeSharedZoneFixture`)가 낸 경계에
 * 가짜 승인 함수를 단다. G5 는 실제 `createSessionApproval` + `PathGrantStore` 로 승인 기록 → 다음 경계까지 잇는다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import { APPROVAL_DENY_REASON, type RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { realpathParentOrSelf } from "../../../../src/platform/sandbox/normalize.js";
import { PathGrantStore, createSessionApproval } from "../../../../src/app/security/path-grant-store.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { refusedPath } from "../../../helpers/refused-path.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

describe("BashPermissionGate — /proc 경로 (T-316)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  function setup(
    options: Parameters<SharedZoneFixture["boundary"]>[0] = {},
    approval: RequestPathApproval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" })),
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
    const check = (command: string, probeWriteTargets?: readonly string[]) =>
      gate.checkTool(tool, probeWriteTargets === undefined ? { command } : { command, probeWriteTargets }, ctx);
    const hardDenied = () => logger.snapshot().filter((entry) => entry.event === "bash.permission.hard_denied");
    return { check, approval, logger, hardDenied };
  }

  const fakeApproval = () => vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
  const accessesOf = (approval: ReturnType<typeof fakeApproval>) => approval.mock.calls.map((call) => call[0].accesses);
  const noPid = (approval: ReturnType<typeof fakeApproval>) =>
    expect(JSON.stringify(approval.mock.calls)).not.toMatch(new RegExp(`/proc/${process.pid}(/|")`));

  it("PM-05 G1 bash /proc 읽기는 적힌 경로·읽기·bash 로 승인을 묻는다", async () => {
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    expect(await check("cat /proc/self/status")).toEqual({ verdict: "allow" });
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval).toHaveBeenCalledWith({
      kind: "bash",
      toolName: "bash",
      command: "cat /proc/self/status",
      accesses: [{ path: "/proc/self/status", mode: "read" }],
    });
    noPid(approval);
  });

  it("PM-05 G2 F-1 형태(파이프)도 /proc 경로는 읽기로 묻는다 — 적힌 경로·읽기·bash", async () => {
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    const command = "cat /proc/self/status | grep CapEff";
    expect(await check(command)).toEqual({ verdict: "allow" });
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval).toHaveBeenCalledWith({
      kind: "bash",
      toolName: "bash",
      command,
      accesses: [{ path: "/proc/self/status", mode: "read" }],
    });
    noPid(approval);
  });

  it("PM-07 PM-05 G3 /proc 쓰기는 성공할 수 없으니 승인 창을 내지 않고 이유와 함께 거부된다", async () => {
    const approval = fakeApproval();
    const { check, hardDenied } = setup({}, approval);
    const result = await check("echo 1 > /proc/self/oom_score_adj");
    expect(result).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.shellProcWrite + refusedPath("/proc/self/oom_score_adj"),
      rule: "shell-proc-write",
    });
    expect(approval).not.toHaveBeenCalled();
    // 사유는 이 규칙 전용 — 일반 hard 문구도, "파일 도구로 만들라"는 unrealizable 문구도 아니다.
    const reason = result.verdict === "deny" ? result.reason : "";
    expect(APPROVAL_DENY_REASON.shellProcWrite).not.toBe(APPROVAL_DENY_REASON.hard);
    expect(APPROVAL_DENY_REASON.shellProcWrite).not.toBe(APPROVAL_DENY_REASON.unrealizable);
    expect(reason.startsWith(APPROVAL_DENY_REASON.hard)).toBe(false);
    expect(reason.startsWith(APPROVAL_DENY_REASON.unrealizable)).toBe(false);
    // 기존 거부 로그 경로에 rule 이 실린다.
    expect(hardDenied()).toHaveLength(1);
    expect(hardDenied()[0]?.["rule"]).toBe("shell-proc-write");
  });

  it("G4 cp /proc/cpuinfo ./x — /proc 원본은 읽기로 한 번 묻고, 집 안 ./x 는 묻지 않는다", async () => {
    const approval = fakeApproval();
    const { check, hardDenied } = setup({}, approval);
    const result = await check("cp /proc/cpuinfo ./x");
    expect(result.verdict).toBe("allow");
    expect(accessesOf(approval)).toEqual([[{ path: "/proc/cpuinfo", mode: "read" }]]);
    expect(hardDenied()).toHaveLength(0);
  });

  it("PM-07 G5 세션 승인한 /proc/self 읽기는 다음 판정에서 다시 묻지 않는다", async () => {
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
    expect(await first.check("cat /proc/self/status")).toEqual({ verdict: "allow" });
    expect(port.request).toHaveBeenCalledTimes(1);
    expect(store.sessionGrants(storeKey)).toEqual([{ path: "/proc/self/status", mode: "read" }]);

    // 다음 턴 — 세션 경계를 저장소의 grant 로 다시 짓는다(session-executor 와 같은 순서).
    const again = fakeApproval();
    const second = setup({ sessionGrants: store.sessionGrants(storeKey) }, again);
    expect(await second.check("cat /proc/self/status")).toEqual({ verdict: "allow" });
    expect(again).not.toHaveBeenCalled();
  });

  it("PM-07 G6 probe 쓰기 대상이 /proc 이면 G3 과 같은 거부 — 승인 0회", async () => {
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    const viaProbe = await check("printf 1 >> rel.txt", ["/proc/self/oom_score_adj"]);
    expect(viaProbe).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
    expect(viaProbe).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.shellProcWrite + refusedPath("/proc/self/oom_score_adj"),
      rule: "shell-proc-write",
    });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-05 G7 비 /proc 회귀 — 집 밖 실파일을 가리키는 링크 읽기는 실경로로 묻는다", async () => {
    const outside = path.join(f.homeDir, "docs", "notes.txt");
    mkdirSync(path.dirname(outside), { recursive: true });
    writeFileSync(outside, "x");
    const link = path.join(f.projectDir, "link-out");
    symlinkSync(outside, link);
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    expect(await check(`cat ${link}`)).toEqual({ verdict: "allow" });
    expect(accessesOf(approval)).toEqual([[{ path: realpathSync(outside), mode: "read" }]]);
  });

  it("PM-06 G8 비 /proc 회귀 — 봉인 경로를 가리키는 링크 읽기는 묻지 않고 봉인 거부", async () => {
    const link = path.join(f.projectDir, "link-sealed");
    symlinkSync(f.stateFile, link);
    const approval = fakeApproval();
    const { check, hardDenied } = setup({}, approval);
    expect(await check(`cat ${link}`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.hard + refusedPath(link),
      rule: "read-denied",
    });
    expect(approval).not.toHaveBeenCalled();
    expect(hardDenied()[0]?.["rule"]).toBe("read-denied");
  });

  it("PM-17 G9 제3자 입력 세션의 /proc 읽기는 묻지 않고 거부", async () => {
    const approval = fakeApproval();
    const { check } = setup({ trust: "third-party" }, approval);
    expect(await check("cat /proc/cpuinfo")).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.thirdPartyOutside,
      rule: "third-party-outside",
    });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-14 G10 bypass 세션의 /proc 읽기는 묻지 않고 허용", async () => {
    const approval = fakeApproval();
    const { check } = setup({ bypassOn: true }, approval);
    expect(await check("cat /proc/self/status")).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-07 G11 bypass 세션에서도 /proc 쓰기는 shell-proc-write 로 거부된다", async () => {
    const approval = fakeApproval();
    const { check } = setup({ bypassOn: true }, approval);
    expect(await check("echo 1 > /proc/self/oom_score_adj")).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.shellProcWrite + refusedPath("/proc/self/oom_score_adj"),
      rule: "shell-proc-write",
    });
    expect(approval).not.toHaveBeenCalled();
  });

  it("G12 변수 경로 cat /proc/$$/status — 판정이 변경 전 모양(부모 realpath)과 같다", async () => {
    const approval = fakeApproval();
    const { check } = setup({}, approval);
    await check("cat /proc/$$/status");
    // 변경 전 게이트는 승인 대상을 realpathParentOrSelf 로 만들었다 — 없는 `/proc/$$` 는 그대로 남는다.
    expect(accessesOf(approval)).toEqual([[{ path: realpathParentOrSelf("/proc/$$/status"), mode: "read" }]]);
    expect(accessesOf(approval)).toEqual([[{ path: "/proc/$$/status", mode: "read" }]]);
  });

  /** 경로 표기·래퍼·할당 뒤 tee (T-1885, run 20261205_shell-proc-write-command-position §5 PW-1~PW-6). */
  describe("경로 표기·래퍼·할당 뒤 tee (T-1885)", () => {
    const SHAPES: readonly [string, (x: string) => string][] = [
      ["/usr/bin/tee", (x) => `/usr/bin/tee ${x}`],
      ["env tee", (x) => `env tee ${x}`],
      ["nice tee", (x) => `nice tee ${x}`],
      ["A=1 tee", (x) => `A=1 tee ${x}`],
      ["(env tee)", (x) => `(env tee ${x})`],
    ];
    const PROC = "/proc/self/oom_score_adj";
    const denied = (target: string) => ({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.shellProcWrite + refusedPath(target),
      rule: "shell-proc-write",
    });

    it.each(SHAPES)("PM-07 PW-1 PW-2 %s 뒤의 /proc 쓰기는 리터럴 tee 와 같이 승인 창 없이 거부된다", async (_name, shape) => {
      const approval = fakeApproval();
      const { check, hardDenied } = setup({}, approval);
      const result = await check(shape(PROC));
      expect(result).toEqual(denied(PROC));
      expect(approval).not.toHaveBeenCalled();
      expect(hardDenied()).toHaveLength(1);
      expect(hardDenied()[0]?.["rule"]).toBe("shell-proc-write");
      const literal = setup({}, fakeApproval());
      expect(await literal.check(`tee ${PROC}`)).toEqual(result);
    });

    it.each(["cat /proc/self/x", "env cat /proc/cpuinfo", "nice cat /proc/cpuinfo", "/usr/bin/cat /proc/cpuinfo"])(
      "PW-3 %s 는 그대로 읽기로 묻는다",
      async (command) => {
        const approval = fakeApproval();
        const { check } = setup({}, approval);
        expect(await check(command)).toEqual({ verdict: "allow" });
        const written = command.split(" ").pop()!;
        expect(accessesOf(approval)).toEqual([[{ path: written, mode: "read" }]]);
      },
    );

    it.each([
      "cat /proc/cpuinfo | env tee -a /proc/self/x",
      "echo 1 | (nice tee /proc/self/x)",
      "echo $(env tee /proc/self/x)",
    ])("PM-07 PW-4 파이프·하위 셸·치환 안 %s 도 거부된다", async (command) => {
      const approval = fakeApproval();
      const { check } = setup({}, approval);
      expect(await check(command)).toEqual(denied("/proc/self/x"));
      expect(approval).not.toHaveBeenCalled();
    });

    it.each(SHAPES)("PM-07 PW-5 %s 뒤의 밖 경로 쓰기는 리터럴 tee 와 같은 판정·같은 승인 요청", async (_name, shape) => {
      const out = path.join(f.homeDir, "docs", "w.txt");
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, "x");
      const wrappedApproval = fakeApproval();
      const wrapped = await setup({}, wrappedApproval).check(shape(out));
      const literalApproval = fakeApproval();
      const literal = await setup({}, literalApproval).check(`tee ${out}`);
      expect(wrapped).toEqual(literal);
      expect(accessesOf(wrappedApproval)).toEqual(accessesOf(literalApproval));
      expect(accessesOf(wrappedApproval).flat()).toContainEqual(expect.objectContaining({ mode: "write" }));
      expect(JSON.stringify(accessesOf(wrappedApproval))).toContain("w.txt");
    });

    it("PW-6 리다이렉트 입력의 /proc 는 읽기로만 묻는다", async () => {
      const approval = fakeApproval();
      const { check } = setup({}, approval);
      expect(await check("env tee ./out < /proc/self/status")).toEqual({ verdict: "allow" });
      expect(accessesOf(approval)).toEqual([[{ path: "/proc/self/status", mode: "read" }]]);
    });
  });

  /** run 20261226_leading-redirect-command-t2327 §5 GT-4·GT-6. */
  describe("T-2327 앞에 온 리다이렉트 뒤의 /proc", () => {
    it("PM-05 GT-4 tee 의 /proc 쓰기는 묻지 않고 거부한다", async () => {
      const approval = fakeApproval();
      const { check, hardDenied } = setup({}, approval);
      const result = await check(`> ${f.projectDir}/out env tee /proc/self/oom_score_adj`);
      expect(result).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
      expect(approval).not.toHaveBeenCalled();
      expect(hardDenied()).toHaveLength(1);
      expect(hardDenied()[0]?.["rule"]).toBe("shell-proc-write");
    });

    it("PM-05 GT-6 읽기 명령의 /proc 는 뒤에 쓴 명령과 같이 한 번 묻는다", async () => {
      const leadingApproval = fakeApproval();
      const leading = await setup({}, leadingApproval).check(`> ${f.projectDir}/out cat /proc/self/status`);
      const trailingApproval = fakeApproval();
      const trailing = await setup({}, trailingApproval).check(`cat /proc/self/status > ${f.projectDir}/out`);
      expect(leading).toEqual(trailing);
      expect(leading).not.toMatchObject({ rule: "shell-proc-write" });
      expect(leadingApproval).toHaveBeenCalledTimes(1);
      expect(accessesOf(leadingApproval).flat().map((a) => a.path)).toEqual(["/proc/self/status"]);
      expect(accessesOf(leadingApproval)).toEqual(accessesOf(trailingApproval));
    });
  });
});
