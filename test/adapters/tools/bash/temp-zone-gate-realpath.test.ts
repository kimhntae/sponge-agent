/**
 * bash 게이트의 리터럴 경로 정규화 (명세 PM-23·PM-05·PM-06) — 설계 journal 20261014_pm23-bash-tmp-realpath.
 *
 * 명령에서 뽑은 리터럴이 심볼릭 링크를 지나면(macOS `/tmp` → `/private/tmp`) realpath 로 만든
 * 스펙과 맞지 않아 임시 구역이 승인 창을 띄웠다(TC-PM-23-1·23-3 ❌, F-5). 실제 폴더 `R` 와
 * 링크 `L → R` 을 만들어 플랫폼과 무관하게 재현하고, 명령은 `L/…` 로 친다.
 *
 * 판정은 두 형태로 한다(D2): ⓐ 부모만 realpath 한 경로로 등급 전체, ⓑ 전부 realpath 한 경로로
 * 봉인 읽기 hard 만 추가. 그래서 링크 항목 자체를 지우는 `rm` 은 안쪽으로 판정되지 않고(G-7),
 * 봉인을 가리키는 파일 링크 읽기는 커널이 아니라 게이트에서 거부된다(G-5).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON, type RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { refusedPath } from "../../../helpers/refused-path.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);

// 픽스처 — 실제 파일시스템. 비교 기대값은 전부 realpath 로 만든다(`os.tmpdir()` 자체가 macOS 에선 링크).
let base: string; // realpath 된 임시 루트
let H: string; // 홈
let P: string; // 집(프로젝트 폴더)
let R: string; // 임시 구역 역할(실제 폴더, realpath)
let L: string; // R 을 가리키는 폴더 링크 — 명령은 이 경로로 친다
let S: string; // 봉인 역할(denyReadPaths)
let O: string; // 밖(어느 목록에도 없음)
let LO: string; // O 를 가리키는 폴더 링크

beforeAll(() => {
  base = fs.realpathSync.native(makeTempDir("sponge-gate-realpath-"));
  H = path.join(base, "h");
  P = path.join(H, ".sponge", "projects", "daily");
  R = path.join(base, "R");
  L = path.join(base, "L");
  S = path.join(base, "S");
  O = path.join(base, "O");
  LO = path.join(base, "LO");
  fs.mkdirSync(P, { recursive: true });
  fs.mkdirSync(R);
  fs.mkdirSync(S);
  fs.mkdirSync(O);
  fs.symlinkSync(R, L);
  fs.symlinkSync(O, LO);
  fs.writeFileSync(path.join(S, "id_rsa"), "secret");
  fs.writeFileSync(path.join(O, "f"), "outside");
  fs.writeFileSync(path.join(R, "a.txt"), "in zone");
  fs.writeFileSync(path.join(R, "x"), "in zone");
  fs.symlinkSync(S, path.join(R, "ssh")); // 구역 안 폴더 링크 → 봉인
  fs.symlinkSync(path.join(S, "id_rsa"), path.join(R, "keylink")); // 구역 안 파일 링크 → 봉인 파일
  fs.symlinkSync(path.join(R, "x"), path.join(O, "link")); // 밖에 놓인 링크 → 구역 안
  fs.symlinkSync(path.join(O, "f"), path.join(R, "zlink")); // 구역 안 링크 → 밖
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
    tempZones: [R],
    ...overrides,
  };
}

type Setup = {
  sandbox?: SandboxSpec;
  pathGrants?: PathGrantView;
  approval?: RequestPathApproval | null; // null = 승인 표면 없음(예약 실행 모양)
};

function setup(options: Setup = {}) {
  const approval = vi.fn<RequestPathApproval>(
    options.approval ?? (async () => ({ granted: false, reason: "denied" })),
  );
  const gate = new BashPermissionGate({ homeDir: H });
  const ctx: ChannelContext = {
    channelId: "c",
    channelType: "cli",
    sessionKey: "project:daily:cli",
    isOwner: true,
    workspaceRoot: P,
    sandbox: options.sandbox ?? spec([P, R]),
    pathGrants: options.pathGrants ?? view(),
    // `null` = no approval surface (the shape of a scheduled run): the mock exists but is not wired.
    ...(options.approval === null ? {} : { requestPathApproval: approval }),
  };
  return {
    approval,
    check: (command: string) => gate.checkTool(tool, { command }, ctx),
  };
}

describe("BashPermissionGate — 리터럴 경로 정규화 (PM-23)", () => {
  it("PM-23 G-1 링크로 친 구역 경로의 쓰기·읽기는 승인 요청 없이 통과한다", async () => {
    const { check, approval } = setup();
    expect((await check(`echo hi > ${L}/a.txt`)).verdict).toBe("allow");
    expect((await check(`cat ${L}/a.txt`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "darwin")(
    "PM-23 G-2 macOS 에서 `/tmp/…` 리터럴은 `/private/tmp` 구역으로 판정된다 (F-5 회귀)",
    async () => {
      const realTmp = fs.realpathSync.native("/tmp");
      const { check, approval } = setup({
        sandbox: spec([P, realTmp]),
        pathGrants: view({ tempZones: [realTmp] }),
      });
      const dir = `/tmp/sponge-g2-${process.pid}`;
      expect((await check(`echo hi > ${dir}/a.txt`)).verdict).toBe("allow");
      expect((await check(`cat ${dir}/a.txt`)).verdict).toBe("allow");
      expect((await check(`cd ${dir} && python3 a.py`)).verdict).toBe("allow");
      expect(approval).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "PM-23 G-2b 승인 표면이 없는 세션(예약 실행)에서도 `/tmp/…` 리터럴 쓰기는 거부가 아니다",
    async () => {
      const realTmp = fs.realpathSync.native("/tmp");
      const { check } = setup({
        sandbox: spec([P, realTmp]),
        pathGrants: view({ tempZones: [realTmp] }),
        approval: null,
      });
      const dir = `/tmp/sponge-g2b-${process.pid}`;
      const result = await check(`mkdir -p ${dir} && date > ${dir}/cron.txt`);
      expect(result.verdict).toBe("allow");
    },
  );

  it("PM-05 G-3 링크로 친 밖 경로는 한 번 묻고, 승인 요청과 한 번 승인 경로가 실경로 형태다", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const { check } = setup({ approval });
    const result = await check(`echo x > ${LO}/c.txt`);
    expect(result.verdict).toBe("allow");
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]?.[0].accesses).toEqual([{ path: path.join(O, "c.txt"), mode: "write" }]);
    expect(result).toMatchObject({ oneShotWritePaths: [path.join(O, "c.txt")] });
  });

  it("PM-06 PM-23 G-4 구역 안 폴더 링크로 봉인에 닿는 읽기·쓰기는 승인 요청 없이 거부된다", async () => {
    const { check, approval } = setup();
    const read = await check(`cat ${L}/ssh/id_rsa`);
    expect(read.verdict).toBe("deny");
    // T-074: the reason names the link as written — never the sealed folder it resolves to.
    expect(read.verdict === "deny" && read.reason).toBe(APPROVAL_DENY_REASON.hard + refusedPath(`${L}/ssh/id_rsa`));
    expect(JSON.stringify(read)).not.toContain(S);
    const write = await check(`echo x > ${L}/ssh/k`);
    expect(write.verdict).toBe("deny");
    expect(write.verdict === "deny" && write.reason).toBe(APPROVAL_DENY_REASON.hard + refusedPath(`${L}/ssh/k`));
    expect(JSON.stringify(write)).not.toContain(S);
    expect(approval).not.toHaveBeenCalled();
  });

  it("C19 링크 폴더 아래 쓰기 거부 — 문구는 쓴 링크 경로, 로그 targets 는 판정한 실경로 (T-074)", async () => {
    // A write-protected folder C (not read-sealed) reached through a link inside home: the tier is judged on the
    // parent-resolved path C/f, so the log and the reason carry different shapes of the same access.
    const C = path.join(base, "C19");
    const link = path.join(P, "c19-link");
    fs.mkdirSync(C, { recursive: true });
    fs.symlinkSync(C, link);
    try {
      const logger = new InMemoryStructuredLogger();
      const gate = new BashPermissionGate({ homeDir: base, logger });
      const ctx: ChannelContext = {
        channelId: "c",
        channelType: "cli",
        sessionKey: "project:daily:cli",
        isOwner: true,
        workspaceRoot: P,
        sandbox: { ...spec([P, R]), denyWritePaths: [C] },
        pathGrants: view(),
      };
      const result = await gate.checkTool(tool, { command: `echo x > ${link}/f` }, ctx);
      expect(result).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.hard + refusedPath(`${link}/f`), rule: "write-carved-out" });
      expect(JSON.stringify(result)).not.toContain("C19/f");
      const logged = logger.snapshot().find((e) => e.event === "bash.permission.hard_denied");
      expect(logged?.["targets"]).toEqual([`~/C19/f`]);
    } finally {
      fs.rmSync(link);
    }
  });

  it("PM-06 PM-23 G-5 구역 안 파일 링크가 봉인 파일을 가리키면 읽기도, 쓰기로 추정되는 명령도 거부된다", async () => {
    const { check, approval } = setup();
    const read = await check(`cat ${L}/keylink`);
    expect(read.verdict).toBe("deny");
    expect(read.verdict === "deny" && read.reason).toBe(APPROVAL_DENY_REASON.hard + refusedPath(`${L}/keylink`));
    expect(JSON.stringify(read)).not.toContain(S);
    const copy = await check(`cp ${L}/keylink ./x`);
    expect(copy.verdict).toBe("deny");
    expect(copy.verdict === "deny" && copy.reason).toBe(APPROVAL_DENY_REASON.hard + refusedPath(`${L}/keylink`));
    expect(JSON.stringify(copy)).not.toContain(S);
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-06 PM-14 G-6 bypass 를 켜도 봉인 링크 읽기는 거부된다", async () => {
    const { check, approval } = setup({ pathGrants: view({ bypass: { persistenceRoots: [] } }) });
    expect((await check(`cat ${L}/ssh/id_rsa`)).verdict).toBe("deny");
    expect((await check(`cat ${L}/keylink`)).verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-05 PM-23 G-7 링크 항목 자체를 지우는 명령은 링크가 놓인 곳으로 판정된다", async () => {
    const { check, approval } = setup();
    // ⓐ 밖에 놓인 링크(→ 구역 안): 밖 쓰기이므로 승인 창이 그대로 뜬다
    const outsideLink = await check(`rm ${O}/link`);
    expect(outsideLink.verdict).toBe("deny");
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]?.[0].accesses).toEqual([{ path: path.join(O, "link"), mode: "write" }]);
    // ⓑ 구역 안 링크(→ 밖): 구역 안 항목 삭제이므로 묻지 않는다
    expect((await check(`rm ${L}/zlink`)).verdict).toBe("allow");
    expect(approval).toHaveBeenCalledTimes(1);
  });

  it("PM-23 PM-05 GL-13 구역 안 링크가 밖을 가리키면 링크 대상을 직접 적은 것처럼 묻는다 (T-135)", async () => {
    const { check, approval } = setup();
    // 구역 안 링크(→ 밖 파일) 읽기: 예전에는 구역 안 읽기로 통과했다 — 이제 밖 실경로로 읽기 승인을 묻는다
    expect((await check(`cat ${L}/zlink`)).verdict).toBe("deny");
    expect(approval.mock.calls.map((call) => call[0].accesses)).toEqual([[{ path: path.join(O, "f"), mode: "read" }]]);
    // 밖에 놓인 링크(→ 구역 안 파일): 링크 항목 자리(밖)의 읽기 승인은 지금 그대로이고, 대상(구역)은 요청을 더하지 않는다
    expect((await check(`cat ${O}/link`)).verdict).toBe("deny");
    expect(approval.mock.calls[1]?.[0].accesses).toEqual([{ path: path.join(O, "link"), mode: "read" }]);
  });

  it("PM-23 PM-05 G-8 없는 하위는 통과하고, 형제·상위 폴더는 여전히 승인 요청이 간다", async () => {
    const { check, approval } = setup();
    expect((await check(`echo x > ${L}/new/dir/f`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
    await check(`echo x > ${base}/R-sib/f`);
    expect(approval).toHaveBeenCalledTimes(1);
    await check(`echo x > ${base}/f`);
    expect(approval).toHaveBeenCalledTimes(2);
  });

  it("PM-17 G-9 제3자 입력 세션에서는 구역이 없고 링크 경로 읽기도 승인 없이 거부된다", async () => {
    const { check, approval } = setup({
      sandbox: spec([P]),
      pathGrants: view({ outsideAskable: false, tempZones: [] }),
    });
    expect((await check(`cat ${L}/a.txt`)).verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });
});

/**
 * 구역 폴더 자체를 리터럴로 친다 (명세 PM-23, 설계 20261016_tmp-root-literal-zone). 링크 `L → R` 의 `L` 이
 * macOS 의 `/tmp` 모양, `R` 이 Linux 의 실폴더 모양이다. 판정만 하고 명령은 실행하지 않는다.
 */
describe("BashPermissionGate — 구역 폴더 자체 리터럴 (PM-23)", () => {
  it("PM-23 G-10 링크로 친 구역 루트를 이름으로 가리키는 명령은 승인 요청 없이 통과한다", async () => {
    const { check, approval } = setup();
    for (const command of [`cd ${L}`, `ls ${L}`, `ls ${L}/`]) {
      expect((await check(command)).verdict, command).toBe("allow");
    }
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-23 G-10b 쓰기로 추정되는 명령에 섞인 구역 루트도 통과한다 (실사용 재현)", async () => {
    const { check, approval } = setup();
    expect((await check(`cd ${L}; curl -sS https://example.com -o page.html`)).verdict).toBe("allow");
    expect((await check(`cd ${L} && echo x > out.txt`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-05 PM-23 G-11 구역 루트 삭제는 같은 승인 요청으로 묻고, 요청 경로가 실경로 형태다", async () => {
    const { check, approval } = setup();
    const result = await check(`rm -rf ${L}`);
    expect(result.verdict).toBe("deny");
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]?.[0].accesses).toEqual([{ path: R, mode: "write" }]);
  });

  it.each([
    [(): string => `mv ${L} ${base}/L2`],
    [(): string => `rmdir ${L}`],
    [(): string => `sudo rm -rf ${L}`],
    [(): string => `rm -rf ${L}/`],
  ])("PM-23 G-11b 이동·다른 동사·접두어도 구역 루트를 묻는다 (%#)", async (build) => {
    const { check, approval } = setup();
    await check(build());
    expect(approval).toHaveBeenCalled();
    const asked = approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
    expect(asked).toContain(R);
  });

  it("PM-14 PM-23 G-12 bypass 를 켜도 구역 루트 삭제는 묻고, 이름 가리키기는 그대로 통과한다", async () => {
    const { check, approval } = setup({ pathGrants: view({ bypass: { persistenceRoots: [] } }) });
    expect((await check(`cd ${L}`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
    await check(`rm -rf ${L}`);
    expect(approval).toHaveBeenCalledTimes(1);
  });

  it("PM-11 PM-23 G-13a 승인 표면이 없는 세션(예약 실행)에서 구역 루트 삭제는 거부된다", async () => {
    const { check } = setup({ approval: null });
    expect((await check(`rm -rf ${L}`)).verdict).toBe("deny");
  });

  it("PM-23 G-13b 승인 표면이 없는 세션에서도 구역 루트를 이름으로 가리키는 것은 거부가 아니다", async () => {
    const { check } = setup({ approval: null });
    expect((await check(`cd ${L}; echo x > out.txt`)).verdict).toBe("allow");
  });

  it("PM-06 PM-23 G-14 구역 루트가 봉인 읽기 목록에도 있으면 봉인이 이긴다 (승인 요청 없이 거부)", async () => {
    const sealed = { ...spec([P, R]), denyReadPaths: [...spec([P, R]).denyReadPaths, R] };
    const { check, approval } = setup({ sandbox: sealed });
    const result = await check(`ls ${L}`);
    expect(result.verdict).toBe("deny");
    // The link name as written, not the zone's real folder R (T-074).
    expect(result.verdict === "deny" && result.reason).toBe(APPROVAL_DENY_REASON.hard + refusedPath(L));
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-17 PM-23 G-15 구역이 없는 세션(제3자 입력)에서는 루트 특례가 적용되지 않는다", async () => {
    const { check, approval } = setup({
      sandbox: spec([P]),
      pathGrants: view({ outsideAskable: false, tempZones: [] }),
    });
    expect((await check(`ls ${L}`)).verdict).toBe("deny");
    expect((await check(`cd ${L}`)).verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-23 G-16 구역 안 삭제는 루트 특례와 무관하게 그대로 자유다", async () => {
    const { check, approval } = setup();
    expect((await check(`rm -rf ${L}/x`)).verdict).toBe("allow");
    expect((await check(`rm -rf ${R}/x`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-23 G-17 조각 경계: 삭제 조각의 루트만 묻고 다른 조각의 루트는 묻지 않는다", async () => {
    const first = setup();
    await first.check(`cd ${L}; rm -rf ${L}`);
    expect(first.approval).toHaveBeenCalledTimes(1);
    const second = setup();
    await second.check(`rm -rf ${L}/x; cd ${L}`);
    expect(second.approval).not.toHaveBeenCalled();
  });

  it("PM-23 G-19a Linux 모양(실폴더 루트): 이름으로 가리키는 명령은 통과한다", async () => {
    const { check, approval } = setup();
    expect((await check(`cd ${R}`)).verdict).toBe("allow");
    expect((await check(`ls ${R}`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-23 G-19b Linux 모양(실폴더 루트): 삭제·이동은 묻는다 (예전에는 묻지 않던 갭)", async () => {
    for (const command of [`rm -rf ${R}`, `mv ${R} ${R}2`]) {
      const { check, approval } = setup();
      await check(command);
      expect(approval, command).toHaveBeenCalled();
      const asked = approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
      expect(asked, command).toContain(R);
    }
  });

  describe.skipIf(process.platform !== "darwin")("macOS 실제 /tmp", () => {
    const realTmp = (): string => fs.realpathSync.native("/tmp");

    it("PM-23 G-18a `cd /tmp; curl …` 은 승인 요청 없이 통과한다 (실사용 재현)", async () => {
      const { check, approval } = setup({
        sandbox: spec([P, realTmp()]),
        pathGrants: view({ tempZones: [realTmp()] }),
      });
      expect((await check(`cd /tmp; curl -sS https://example.com -o page.html`)).verdict).toBe("allow");
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-23 G-18b `rm -rf /tmp`·`mv /tmp /x` 는 묻는다 — 판정만 하고 실행하지 않는다", async () => {
      for (const command of ["rm -rf /tmp", "mv /tmp /x"]) {
        const { check, approval } = setup({
          sandbox: spec([P, realTmp()]),
          pathGrants: view({ tempZones: [realTmp()] }),
        });
        await check(command);
        expect(approval, command).toHaveBeenCalled();
        const asked = approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
        expect(asked, command).toContain(realTmp());
      }
    });

    // T-1584: 공유 명령 해석으로 감싼 rm·mv 도 삭제·이동 피연산자로 읽힌다 — 전에는 `nohup`·`nice`·`then` 뒤가 빠졌다.
    it("PM-23 T1 감싼 rm·mv 로 /tmp 자체를 지우거나 옮겨도 승인 요청이 간다", async () => {
      for (const command of ["nohup rm -rf /tmp", "nice mv /tmp /x", "if true; then rm -rf /tmp; fi"]) {
        const { check, approval } = setup({
          sandbox: spec([P, realTmp()]),
          pathGrants: view({ tempZones: [realTmp()] }),
        });
        await check(command);
        const asked = approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
        expect(asked, command).toContain(realTmp());
      }
    });

    // T-631: 삭제 대상을 공유 렉서로 읽어 따옴표·중괄호·치환 안의 `rm` 도 구역 폴더 삭제로 본다.
    // T-1109 (user decision 1): `bash -c "rm -rf /tmp"` is program text, no longer read by this gate. An `rm` of
    // that shape meets the elevated-exec policy outside this gate (the quoted-command gap of `mv` is T-1110).
    it("PM-23 B-3 중괄호·치환 안 명령으로 /tmp 를 지워도 승인 요청이 간다", async () => {
      for (const command of ["{ rm -rf /tmp; }", "echo $(rm -rf /tmp)"]) {
        const { check, approval } = setup({
          sandbox: spec([P, realTmp()]),
          pathGrants: view({ tempZones: [realTmp()] }),
        });
        await check(command);
        const asked = approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
        expect(asked, command).toContain(realTmp());
      }
    });

    it("PM-23 B-4 cd /tmp; … 와 따옴표 안 공백 경로 읽기는 여전히 묻지 않는다", async () => {
      for (const command of ["cd /tmp; curl -o a.txt https://x", 'cat "/tmp/a b"']) {
        const { check, approval } = setup({
          sandbox: spec([P, realTmp()]),
          pathGrants: view({ tempZones: [realTmp()] }),
        });
        expect((await check(command)).verdict, command).toBe("allow");
        expect(approval, command).not.toHaveBeenCalled();
      }
    });
  });
});

/**
 * T-1593 — 임시 구역 폴더 자체가 `mv` 의 **목적지**면 구역 안에 쓰는 것이라 묻지 않는다(PM-23 — 승인 대상은 폴더 자체의
 * 삭제·이동뿐). 원본이면 G-18b·G-19b 처럼 묻는다. 목적지를 확정할 수 없으면 지금 판정(묻는다)을 유지한다.
 * 설계 §5 의 G-19a~d 는 이 파일에 이미 있는 번호라 G-20a~e 로 붙였다.
 */
describe("BashPermissionGate — mv 목적지가 임시 구역 폴더 (T-1593)", () => {
  const src = (): string => path.join(P, "report.txt");
  const askedPaths = (approval: ReturnType<typeof setup>["approval"]): string[] =>
    approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));
  const INTO_ZONE = (zone: string): string[] => [
    `mv ${src()} ${zone}`,
    `mv ${src()} ${zone}/`,
    `mv -t ${zone} ${src()}`,
    `mv --target-directory=${zone} ${src()}`,
    `mv ${src()} ${zone} 2>&1`,
    `nohup mv ${src()} ${zone}`,
    `if true; then mv ${src()} ${zone}; fi`,
  ];

  it("PM-23 G-20a 구역 폴더(링크·실폴더) 안으로 옮겨 넣으면 묻지 않는다", async () => {
    for (const command of [...INTO_ZONE(L), ...INTO_ZONE(R)]) {
      const { check, approval } = setup();
      expect((await check(command)).verdict, command).toBe("allow");
      expect(approval, command).not.toHaveBeenCalled();
    }
    const { check, approval } = setup({ pathGrants: view({ tmpdirZone: R }) });
    expect((await check(`mv ${src()} "$TMPDIR"`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-11 PM-23 G-20b 승인 표면이 없어도(예약 실행 모양) 통과한다", async () => {
    for (const command of INTO_ZONE(L)) {
      const { check } = setup({ approval: null });
      expect((await check(command)).verdict, command).toBe("allow");
    }
  });

  it("PM-23 G-20c 구역 폴더가 원본이거나 목적지를 확정할 수 없으면 그대로 묻는다", async () => {
    for (const command of [`mv -t ${O} ${L}`, `mv -T ${src()} ${L}`, `mv ${src()} ${L} "$X"`, `mv ${L} ${O}/moved`]) {
      const { check, approval } = setup();
      await check(command);
      expect(askedPaths(approval), command).toContain(R);
      const { check: noSurface } = setup({ approval: null });
      expect((await noSurface(command)).verdict, command).toBe("deny");
    }
  });

  it("PM-23 G-20d 구역 안 경로로 옮기기·복사는 지금처럼 묻지 않는다", async () => {
    for (const command of [`mv ${src()} ${L}/report.txt`, `cp ${src()} ${L}`]) {
      const { check, approval } = setup();
      expect((await check(command)).verdict, command).toBe("allow");
      expect(approval, command).not.toHaveBeenCalled();
    }
  });

  it("PM-04 PM-06 G-20e 목적지는 계속 명시적 쓰기다 — 밖은 묻고 봉인은 묻지 않고 거부", async () => {
    const outside = setup();
    expect((await outside.check(`mv ${src()} ${O}`)).verdict).toBe("deny");
    expect(outside.approval.mock.calls.flatMap((call) => call[0].accesses)).toEqual([{ path: O, mode: "write" }]);
    const sealed = setup();
    expect((await sealed.check(`mv ${src()} ${S}`)).verdict).toBe("deny");
    expect(sealed.approval).not.toHaveBeenCalled();
  });

  describe.skipIf(process.platform !== "darwin")("macOS 실제 /tmp", () => {
    const realTmp = (): string => fs.realpathSync.native("/tmp");

    it("PM-23 G-20f `mv x /tmp`·`/tmp/`·`-t /tmp` 는 묻지 않고, `mv /tmp /x` 는 묻는다", async () => {
      const zone = { sandbox: spec([P, realTmp()]), pathGrants: view({ tempZones: [realTmp()] }) };
      for (const command of [`mv ${src()} /tmp`, `mv ${src()} /tmp/`, `mv -t /tmp ${src()}`]) {
        const { check, approval } = setup(zone);
        expect((await check(command)).verdict, command).toBe("allow");
        expect(approval, command).not.toHaveBeenCalled();
      }
      const { check, approval } = setup(zone);
      await check("mv /tmp /x");
      expect(askedPaths(approval)).toContain(realTmp());
    });
  });
});

// T-1717: 제거 목록은 중괄호 갈래를 펼쳐 읽고, 펼쳐서만 나오는 제거 경로도 게이트가 판정한다 — 리터럴 목록은
// 렉서가 낱말을 끊은 그대로다(T-1708). T-1715: 옵션에 붙은 `~` 값은 상대 경로라 집 경로를 묻지 않는다.
describe("BashPermissionGate — 중괄호 갈래 제거·붙은 ~ (T-1717·T-1715)", () => {
  const askedPaths = (approval: ReturnType<typeof setup>["approval"]): string[] =>
    approval.mock.calls.flatMap((call) => call[0].accesses.map((a) => a.path));

  it("PM-05 G1 T-1717 갈래 안의 밖 제거 경로는 승인 요청이 간다", async () => {
    const { check, approval } = setup();
    expect((await check(`rm -rf {${O}/f,x}`)).verdict).toBe("deny");
    expect(askedPaths(approval)).toContain(path.join(O, "f"));
  });

  it("PM-23 G2 T-1717 갈래 안의 구역 폴더 자체 삭제는 펼쳐 쓴 명령처럼 묻는다", async () => {
    for (const command of [`rm -rf {${L},x}`, `rm -rf ${L} x`]) {
      const { check, approval } = setup();
      expect((await check(command)).verdict, command).toBe("deny");
      expect(askedPaths(approval), command).toContain(R);
    }
  });

  it("PM-23 G3 T-1717 갈래 안의 구역 안 제거는 묻지 않는다", async () => {
    const { check, approval } = setup();
    expect((await check(`rm -rf {${L}/a.txt,${L}/x}`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-05 G4 T-1717 집 안 상대 경로 갈래는 묻지 않는다", async () => {
    for (const command of ["rm -rf {a,b}", "rm -rf a b"]) {
      const { check, approval } = setup();
      expect((await check(command)).verdict, command).toBe("allow");
      expect(approval, command).not.toHaveBeenCalled();
    }
  });

  it("PM-14 G5 T-1717 bypass 에서도 갈래 안의 봉인 경로 삭제는 묻지 않고 거부한다", async () => {
    const { check, approval } = setup({ pathGrants: view({ bypass: { persistenceRoots: [] } }) });
    expect((await check(`rm -rf {${S}/id_rsa,y}`)).verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-07 G6 T-1715 옵션에 붙은 ~ 값은 집 경로 승인을 묻지 않는다", async () => {
    const { check, approval } = setup();
    expect((await check("curl --output=~/f https://e.x")).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-14 G7 T-1717 bypass 에서는 갈래 안의 밖 제거도 묻지 않는다", async () => {
    const { check, approval } = setup({ pathGrants: view({ bypass: { persistenceRoots: [] } }) });
    expect((await check(`rm -rf {${O}/f,x}`)).verdict).toBe("allow");
    expect(approval).not.toHaveBeenCalled();
  });
});
