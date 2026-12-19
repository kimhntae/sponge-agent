/**
 * cron 사전 점검의 셸 위치가 남긴 `..` 를 게이트가 커널처럼 걸어 판정한다 (T-728, 명세 PM-06 unchanged —
 * run 20261105_t728-shell-position-dotdot §5 T728-G1~G3).
 *
 * 점검은 `cd <절대>` 위치에 상대 쓰기 대상을 붙여 `probeWriteTargets` 로 게이트에 넘긴다. 예전에는 그때 `..` 를
 * 글자로 접어, 링크 `R/l -> O/a/b` 아래 `cd R/l && echo > ../x` 를 커널이 여는 `O/a/x` 가 아니라 `R/x` 로 판정했다.
 * 실제 폴더·링크를 만들어 재현한다(기대값은 realpath 로 만든다 — macOS `os.tmpdir()` 자체가 링크).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import { followProbeShell } from "../../../../src/core/cron/probe-shell-position.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

let base: string;
let H: string; // 홈
let P: string; // 집
let R: string; // 임시 구역 역할 — 쓰기가 묻지 않고 통과한다
let O: string; // 밖
let S: string; // 봉인 역할

beforeAll(() => {
  base = fs.realpathSync.native(makeTempDir("sponge-probe-dotdot-"));
  H = path.join(base, "h");
  P = path.join(H, ".sponge", "projects", "daily");
  R = path.join(base, "R");
  O = path.join(base, "O");
  S = path.join(base, "S");
  fs.mkdirSync(P, { recursive: true });
  fs.mkdirSync(R, { recursive: true });
  fs.mkdirSync(path.join(O, "a", "b"), { recursive: true });
  fs.mkdirSync(path.join(S, "sub"), { recursive: true });
  fs.symlinkSync(path.join(O, "a", "b"), path.join(R, "l")); // zone link → outside
  fs.symlinkSync(path.join(S, "sub"), path.join(R, "ls")); // zone link → sealed child
});

afterAll(() => {
  cleanupDir(base);
});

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

function setup() {
  const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
  const gate = new BashPermissionGate({ homeDir: H });
  const ctx: ChannelContext = {
    channelId: "cron",
    channelType: "cli",
    sessionKey: "project:daily:cron:dry-run",
    isOwner: true,
    workspaceRoot: P,
    sandbox: makeSandboxSpec({ writePaths: [P, R], denyReadPaths: [path.join(H, ".sponge"), S], allowReadPaths: [P] }),
    pathGrants: view(),
    requestPathApproval: approval,
  };
  const asked = (): string[] => approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
  /** One pre-check call: the probe follows the command from `cwd`, and the gate gets its targets. */
  const probe = async (command: string, cwd: string | undefined) => {
    const step = followProbeShell(command, cwd);
    const decision = await gate.checkTool(tool, { command, probeWriteTargets: step.writeTargets }, ctx);
    return { step, decision };
  };
  return { probe, asked, approval };
}

describe("cron 점검 위치의 `..` — 게이트가 커널처럼 판정한다 (T-728)", () => {
  it("T728-G1 링크 뒤 `..` 쓰기는 구역 허용이 아니라 커널 경로(밖)의 쓰기로 묻는다", async () => {
    const { probe, asked } = setup();
    const { step } = await probe(`cd ${R}/l && echo x > ../x`, P);
    expect(step.writeTargets).toEqual([`${R}/l/../x`]);
    expect(asked()).toContain(path.join(O, "a", "x"));
    expect(asked()).not.toContain(path.join(R, "x"));
  });

  it("PM-06 T728-G1 링크 뒤 `..` 로 봉인에 쓰면 승인 요청 없이 거부한다 (구역으로 접지 않는다)", async () => {
    const { probe, approval } = setup();
    // The move comes from an earlier call of the same check run, so this command names no sealed literal itself.
    const { decision } = await probe("echo x > ../id_rsa", `${R}/ls`);
    expect(decision.verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it("T728-G2 링크 없는 `..` 는 접기와 걷기가 같은 값이다", async () => {
    const { probe, asked } = setup();
    await probe(`cd ${O}/a/b && echo x > ../x`, P);
    expect(asked()).toContain(path.join(O, "a", "x"));
  });

  it("T728-G3 다음 호출로 이어진 위치의 `..` 도 커널 경로로 판정한다", async () => {
    const { probe, asked } = setup();
    const first = await probe(`cd ${R}/l`, P);
    expect(first.step.cwd).toBe(`${R}/l`);
    await probe("echo x > ../x", first.step.cwd);
    expect(asked()).toContain(path.join(O, "a", "x"));
    expect(asked()).not.toContain(path.join(R, "x"));
  });
});

/**
 * 점검 대상의 무해 판정도 리터럴과 같은 값으로 묻는다 (T-767, 명세 PM-06·PM-04 unchanged —
 * run 20261105_t767-probe-dotdot §5 T767-A1~D1).
 *
 * 예전에는 점검 대상만 `path.resolve` 로 `..` 를 접어 무해(`/dev/null`)인지 물었다. 링크 `K` 아래에서 루트까지 올라가는
 * `K/../…/../dev/null` 은 글자로는 `/dev/null` 이지만 커널은 링크를 따른 뒤 올라가 다른 곳의 `dev/null` 을 연다.
 */
describe("점검 대상 무해 판정의 `..` — 리터럴과 같은 값 (T-767)", () => {
  /** A link `K` under the zone to `X/d1/…/dn`, with `n` = entries in `K`, so `K` + n×`..` folds to `/` as text. */
  function deepLink(name: string, X: string): { target: string; kernel: string; n: number; K: string } {
    const K = path.join(R, name);
    const n = K.split("/").filter(Boolean).length;
    const real = path.join(X, ...Array.from({ length: n }, (_, i) => `d${i + 1}`));
    if (!fs.existsSync(K)) {
      fs.mkdirSync(real, { recursive: true });
      fs.symlinkSync(real, K);
    }
    return { target: K + "/..".repeat(n) + "/dev/null", kernel: path.join(fs.realpathSync(X), "dev/null"), n, K };
  }

  function direct(granted: boolean) {
    const approval = vi.fn<RequestPathApproval>(async () =>
      granted ? { granted: true, scope: "once" } : { granted: false, reason: "denied" },
    );
    const logger = new InMemoryStructuredLogger();
    const gate = new BashPermissionGate({ homeDir: H, logger });
    const ctx: ChannelContext = {
      channelId: "cron",
      channelType: "cli",
      sessionKey: "project:daily:cron:dry-run",
      isOwner: true,
      workspaceRoot: P,
      sandbox: makeSandboxSpec({ writePaths: [P, R], denyReadPaths: [path.join(H, ".sponge"), S], allowReadPaths: [P] }),
      pathGrants: view(),
      requestPathApproval: approval,
    };
    const asked = (): string[] => approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
    const check = (command: string, probeWriteTargets?: string[]) =>
      gate.checkTool(tool, probeWriteTargets ? { command, probeWriteTargets } : { command }, ctx);
    return { check, approval, asked, logger };
  }

  it("T767-A1 픽스처 — 글자로 접으면 정확히 /dev/null 이고 `..` 칸이 n 개 남아 있다", () => {
    for (const { target, n } of [deepLink("ks", S), deepLink("ko", O)]) {
      expect(path.resolve(target)).toBe("/dev/null");
      expect(target.split("/").filter((e) => e === "..")).toHaveLength(n);
    }
  });

  it("PM-06 T767-A2 링크 뒤 `..` 가 커널로는 봉인이면 승인 요청 없이 거부한다", async () => {
    const { target } = deepLink("ks", S);
    const { check, approval, logger } = direct(true);
    expect((await check("true", [target])).verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
    expect(logger.snapshot().filter((e) => e.event === "bash.permission.hard_denied")).toHaveLength(1);
  });

  it("PM-04 T767-A3 링크 뒤 `..` 가 커널로는 밖이면 커널 경로로 묻고, 거절하면 거부한다", async () => {
    const { target, kernel } = deepLink("ko", O);
    const { check, approval, asked } = direct(false);
    expect((await check("true", [target])).verdict).toBe("deny");
    expect(approval).toHaveBeenCalled();
    expect(asked()).toContain(kernel);
    expect(asked()).not.toContain("/dev/null");
    expect(asked().some((p) => p.split("/").includes(".."))).toBe(false);
  });

  it("T767-A4 실제 점검 경로 — cd 링크 뒤 상대 `..` 쓰기도 커널 경로로 묻는다", async () => {
    const { kernel, n, K } = deepLink("ko", O);
    const { probe, asked } = setup();
    const { step } = await probe(`cd ${K} && echo hi > ${"../".repeat(n)}dev/null`, P);
    expect(step.writeTargets.some((t) => t.split("/").includes(".."))).toBe(true);
    expect(asked()).toContain(kernel);
  });

  it.each(["/dev/null", "/dev/stderr", "/dev/fd/1", "/dev//null", "/dev/./null", "/dev/null/"])(
    "T767-B1 `..` 없는 무해 점검 대상은 묻지 않는다 — %s",
    async (target) => {
      const { check, approval } = direct(true);
      expect((await check("true", [target])).verdict).not.toBe("deny");
      expect(approval).not.toHaveBeenCalled();
    },
  );

  it.each(["echo hi > /dev/null", "echo hi 2> /dev/stderr"])("T767-B2 실제 점검 경로의 무해 쓰기는 묻지 않는다 — %s", async (command) => {
    const { probe, approval } = setup();
    expect((await probe(command, P)).decision.verdict).not.toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it("T767-C1 링크 없는 `/x/../dev/null` 점검 대상은 같은 모양 리터럴과 판정·요청 경로가 같다", async () => {
    const probed = direct(true);
    const literal = direct(true);
    const a = await probed.check("true", ["/x/../dev/null"]);
    const b = await literal.check("echo hi > /x/../dev/null");
    expect(a.verdict).not.toBe("deny");
    expect(a.verdict).toBe(b.verdict);
    expect(new Set(probed.asked())).toEqual(new Set(literal.asked()));
  });

  it.each([["../dev/null"], ["~/x"]])("T767-D1 상대·`~` 점검 대상은 지금처럼 앞단에서 빠진다 — %s", async (target) => {
    const withTarget = direct(true);
    const without = direct(true);
    expect(await withTarget.check("true", [target])).toEqual(await without.check("true"));
    expect(withTarget.asked()).toEqual(without.asked());
  });
});
