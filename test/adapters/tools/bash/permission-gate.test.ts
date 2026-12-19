/**
 * bash 권한 게이트 — 등급 입력이 없으면 묻지 않고 거부하고(명세 PM-11), 있으면 하드 차단 선판정 → 등급 판정.
 * run 20261014_bash-gate-require-tier-inputs §5 C1~C8 · T-A45~A47(픽스처에 등급 입력 추가).
 *
 * 등급 판정 자체(밖 경로의 승인 창·임시 구역·bypass)는 permission-gate-tier.test.ts · temp-zone-gate*.test.ts 가 본다.
 */
import { describe, it, expect, vi } from "vitest";
import { BashPermissionGate, type BashGateInput } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { ToolDefinition } from "../../../../src/contracts/tools/registry.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON, type RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { refusedPath } from "../../../helpers/refused-path.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const tool: ToolDefinition = defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY);
const bare: ChannelContext = { channelId: "cli", channelType: "cli", sessionKey: "project:main:cli", isOwner: false };

// 실재하지 않는 루트 — `/home` 은 macOS 에서 `/System/Volumes/Data/home` 으로 가는 링크라
// 게이트가 리터럴을 realpath 로 정규화하면(2026-10-14) 이 미정규화 픽스처 스펙과 어긋난다.
// 운영 스펙은 리졸버가 realpath 로 만든다(`normalizeSandboxSpec`). 기대값은 그대로다.
const H = "/h/u";
const D = `${H}/.sponge`;
const P = `${D}/projects/daily`;
const spec: SandboxSpec = makeSandboxSpec({
  writePaths: [P],
  denyReadPaths: [D, `${H}/.ssh`],
  allowReadPaths: [P, `${D}/skills`],
});
const view: PathGrantView = {
  home: P,
  ownSharedDir: null,
  sharedZone: { dir: `${D}/shared`, userSkillsDir: `${D}/shared/skills` },
  readGrants: [],
  degraded: false,
  outsideAskable: true,
  bypass: null,
  tempZones: [],
};

function input(command: string) {
  return { command };
}

function makeLogger() {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const record = (event: string, fields: Record<string, unknown> = {}) => events.push({ event, fields });
  return {
    events,
    logger: { debug: record, info: record, warn: record, error: record, child: () => undefined } as never,
  };
}

/** 등급 입력이 모두 있는 소유자 컨텍스트 — 운영 조립이 넘기는 모양. */
function bounded(approval?: RequestPathApproval, overrides: Partial<ChannelContext> = {}): ChannelContext {
  return {
    ...bare,
    isOwner: true,
    workspaceRoot: P,
    sandbox: spec,
    pathGrants: view,
    ...(approval ? { requestPathApproval: approval } : {}),
    ...overrides,
  };
}

describe("배시 권한 게이트", () => {
  /**
   * 등급 입력(sandbox·pathGrants)이 없는 조립 — 운영 조립은 항상 둘을 넘기므로 테스트나 배선 실수다.
   * 판정 근거가 없으니 아무것도 판정하지 않는다: 집 안도 밖도, 승인 요청 없이 거부한다.
   */
  describe("등급 입력 없는 조립 — 묻지 않고 거부 (PM-11)", () => {
    const noBoundary = (verdict: unknown) =>
      expect(verdict).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.noBoundary });

    it("C1 PM-11 등급 입력이 없으면 집 안 명령도 묻지 않고 거부", async () => {
      const approval = vi.fn<RequestPathApproval>();
      const gate = new BashPermissionGate({ homeDir: H });
      noBoundary(await gate.checkTool(tool, input("ls -la"), { ...bare, workspaceRoot: P, requestPathApproval: approval }));
      expect(approval).not.toHaveBeenCalled();
    });

    it("C2 PM-11 PM-05 등급 입력이 없으면 밖 명령도 승인 요청 없이 거부", async () => {
      const approval = vi.fn<RequestPathApproval>();
      const gate = new BashPermissionGate({ homeDir: H });
      for (const command of ["cat /etc/hosts", "cat ~/.zshrc"]) {
        noBoundary(await gate.checkTool(tool, input(command), { ...bare, workspaceRoot: P, requestPathApproval: approval }));
      }
      expect(approval).not.toHaveBeenCalled();
    });

    it("C3 PM-11 sandbox 만 있고 pathGrants 가 없으면 거부", async () => {
      const approval = vi.fn<RequestPathApproval>();
      const gate = new BashPermissionGate({ homeDir: H });
      const ctx: ChannelContext = { ...bare, isOwner: true, workspaceRoot: P, sandbox: spec, requestPathApproval: approval };
      noBoundary(await gate.checkTool(tool, input(`cat ${P}/a.txt`), ctx));
      noBoundary(await gate.checkTool(tool, input("cat /o/x"), ctx));
      expect(approval).not.toHaveBeenCalled();
    });

    it("C4 pathGrants 만 있고 sandbox 가 없으면 거부", async () => {
      const approval = vi.fn<RequestPathApproval>();
      const gate = new BashPermissionGate({ homeDir: H });
      const ctx: ChannelContext = { ...bare, isOwner: true, workspaceRoot: P, pathGrants: view, requestPathApproval: approval };
      noBoundary(await gate.checkTool(tool, input(`cat ${P}/a.txt`), ctx));
      expect(approval).not.toHaveBeenCalled();
    });

    it("C5 거부 로그는 bash.permission.denied 한 건, reason no-boundary — bashMode·mode 필드는 없다(모드 폐지)", async () => {
      const { events, logger } = makeLogger();
      const gate = new BashPermissionGate({ homeDir: H, logger });
      await gate.checkTool(tool, input("ls -la"), { ...bare, workspaceRoot: P });
      const denied = events.filter((e) => e.event === "bash.permission.denied");
      expect(denied).toHaveLength(1);
      expect(denied[0]!.fields["reason"]).toBe("no-boundary");
      expect(denied[0]!.fields).not.toHaveProperty("bashMode");
      expect(denied[0]!.fields).not.toHaveProperty("mode");
      expect(events.some((e) => e.event === "bash.permission.hard_denied")).toBe(false);
    });

    it("C6 등급 입력이 없으면 하드 차단 대상 경로도 같은 사유로 거부한다 — 선판정에 쓸 근거가 없다", async () => {
      const approval = vi.fn<RequestPathApproval>();
      const { events, logger } = makeLogger();
      const gate = new BashPermissionGate({ homeDir: H, logger });
      noBoundary(await gate.checkTool(tool, input(`cat ${D}/sessions.json`), { ...bare, requestPathApproval: approval }));
      expect(approval).not.toHaveBeenCalled();
      expect(events.some((e) => e.event === "bash.permission.hard_denied")).toBe(false);
    });

    it("C8 null 입력도 throw 하지 않고 거부한다", async () => {
      const gate = new BashPermissionGate({ homeDir: H });
      noBoundary(await gate.checkTool(tool, null as unknown as BashGateInput, bare));
    });
  });

  describe("잘못된 입력 처리 — 경계 있음", () => {
    it("C7 command 없으면 빈 문자열로 처리한다 (이탈할 경로가 없어 허용)", async () => {
      const gate = new BashPermissionGate({ homeDir: H });
      expect(await gate.checkTool(tool, {}, bounded())).toEqual({ verdict: "allow" });
    });

    it("C7 null 입력을 빈 문자열로 처리한다 (throw하지 않는다)", async () => {
      const gate = new BashPermissionGate({ homeDir: H });
      expect(await gate.checkTool(tool, null as unknown as BashGateInput, bounded())).toEqual({ verdict: "allow" });
    });
  });
});

/**
 * 하드 차단 선판정 — 봉인·자격증명을 가리키는 리터럴 경로는 승인 없이 거부
 * (project-fs-boundary D-A4, 합격선 (g), 명세 PM-06). 승인 함수가 허용하는 세션이어도 열리지 않는다.
 */
describe("배시 권한 게이트 — 하드 차단 선판정", () => {
  const hardCommands = [
    `cat ${D}/sessions.json`,
    "cat ~/.sponge/gateway.log",
    "cat $HOME/.ssh/x",
    'cat "${HOME}/.ssh/x"',
  ];
  const granting = () => vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));

  it.each(hardCommands)("PM-06 T-A45 — %s → 승인 없이 거부", async (command) => {
    const approval = granting();
    const { events, logger } = makeLogger();
    const gate = new BashPermissionGate({ homeDir: H, logger });
    const result = await gate.checkTool(tool, input(command), bounded(approval));
    expect(result.verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
    const hard = events.filter((e) => e.event === "bash.permission.hard_denied");
    expect(hard).toHaveLength(1);
    // T-070: the refused path is logged home-collapsed (it was rule-only before the log carried targets).
    expect(hard[0]!.fields.targets).toHaveLength(1);
    expect(JSON.stringify(hard)).not.toContain(H);
  });

  it("T-A46 PM-05 일반 밖 경로는 파일 도구와 같은 승인 요청을 탄다", async () => {
    const approval = granting();
    const { events, logger } = makeLogger();
    const gate = new BashPermissionGate({ homeDir: H, logger });
    expect((await gate.checkTool(tool, input("echo x > /o/x"), bounded(approval))).verdict).toBe("allow");
    expect(approval).toHaveBeenCalledTimes(1);
    expect(approval.mock.calls[0]![0]).toMatchObject({ kind: "bash", toolName: "bash", command: "echo x > /o/x" });
    expect(events.some((e) => e.event === "bash.permission.hard_denied")).toBe(false);
  });

  it("PM-02 T-A47 집 안 경로는 선판정에 걸리지 않는다 — 승인 없이 허용", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
    const gate = new BashPermissionGate({ homeDir: H });
    expect(await gate.checkTool(tool, input(`cat ${P}/a.txt`), bounded(approval))).toEqual({ verdict: "allow" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("PM-06 리다이렉트 접두를 벗겨 봉인 쓰기도 승인 없이 거부한다", async () => {
    const approval = granting();
    const gate = new BashPermissionGate({ homeDir: H });
    const result = await gate.checkTool(tool, input(`echo x >${D}/cron-jobs.json`), bounded(approval));
    expect(result.verdict).toBe("deny");
    expect(approval).not.toHaveBeenCalled();
  });

  it.each([`cat ${D}/skills/foo/SKILL.md`, "cat ./a.txt"])(
    "PM-06 봉인 안의 재허용 구역·상대 경로는 선판정에 걸리지 않는다 — %s",
    async (command) => {
      const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
      const { events, logger } = makeLogger();
      const gate = new BashPermissionGate({ homeDir: H, logger });
      expect(await gate.checkTool(tool, input(command), bounded(approval))).toEqual({ verdict: "allow" });
      expect(approval).not.toHaveBeenCalled();
      expect(events.some((e) => e.event === "bash.permission.hard_denied")).toBe(false);
    },
  );

  /**
   * T-071 — `..` relative tokens are not resolved by the string check: their base is the shell's current
   * directory, which the gate cannot know. The kernel judges the real path (sandbox-poc K-DD-1~3).
   */
  describe("`..` 상대 토큰은 문자열 선판정에서 풀지 않는다 (T-071)", () => {
    const run = async (command: string) => {
      const approval = granting();
      const { events, logger } = makeLogger();
      const gate = new BashPermissionGate({ homeDir: H, logger });
      const result = await gate.checkTool(tool, input(command), bounded(approval));
      return { result, approval, events };
    };
    const hardDenied = (events: ReturnType<typeof makeLogger>["events"]) =>
      events.filter((e) => e.event === "bash.permission.hard_denied");

    it("PM-06 G-1 `cat ../news/x` 는 게이트를 통과한다 — 승인 창·hard_denied 없음, 막는 것은 커널", async () => {
      const { result, approval, events } = await run("cat ../news/x");
      expect(result).toEqual({ verdict: "allow" });
      expect(approval).not.toHaveBeenCalled();
      expect(hardDenied(events)).toHaveLength(0);
    });

    it("G-2 실사용 명령 — 집 안 하위 폴더로 cd 한 뒤 cd .. 는 거부되지 않는다", async () => {
      const { result, approval, events } = await run(`cd ${P}/scripts && python3 run.py && cd .. && ls`);
      expect(result).toEqual({ verdict: "allow" });
      expect(approval).not.toHaveBeenCalled();
      expect(events.filter((e) => e.event.startsWith("bash.permission."))).toHaveLength(0);
    });

    it("PM-12 G-3 봉인도 집도 아닌 밖을 `..` 로 읽는 명령은 승인 없이 통과한다", async () => {
      const { result, approval } = await run("cat ../../../o/x");
      expect(result).toEqual({ verdict: "allow" });
      expect(approval).not.toHaveBeenCalled();
    });

    it("PM-06 G-4 `..` 토큰이 섞여도 봉인 리터럴 판정은 지워지지 않는다", async () => {
      const { result, approval, events } = await run("cd .. && cat ~/.ssh/x");
      expect(result.verdict).toBe("deny");
      expect(approval).not.toHaveBeenCalled();
      const hard = hardDenied(events);
      expect(hard).toHaveLength(1);
      expect(hard[0]!.fields.targets).toHaveLength(1);
    });

    it.each([`cat ~/.sponge/projects/a/../b/x`, `cat ${P}/../other/x`])(
      "PM-06 G-5 절대·`~` 토큰 안의 `..` 는 계속 풀어 거부한다 — %s",
      async (command) => {
        const { result, approval, events } = await run(command);
        expect(result.verdict).toBe("deny");
        expect(approval).not.toHaveBeenCalled();
        expect(hardDenied(events)).toHaveLength(1);
      },
    );

    it.each(["rm ../x", "mv a.txt ../b.txt"])("G-6 %s — 삭제 대상 목록에 `..` 이 없어 게이트는 묻지 않는다", async (command) => {
      const { result, approval, events } = await run(command);
      expect(result).toEqual({ verdict: "allow" });
      expect(approval).not.toHaveBeenCalled();
      expect(hardDenied(events)).toHaveLength(0);
    });
  });
});

describe("T-070 배시 게이트 로그의 targets", () => {
  const denying = () => vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));

  it("B1 hard_denied 는 rule 과 함께 홈 상대 축약 경로를 남긴다", async () => {
    const { events, logger } = makeLogger();
    const gate = new BashPermissionGate({ homeDir: H, logger });
    await gate.checkTool(tool, input("cat $HOME/.ssh/x"), bounded(denying()));
    const hard = events.find((e) => e.event === "bash.permission.hard_denied")!;
    expect(hard.fields).toMatchObject({ rule: "read-denied", targets: ["~/.ssh/x"] });
  });

  it("B2 경로 판정 뒤 grants-unreadable 거부에 targets", async () => {
    const { events, logger } = makeLogger();
    const gate = new BashPermissionGate({ homeDir: H, logger });
    const degraded: PathGrantView = { ...view, degraded: true };
    await gate.checkTool(tool, input("echo x > /o/x"), bounded(denying(), { pathGrants: degraded }));
    const denied = events.find((e) => e.event === "bash.permission.denied")!;
    expect(denied.fields).toMatchObject({ reason: "grants-unreadable", targets: ["/o/x"] });
  });

  it("B3 PM-11 승인 표면이 없으면 거부 로그에 targets", async () => {
    const { events, logger } = makeLogger();
    const gate = new BashPermissionGate({ homeDir: H, logger });
    await gate.checkTool(tool, input("echo x > /o/x"), bounded(undefined));
    const denied = events.find((e) => e.event === "bash.permission.denied")!;
    expect(denied.fields).toMatchObject({ reason: "no-surface", targets: ["/o/x"] });
  });

  it("B4 승인 콜백이 throw 해도 거부 로그에 targets", async () => {
    const { events, logger } = makeLogger();
    const gate = new BashPermissionGate({ homeDir: H, logger });
    const throwing = vi.fn<RequestPathApproval>(async () => {
      throw new Error("boom");
    });
    await gate.checkTool(tool, input("echo x > /o/x"), bounded(throwing));
    const denied = events.find((e) => e.event === "bash.permission.denied")!;
    expect(denied.fields.targets).toEqual(["/o/x"]);
  });

  it("B5 no-boundary 거부에는 targets 가 없다", async () => {
    const { events, logger } = makeLogger();
    const gate = new BashPermissionGate({ homeDir: H, logger });
    await gate.checkTool(tool, input("cat /o/x"), bare);
    const denied = events.find((e) => e.event === "bash.permission.denied")!;
    expect("targets" in denied.fields).toBe(false);
  });

  it("홈이 없으면 targets 를 싣지 않는다 — 전체 경로를 대신 흘리지 않는다", async () => {
    const { events, logger } = makeLogger();
    const gate = new BashPermissionGate({ logger });
    await gate.checkTool(tool, input("cat /h/u/.ssh/x"), bounded(denying()));
    const hard = events.find((e) => e.event === "bash.permission.hard_denied")!;
    expect("targets" in hard.fields).toBe(false);
  });
});

/**
 * 예약 실행의 bash 관문 — 개인 기억·프로필 읽기와 지시 파일 쓰기는 묻지 않고 사실대로 거부한다
 * (명세 PM-25·PM-02, run 20261018_cron-secret-isolation §5 BG-1). 스펙·뷰는 resolver 가 만드는 모양 그대로다.
 */
describe("배시 권한 게이트 — 예약 실행 carve-out 사유 (PM-25)", () => {
  const USER = `${D}/shared/USER.md`;
  const personal = [`${P}/memory.md`, `${P}/todo.md`, `${P}/memory`];
  const instruction = [`${P}/PROJECT.md`, `${P}/STRUCTURE.md`, `${P}/skills`];
  const cronSpec: SandboxSpec = {
    ...spec,
    denyWritePaths: [...personal, ...instruction],
    denyReadPaths: [...spec.denyReadPaths, ...personal, USER],
    allowReadPaths: [...spec.allowReadPaths, `${D}/shared`],
    denyOutboundNetwork: true,
  };
  const cronView: PathGrantView = { ...view, carveOuts: { personalRead: [...personal, USER], instructionWrite: instruction } };
  const cron = (approval: RequestPathApproval): ChannelContext => ({
    ...bounded(approval),
    sessionKey: "project:daily:cron:job",
    sandbox: cronSpec,
    pathGrants: cronView,
  });

  it("PM-25 PM-02 BG-1 cat 프로필·memory.md 는 개인 기억 사유, STRUCTURE.md 쓰기는 지시 파일 사유 — 승인 요청 없음", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const gate = new BashPermissionGate({ homeDir: H });
    // A scheduled run is owner input (deferred), so the refused path is appended (T-074 D2).
    for (const named of [USER, `${P}/memory.md`]) {
      expect(await gate.checkTool(tool, input(`cat ${named}`), cron(approval)), named).toEqual({
        verdict: "deny",
        reason: APPROVAL_DENY_REASON.personalRead + refusedPath(named),
        rule: "read-personal",
      });
    }
    expect(await gate.checkTool(tool, input(`echo x > ${P}/STRUCTURE.md`), cron(approval))).toEqual({
      verdict: "deny",
      reason: APPROVAL_DENY_REASON.instructionWrite + refusedPath(`${P}/STRUCTURE.md`),
      rule: "write-instruction",
    });
    expect(approval).not.toHaveBeenCalled();
  });
});
