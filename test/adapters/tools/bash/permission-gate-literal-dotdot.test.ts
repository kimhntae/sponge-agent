/**
 * bash 리터럴의 `..` 는 접지 않고 링크를 걸어 커널이 여는 경로로 판정한다 (T-707, 명세 PM-06·PM-23 —
 * run 20261105_t707-literal-dotdot §5 G-T1~G-T8·C-T1~C-T4).
 *
 * `/tmp/l/../x` 에서 `l` 이 링크면 커널은 링크 대상의 부모 아래를 연다. 예전에는 리터럴을 글자로 접어
 * `/tmp/x` 를 판정했다. 실제 폴더·링크를 만들어 플랫폼과 무관하게 재현한다(macOS `os.tmpdir()` 자체가 링크라
 * 기대값은 전부 realpath 로 만든다). 거부 사유는 쓴 리터럴 그대로다(T-074), 승인 요청 경로는 판정한 실경로다.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON, type RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { findCriticalRemoval } from "../../../../src/core/security/critical-removal.js";
import { resolveShellPath } from "../../../../src/platform/sandbox/normalize.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { refusedPath } from "../../../helpers/refused-path.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

let base: string; // realpath 된 임시 루트
let H: string; // 홈
let P: string; // 집
let R: string; // 임시 구역 역할
let L: string; // L → R
let S: string; // 봉인 역할
let O: string; // 밖
let elsewhere: string; // H/l → elsewhere/a/b

beforeAll(() => {
  base = fs.realpathSync.native(makeTempDir("sponge-gate-dotdot-"));
  H = path.join(base, "h");
  P = path.join(H, ".sponge", "projects", "daily");
  R = path.join(base, "R");
  L = path.join(base, "L");
  S = path.join(base, "S");
  O = path.join(base, "O");
  elsewhere = path.join(base, "elsewhere");
  fs.mkdirSync(P, { recursive: true });
  fs.mkdirSync(path.join(H, "x"));
  fs.mkdirSync(path.join(R, "a"), { recursive: true });
  fs.mkdirSync(path.join(S, "sub"), { recursive: true });
  fs.mkdirSync(path.join(O, "a"), { recursive: true });
  fs.mkdirSync(path.join(elsewhere, "a", "b"), { recursive: true });
  fs.writeFileSync(path.join(S, "id_rsa"), "secret");
  fs.writeFileSync(path.join(R, "a.txt"), "in zone");
  fs.writeFileSync(path.join(R, "x"), "in zone");
  fs.symlinkSync(R, L);
  fs.symlinkSync(path.join(elsewhere, "a", "b"), path.join(H, "l"));
  fs.symlinkSync(path.join(H, "x"), path.join(base, "tl"));
  fs.symlinkSync(path.join(S, "sub"), path.join(R, "lz")); // zone link → sealed child
  fs.symlinkSync(path.join(R, "a"), path.join(S, "lr")); // sealed link → zone
  fs.symlinkSync(path.join(O, "a"), path.join(R, "lo")); // zone link → outside
  fs.symlinkSync(S, path.join(base, "LS"));
});

afterAll(() => {
  cleanupDir(base);
});

function spec(): SandboxSpec {
  return makeSandboxSpec({ writePaths: [P, R], denyReadPaths: [path.join(H, ".sponge"), S], allowReadPaths: [P] });
}

function view(): PathGrantView {
  return {
    home: P,
    ownSharedDir: null,
    sharedZone: { dir: path.join(H, ".sponge", "shared"), userSkillsDir: path.join(H, ".sponge", "shared", "skills") },
    readGrants: [],
    degraded: false,
    outsideAskable: true,
    bypass: null,
    tempZones: [R],
  };
}

function setup(granted = false) {
  const approval = vi.fn<RequestPathApproval>(async () =>
    granted ? { granted: true, scope: "once" } : { granted: false, reason: "denied" },
  );
  const gate = new BashPermissionGate({ homeDir: H });
  const ctx: ChannelContext = {
    channelId: "c",
    channelType: "cli",
    sessionKey: "project:daily:cli",
    isOwner: true,
    workspaceRoot: P,
    sandbox: spec(),
    pathGrants: view(),
    requestPathApproval: approval,
  };
  const asked = (): string[] => approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
  return { approval, asked, check: (command: string) => gate.checkTool(tool, { command }, ctx) };
}

const hasDotDot = (p: string): boolean => p.split("/").includes("..");

describe("bash 게이트 — 리터럴의 `..` 를 커널처럼 판정한다 (T-707)", () => {
  it("PM-23 PM-06 G-T1 구역 링크 뒤 `..` 로 봉인에 닿으면 승인 요청 없이 거부한다 — 사유는 쓴 리터럴", async () => {
    const { check, approval } = setup();
    const literal = `${L}/lz/../id_rsa`; // kernel: S/id_rsa
    expect(await check(`cat ${literal}`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.hard + refusedPath(literal),
      rule: "read-denied",
    });
    expect(approval).not.toHaveBeenCalled();
  });

  it("G-T2a T-707 봉인 안 링크 뒤 `..` 가 구역에 닿으면 구역으로 판정한다 (커널 기준)", async () => {
    const { check, approval } = setup();
    expect((await check(`cat ${S}/lr/../x`)).verdict).toBe("allow"); // kernel: R/x
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-23 G-T2b 링크로 친 구역 쓰기·읽기는 그대로 묻지 않는다", async () => {
    const { check, approval } = setup();
    expect((await check(`echo x > ${L}/f`)).verdict).toBe("allow");
    expect((await check(`cat ${L}/a.txt`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("G-T3 T-707 링크 뒤 `..` 삭제는 커널 경로의 밖 쓰기로 묻는다", async () => {
    const { check, asked } = setup(true);
    expect((await check(`rm -rf ${H}/l/..`)).verdict).toBe("allow");
    expect(asked()).toEqual([path.join(elsewhere, "a")]);
  });

  it("PM-06 G-T4 없는 칸 뒤 `..` 와 링크를 지나 봉인을 읽으면 승인 요청 없이 거부한다", async () => {
    const { check, approval } = setup();
    const literal = `${base}/nonexist/../LS/id_rsa`;
    expect(await check(`cat ${literal}`)).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.hard + refusedPath(literal),
      rule: "read-denied",
    });
    expect(approval).not.toHaveBeenCalled();
  });

  it("G-T5 T-707 구역 링크 뒤 `..` 로 밖에 쓰면 구역 허용이 아니라 밖 쓰기로 묻는다", async () => {
    const { check, asked } = setup();
    await check(`echo x > ${R}/lo/../f`); // kernel: O/f
    expect(asked()).toEqual([path.join(O, "f")]);
  });

  it("G-T6 T-707 승인 요청 경로에는 `..` 칸이 없다", async () => {
    const { check, asked } = setup(true);
    await check(`rm -rf ${H}/l/..`);
    await check(`echo x > ${R}/lo/../f`);
    expect(asked().length).toBeGreaterThan(0);
    expect(asked().some(hasDotDot)).toBe(false);
  });

  it.each(["echo hi > /dev/null", "echo hi > /dev//null", "echo hi 2> /dev/stderr"])(
    "G-T7 T-707 하모리스 경로는 그대로 묻지 않는다 — %s",
    async (command) => {
      const { check, approval } = setup();
      expect((await check(command)).verdict).toBe("allow");
      expect(approval).not.toHaveBeenCalled();
    },
  );

  it("G-T8 T-707 `/x/../dev/null` 은 하모리스 정확 일치에서 빠져 일반 판정으로 가고, 거부되지 않는다", async () => {
    const { check, asked } = setup(true);
    expect((await check("echo hi > /x/../dev/null")).verdict).not.toBe("deny");
    for (const p of asked()) expect(p).toBe("/dev/null");
  });
});

describe("findCriticalRemoval + resolveShellPath — 링크 뒤 `..` (T-707)", () => {
  const critical = (command: string): boolean => findCriticalRemoval(command, H, (p) => resolveShellPath(p, "parent"));

  it("C-T1 T-707 링크 뒤 `..` 가 홈 밖을 가리키면 치명 삭제가 아니다", () => {
    expect(critical(`rm -rf ${H}/l/..`)).toBe(false);
  });

  it("C-T2 T-707 링크 뒤 `..` 로 쓴 홈 모양도 커널 경로가 밖이면 치명 삭제가 아니다", () => {
    expect(critical(`rm -rf ${H}/l/../y`)).toBe(false);
    expect(critical(`rm -rf ${H}/l/../../me`)).toBe(false);
  });

  it("C-T3 T-707 링크를 지나 커널 경로가 홈이면 치명 삭제다 (예전엔 놓쳤다)", () => {
    expect(critical(`rm -rf ${base}/tl/../../h`)).toBe(true);
  });

  it("C-T4 T-707 링크 없는 `..` 는 지금처럼 치명 삭제다", () => {
    expect(critical(`rm -rf ${H}/x/..`)).toBe(true);
    expect(critical(`rm -rf ${H}/x/../Documents`)).toBe(true);
  });
});
