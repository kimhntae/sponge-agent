/**
 * bash 게이트가 리터럴 경로의 중괄호 갈래와 wget 의 남은 쓰기 옵션을 판정한다
 * (T-1724·T-1727, 명세 PM-04·PM-06 — run 20261128_bundle-b1-shell-reading §5 G-1~G-5).
 *
 * `cat {~/.ssh,x}/id_rsa` 는 셸이 `~/.ssh/id_rsa` 를 연다 — 예전 리터럴 목록은 갈래를 펼치지 않아 `~/.ssh,x/id_rsa`
 * 만 보았다. 기대값은 realpath 로 만든다(macOS `os.tmpdir()` 자체가 링크).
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
let H: string; // 홈
let P: string; // 집
let O: string; // 밖
let SSH: string; // 봉인 역할 (~/.ssh)

beforeAll(() => {
  base = fs.realpathSync.native(makeTempDir("sponge-gate-braces-"));
  H = path.join(base, "h");
  P = path.join(H, ".sponge", "projects", "daily");
  O = path.join(base, "O");
  SSH = path.join(H, ".ssh");
  fs.mkdirSync(P, { recursive: true });
  fs.mkdirSync(O, { recursive: true });
  fs.mkdirSync(SSH, { recursive: true });
  fs.writeFileSync(path.join(SSH, "id_rsa"), "secret");
});

afterAll(() => {
  cleanupDir(base);
});

function spec(): SandboxSpec {
  return makeSandboxSpec({ writePaths: [P], denyReadPaths: [path.join(H, ".sponge"), SSH], allowReadPaths: [P] });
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
    tempZones: [],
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

describe("bash 게이트 — 중괄호 갈래·wget 쓰기 옵션 (T-1724·T-1727)", () => {
  it("PM-06 G-1 `cat {~/.ssh,x}/id_rsa` 는 승인 요청 없이 봉인 읽기로 거부한다", async () => {
    const { check, approval } = setup();
    const decision = await check("cat {~/.ssh,x}/id_rsa");
    expect(decision.verdict).toBe("deny");
    expect(decision).toMatchObject({ rule: "read-denied" });
    expect(decision.verdict === "deny" ? decision.reason : "").toContain(".ssh/id_rsa");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-04 G-2 `wget --warc-file=<밖>` 은 밖 쓰기 승인을 묻는다", async () => {
    const { check, asked } = setup();
    await check(`wget --warc-file=${O}/w https://e.x/f`);
    expect(asked()).toContain(path.join(O, "w"));
  });

  // `--rejected-log=~/x` 의 `~` 는 셸이 펼치지 않는다(상대 경로 `./~/x`, T-1715) — 봉인을 쓰는 두 꼴로 본다.
  it.each(["wget --rejected-log ~/.ssh/x https://e.x/f", "ABS"])(
    "PM-06 G-3 wget --rejected-log 로 봉인에 쓰면 승인 요청 없이 거부한다 %j",
    async (input) => {
      const { check, approval } = setup();
      const command = input === "ABS" ? `wget --rejected-log=${SSH}/x https://e.x/f` : input;
      expect((await check(command)).verdict).toBe("deny");
      expect(approval).not.toHaveBeenCalled();
    },
  );

  it("G-4 집 안 `cat {a,b}.txt` 는 묻지 않고 통과한다", async () => {
    const { check, approval } = setup();
    expect((await check("cat {a,b}.txt")).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("G-5 `rm -rf {<밖>/a,x}` 는 밖 쓰기 승인을 묻는다", async () => {
    const { check, asked } = setup();
    await check(`rm -rf {${O}/a,x}`);
    expect(asked()).toContain(path.join(O, "a"));
  });
});
