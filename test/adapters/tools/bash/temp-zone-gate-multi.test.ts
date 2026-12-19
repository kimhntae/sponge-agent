/**
 * bash 게이트 — 임시 구역이 둘일 때(`/tmp` 와 `$TMPDIR`, 명세 PM-23). 구역 폴더 자체 규칙(#601)이 루트마다 적용된다.
 *
 * 두 실제 폴더 `R`(첫 구역)·`R2`(두 번째 구역, `$TMPDIR` 역할)와 `R2` 를 가리키는 링크 `L2` 를 만들어
 * 플랫폼과 무관하게 재현한다. 뷰의 `tempZones` 는 realpath 목록이다.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

let base: string;
let H: string;
let P: string;
let R: string;
let R2: string;
let L2: string;
let S: string;

beforeAll(() => {
  base = fs.realpathSync.native(makeTempDir("sponge-gate-multi-"));
  H = path.join(base, "h");
  P = path.join(H, ".sponge", "projects", "daily");
  R = path.join(base, "R");
  R2 = path.join(base, "R2");
  L2 = path.join(base, "L2");
  S = path.join(base, "S");
  fs.mkdirSync(P, { recursive: true });
  fs.mkdirSync(R);
  fs.mkdirSync(R2);
  fs.mkdirSync(S);
  fs.symlinkSync(R2, L2);
  fs.writeFileSync(path.join(R2, "a.txt"), "in zone");
  fs.mkdirSync(path.join(R2, "sub"));
  fs.symlinkSync(S, path.join(R2, "ssh-link"));
});

afterAll(() => {
  cleanupDir(base);
});

function spec(writePaths: readonly string[]): SandboxSpec {
  return makeSandboxSpec({
    writePaths: [...writePaths],
    denyReadPaths: [path.join(H, ".sponge"), S],
    allowReadPaths: [P],
  });
}

function view(overrides: Partial<PathGrantView> = {}): PathGrantView {
  return {
    home: P,
    ownSharedDir: null,
    sharedZone: { dir: path.join(H, ".sponge", "shared"), userSkillsDir: path.join(H, ".sponge", "shared", "skills") },
    readGrants: [],
    degraded: false,
    outsideAskable: true,
    bypass: null,
    tempZones: [R, R2],
    ...overrides,
  };
}

function setup(options: { sandbox?: SandboxSpec; pathGrants?: PathGrantView; tmpdirZone?: string } = {}) {
  const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
  const gate = new BashPermissionGate({ homeDir: H });
  const pathGrants =
    options.pathGrants ?? view(options.tmpdirZone === undefined ? {} : { tmpdirZone: options.tmpdirZone });
  const ctx: ChannelContext = {
    channelId: "c",
    channelType: "cli",
    sessionKey: "project:daily:cli",
    isOwner: true,
    workspaceRoot: P,
    sandbox: options.sandbox ?? spec([P, R, R2]),
    pathGrants,
    requestPathApproval: approval,
  };
  return { approval, check: (command: string) => gate.checkTool(tool, { command }, ctx) };
}

describe("BashPermissionGate — 구역이 둘일 때 (PM-23 /tmp 와 $TMPDIR)", () => {
  it("PM-23 GZ-1 두 번째 구역 아래 쓰기·읽기·내려받기는 승인 요청 없이 통과한다", async () => {
    const { check, approval } = setup();
    expect((await check(`echo hi > ${R2}/out.txt`)).verdict).toBe("allow");
    expect((await check(`cat ${R2}/a.txt`)).verdict).toBe("allow");
    expect((await check(`cd ${R2} && curl -o f https://example.com/x`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-23 GZ-2 두 번째 구역 폴더 자체를 이름으로 가리키는 것은 묻지 않는다", async () => {
    const { check, approval } = setup();
    expect((await check(`ls ${R2}`)).verdict).toBe("allow");
    expect((await check(`cd ${R2}`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-23 GZ-3 두 번째 구역 폴더 자체를 지우면 그 실경로로 쓰기 승인을 묻는다", async () => {
    const { check, approval } = setup();
    await check(`rm -rf ${R2}`);
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]?.[0].accesses).toEqual([{ path: R2, mode: "write" }]);
  });

  it("PM-23 GZ-4 두 번째 구역 폴더 자체를 옮기면 쓰기 승인을 묻는다", async () => {
    const { check, approval } = setup();
    await check(`mv ${R2} ${base}/moved`);
    expect(approval).toHaveBeenCalled();
    expect(approval.mock.calls[0]?.[0].accesses).toContainEqual({ path: R2, mode: "write" });
  });

  it("PM-16 PM-17 PM-23 GZ-5 구역이 열리지 않는 제3자 입력 세션은 두 번째 구역 쓰기·읽기를 묻지 않고 거부한다", async () => {
    const { check, approval } = setup({
      sandbox: spec([P]),
      pathGrants: view({ outsideAskable: false, tempZones: [] }),
    });
    expect((await check(`echo x > ${R2}/a`)).verdict).toBe("deny");
    expect((await check(`cat ${R2}/a.txt`)).verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-23 GZ-6 두 번째 구역을 가리키는 링크 이름을 지워도 같은 승인 요청이 간다", async () => {
    const { check, approval } = setup();
    await check(`rm -rf ${L2}`);
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]?.[0].accesses).toEqual([{ path: R2, mode: "write" }]);
  });

  it("PM-09 PM-23 GZ-7 구역의 상위 폴더와 접두가 같은 형제는 구역이 아니라 여전히 묻는다", async () => {
    const { check, approval } = setup();
    await check(`echo x > ${base}/other`);
    await check(`echo x > ${R2}2/a`);
    expect(approval).toHaveBeenCalledTimes(2);
  });

  it("PM-06 PM-23 GZ-8 구역 안 링크가 봉인을 가리키면 묻지 않고 거부한다", async () => {
    const { check, approval } = setup();
    expect((await check(`echo x > ${R2}/ssh-link/k`)).verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-23 GZ-9 두 번째 구역 안의 폴더를 지우는 것은 묻지 않는다", async () => {
    const { check, approval } = setup();
    expect((await check(`rm -rf ${R2}/sub`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-04 PM-23 GZ-10 `$TMPDIR` 으로 가린 폴더 자체 삭제·이동은 그 구역의 실경로로 쓰기 승인을 묻는다", async () => {
    // T-077: the gate expands a leading `$TMPDIR` / `${TMPDIR}` to the session view's `$TMPDIR` zone root
    // (`tmpdirZone`, the resolver's realpath), so the command reaches the zone-folder branch like `rm -rf <R2>` (GZ-3).
    for (const command of [
      `rm -rf "$TMPDIR"`,
      `rm -rf "\${TMPDIR}"`,
      `rm -rf $TMPDIR/`,
      `rmdir $TMPDIR`,
      `mv "\${TMPDIR}" ${base}/moved`,
    ]) {
      const { check, approval } = setup({ tmpdirZone: R2 });
      expect((await check(command)).verdict, command).toBe("deny");
      expect(approval, command).toHaveBeenCalledTimes(1);
      expect(approval.mock.calls[0]?.[0].accesses.filter((a) => a.path === R2), command).toEqual([
        { path: R2, mode: "write" },
      ]);
    }
  });

  it("PM-23 GZ-12 `$TMPDIR` 아래를 쓰고 읽고 지우는 것과 폴더를 이름으로 가리키는 것은 묻지 않는다", async () => {
    for (const command of [
      `echo hi > "$TMPDIR"/x`,
      `cat "\${TMPDIR}/a.txt"`,
      `cd "$TMPDIR"`,
      `ls $TMPDIR`,
      `rm "$TMPDIR"/x`,
      `rm -rf "$TMPDIR/sub"`,
    ]) {
      const { check, approval } = setup({ tmpdirZone: R2 });
      expect((await check(command)).verdict, command).toBe("allow");
      expect(approval, command).not.toHaveBeenCalled();
    }
  });

  it("PM-23 GZ-13 구역이 `/tmp` 하나뿐이면(풀 값 없음) 비슷한 이름의 변수와 같이 `$TMPDIR` 을 풀지 않는다", async () => {
    // No `tmpdirZone`: the zone is `/tmp` alone and `$TMPDIR` names nothing the gate can place — the same verdict
    // as before T-077. A longer name (`$TMPDIRX`, `${TMPDIR_OLD}`) is another variable even when it is set.
    const unset = setup();
    expect((await unset.check(`rm -rf "$TMPDIR"`)).verdict).toBe("allow");
    expect((await unset.check(`echo hi > "$TMPDIR"/x`)).verdict).toBe("allow");
    expect(unset.approval).not.toHaveBeenCalled();
    const similar = setup({ tmpdirZone: R2 });
    expect((await similar.check(`rm -rf "$TMPDIRX"`)).verdict).toBe("allow");
    expect((await similar.check(`rm -rf "\${TMPDIR_OLD}"`)).verdict).toBe("allow");
    expect(similar.approval).not.toHaveBeenCalled();
  });

  it("PM-23 GZ-11 한 명령의 두 조각 — 첫 구역 폴더 삭제만 묻고 두 번째 구역 이름 지정은 묻지 않는다", async () => {
    const { check, approval } = setup();
    await check(`rm -rf ${R}; ls ${R2}`);
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]?.[0].accesses).toEqual([{ path: R, mode: "write" }]);
  });
});
