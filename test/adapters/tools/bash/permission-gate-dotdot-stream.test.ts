/**
 * `..` 가 든 스트림·procfs 리터럴은 글자로 접지 않고 걷은 뒤 판정한다 (T-727, 명세 PM-07·PM-23 —
 * run 20261105_t727-dotdot-stream §5 G1~G14·G-sum).
 *
 * 링크 뒤 `..` 를 글자로 접으면 `/dev/stderr`·`/proc/self/…` 가 되지만 커널은 링크 대상 위의 일반 파일을 연다.
 * 비교 표(§2)의 칸을 그대로 고정한다 — 바뀐 칸은 5·6(더 막음)·9·10 이고, 덜 막는 칸은 9(쓰기)·10(읽기)이다
 * (사용자 결정 A 11-05: 커널이 여는 임시 구역 일반 파일로 판정). 기대 경로는 전부 realpath 로 만든다.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

let base: string; // realpath 된 임시 루트
let P: string; // 집
let R: string; // 임시 구역
let O: string; // 밖
let toOut: string; // base/link-out -> O/k1/…/k(n+1) — n+1 번 오르면 O
let toZone: string; // base/link-zone -> R/k1/…/k(n+1) — n+1 번 오르면 R
let n: number; // base 의 칸 수

const up = (k: number): string => Array<string>(k).fill("..").join("/");
const hasDotDot = (p: string): boolean => p.split("/").includes("..");

beforeAll(() => {
  base = fs.realpathSync.native(makeTempDir("sponge-gate-dotdot-stream-"));
  n = base.split("/").filter(Boolean).length;
  P = path.join(base, "h", "proj");
  R = path.join(base, "R");
  O = path.join(base, "O");
  fs.mkdirSync(P, { recursive: true });
  const chain = Array.from({ length: n + 1 }, (_, i) => `k${i + 1}`);
  const outDeep = path.join(O, ...chain);
  const zoneDeep = path.join(R, ...chain);
  fs.mkdirSync(outDeep, { recursive: true });
  fs.mkdirSync(zoneDeep, { recursive: true });
  toOut = path.join(base, "link-out");
  toZone = path.join(base, "link-zone");
  fs.symlinkSync(outDeep, toOut);
  fs.symlinkSync(zoneDeep, toZone);
  fs.symlinkSync("/dev", path.join(base, "devl"));
});

afterAll(() => {
  cleanupDir(base);
});

function view(): PathGrantView {
  return {
    home: P,
    ownSharedDir: null,
    sharedZone: { dir: path.join(base, "h", ".sponge", "shared"), userSkillsDir: path.join(base, "h", ".sponge", "shared", "skills") },
    readGrants: [],
    degraded: false,
    outsideAskable: true,
    bypass: null,
    tempZones: [R],
  };
}

type Outcome = "allow" | "ask" | "deny";
const RANK: Record<Outcome, number> = { allow: 0, ask: 1, deny: 2 };
const observed = new Map<number, Outcome>();

async function run(cell: number, command: string) {
  const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
  const gate = new BashPermissionGate({ homeDir: path.join(base, "h") });
  const ctx: ChannelContext = {
    channelId: "c",
    channelType: "cli",
    sessionKey: "project:proj:cli",
    isOwner: true,
    workspaceRoot: P,
    sandbox: makeSandboxSpec({ writePaths: [P, R], allowReadPaths: [P] }),
    pathGrants: view(),
    requestPathApproval: approval,
  };
  const result = await gate.checkTool(tool, { command }, ctx);
  const asked = approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
  const outcome: Outcome = result.verdict === "deny" ? "deny" : asked.length > 0 ? "ask" : "allow";
  observed.set(cell, outcome);
  return { result, asked, outcome };
}

/** Kernel meaning of `/tmp/..`: the parent of where `/tmp` really is (macOS `/private`, Linux `/`). */
function tmpParentStderr(): string {
  return path.join(path.dirname(fs.realpathSync.native("/tmp")), "dev", "stderr");
}

describe("bash 게이트 — `..` 든 스트림·procfs 리터럴은 걷은 뒤 판정 (T-727)", () => {
  it("G1 `..` 없는 /dev/stderr 는 그대로 묻지 않는다", async () => {
    expect((await run(1, "echo x > /dev/stderr")).outcome).toBe("allow");
  });

  it("G2 `..` 없는 /dev/fd/2 는 그대로 묻지 않는다", async () => {
    expect((await run(2, "echo x > /dev/fd/2")).outcome).toBe("allow");
  });

  it("G3 `..` 없는 /proc 쓰기는 그대로 shell-proc-write 거부", async () => {
    const { result } = await run(3, "echo x > /proc/self/environ");
    expect(result).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
  });

  it("G4 `..` 없는 /proc 읽기는 procfs 읽기로만 판정된다", async () => {
    const { result, asked } = await run(4, "cat /proc/self/environ");
    expect(result.verdict).not.toBe("deny");
    for (const p of asked) expect(p).toBe("/proc/self/environ");
  });

  it("PM-07 G5 T-727 `/tmp/../dev/stderr` 는 커널이 여는 경로로 판정한다", async () => {
    const kernel = tmpParentStderr();
    const { outcome, asked } = await run(5, "echo x > /tmp/../dev/stderr");
    if (kernel === "/dev/stderr") {
      expect(outcome).toBe("allow"); // the walk reaches the real stream
    } else {
      expect(asked).toEqual([kernel]);
    }
  });

  it("PM-07 G6 T-727 링크 뒤 `..` 를 접으면 /dev/stderr 지만 커널은 밖 일반 파일 — 그 경로로 묻는다", async () => {
    const literal = `${toOut}/${up(n + 1)}/dev/stderr`;
    expect(path.posix.normalize(literal)).toBe("/dev/stderr");
    const { asked } = await run(6, `echo x > ${literal}`);
    expect(asked).toEqual([path.join(O, "dev", "stderr")]);
    expect(asked.some(hasDotDot)).toBe(false);
  });

  it("G7 T-727 걷어도 /dev/stderr 에 닿으면 묻지 않는다", async () => {
    expect((await run(7, `echo x > ${toOut}/${up(2 * n + 2)}/dev/stderr`)).outcome).toBe("allow");
  });

  it("G8 /dev 링크 뒤 `..` 로 /dev/stderr 에 닿으면 묻지 않는다", async () => {
    expect((await run(8, `echo x > ${base}/devl/../dev/stderr`)).outcome).toBe("allow");
  });

  it("PM-23 G9 T-727 덜 막는 칸 — 사용자 결정 A(11-05): 접으면 /proc 쓰기지만 커널은 임시 구역 일반 파일을 연다", async () => {
    const literal = `${toZone}/${up(n + 1)}/proc/self/environ`;
    expect(path.posix.normalize(literal)).toBe("/proc/self/environ");
    const { result, outcome } = await run(9, `echo x > ${literal}`);
    expect(result).not.toMatchObject({ rule: "shell-proc-write" });
    expect(outcome).toBe("allow");
  });

  it("PM-23 G10 T-727 덜 막는 칸 — 사용자 결정 A(11-05): 같은 경로 읽기는 임시 구역 읽기, 묻지 않는다", async () => {
    expect((await run(10, `cat ${toZone}/${up(n + 1)}/proc/self/environ`)).outcome).toBe("allow");
  });

  it("G11 T-727 걷어도 /proc 에 닿는 쓰기는 shell-proc-write 거부", async () => {
    const { result } = await run(11, `echo x > ${toZone}/${up(2 * n + 2)}/proc/self/environ`);
    expect(result).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
  });

  it("G12 /proc 에서 `..` 로 빠져나간 쓰기는 /tmp 실경로로 판정한다", async () => {
    const { asked } = await run(12, "echo x > /proc/self/../../tmp/x");
    expect(asked).toEqual([path.join(fs.realpathSync.native("/tmp"), "x")]);
  });

  it("G13 /proc 안의 `..` 쓰기는 그대로 shell-proc-write 거부", async () => {
    const { result } = await run(13, "echo x > /proc/self/../1/environ");
    expect(result).toMatchObject({ verdict: "deny", rule: "shell-proc-write" });
  });

  it("G14 /dev/fd 안의 `..` 가 스트림에 닿으면 묻지 않는다", async () => {
    expect((await run(14, "echo x > /dev/fd/3/../2")).outcome).toBe("allow");
  });

  it("G-sum T-727 바뀐 칸은 5·6·9·10 뿐이고 덜 막는 칸은 9·10 이다 (사용자 결정 A 11-05)", () => {
    // Before T-727 (run §2, measured on the old code): every `..` stream literal passed as harmless, and a `..`
    // literal folding to /proc got the procfs rule — cell 10 asked like the literal /proc read of cell 4.
    const before: Record<number, Outcome> = {
      1: "allow", 2: "allow", 3: "deny", 4: observed.get(4)!, 5: "allow", 6: "allow", 7: "allow",
      8: "allow", 9: "deny", 10: observed.get(4)!, 11: "deny", 12: "ask", 13: "deny", 14: "allow",
    };
    expect(observed.size).toBe(14);
    const changed: number[] = [];
    const lessBlocking: number[] = [];
    for (const [cell, now] of observed) {
      if (now !== before[cell]) changed.push(cell);
      if (RANK[now] < RANK[before[cell]!]) lessBlocking.push(cell);
    }
    const tmpChanges = tmpParentStderr() !== "/dev/stderr";
    expect(observed.get(4)).toBe("ask");
    expect(changed.sort((a, b) => a - b)).toEqual(tmpChanges ? [5, 6, 9, 10] : [6, 9, 10]);
    expect(lessBlocking.sort((a, b) => a - b)).toEqual([9, 10]);
  });
});
