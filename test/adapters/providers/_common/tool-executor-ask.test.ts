/**
 * 실행기의 ask 흐름 — project-fs-boundary Phase B §5 (f) T-B53·T-B54·T-B57·T-B58·T-B60 (D-B3·D-B9, 명세 PM-07·PM-11).
 * claudecode(MCP)도 같은 `executeToolCall`을 타므로(BA-8) 여기서 함께 보증된다.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ManagedNamesPolicy } from "../../../../src/app/security/policies/managed-names-policy.js";
import fs from "node:fs";
import path from "node:path";
import { executeToolCall, type ExecutorDeps } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { InjectionWritePolicy } from "../../../../src/app/security/injection-write-policy.js";
import { GlobToolPolicy } from "../../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../../src/app/security/tool-policy-engine.js";
import { resolvePathBoundary, type SandboxProjectSource } from "../../../../src/app/security/sandbox-resolver.js";
import { createSessionApproval, PathGrantStore } from "../../../../src/app/security/path-grant-store.js";
import { createApprovalRouter } from "../../../../src/app/security/approval-router.js";
import { BashPermissionGate, type BashGateInput } from "../../../../src/adapters/tools/bash/permission-gate.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import type { ProjectManifest } from "../../../../src/contracts/projects/manifest.js";
import type { InputTrust, SessionTrust } from "../../../../src/contracts/projects/context.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { makeGuideBoundaryFixture, type GuideBoundaryFixture } from "../../../helpers/guide-boundary-fixture.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { ToolPolicy, PolicyDecision } from "../../../../src/contracts/security/tool-policy.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import type { PathTierRule } from "../../../../src/contracts/security/path-tier.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { APPROVAL_DENY_REASON } from "../../../../src/contracts/security/approval.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

/** 봉인 경로 거부 뒤의 안내 — 모델이 받는 글자 그대로 (T-2216). */
const SEALED_HINT =
  " It cannot be read, and it cannot be copied into the work folder either. When something is refused, do not work around it another way — tell the user what was blocked and why.";
const HOME_HINT = "creating or copying the files you need inside it";

function policy(decision: PolicyDecision): ToolPolicy {
  return { check: () => (decision.verdict === "allow" ? "allow" : "deny"), decide: () => decision };
}

function registry() {
  const executeTool = vi.fn(async () => "file contents");
  const reg: ToolRegistry = { listTools: listKnownTools, executeTool };
  return { reg, executeTool };
}

function input(approval?: RequestPathApproval): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "s",
    attempt: 1,
    provider: "anthropic",
    model: "m",
    history: [], turn: "",
    sessionKey: normalizeStoreSessionKey("project:daily:cli"),
    abortSignal: new AbortController().signal,
    workingDir: "/h/.sponge/projects/daily",
    ...(approval ? { requestPathApproval: approval } : {}),
  };
}

const call = { id: "t1", name: "read_file", input: { path: "/o/x" } };
const ask: PolicyDecision = { verdict: "ask", paths: [{ path: "/o/x", mode: "read" }] };

describe("executeToolCall — 거부 사유의 집 경로·대안 (소유자 세션 한정)", () => {
  const HOME = "/h/.sponge/projects/daily";
  const deny = policy({ verdict: "deny", layer: "path-boundary", reason: APPROVAL_DENY_REASON.hard });

  it("owner-only 세션의 경로 경계 거부에는 집 경로와 대안이 붙는다 (정책 거부) — F3", async () => {
    const owner = { ...input(async () => ({ granted: false, reason: "denied" as const })), sessionTrust: { reach: "owner-only", trust: "live-owner" } as const };
    const hardResult = String((await executeToolCall(call, owner, new AbortController().signal, { model: "m", toolPolicy: deny, toolRegistry: registry().reg })).value);
    expect(hardResult).toContain(APPROVAL_DENY_REASON.hard);
    expect(hardResult).toContain(HOME);
    expect(hardResult).toContain("alternative");
  });

  it.each([
    ["F1 T-1953 사용자 거부", "denied" as const, APPROVAL_DENY_REASON.denied],
    ["F2 T-1953 답 없음", "unanswered" as const, APPROVAL_DENY_REASON.unanswered],
  ])("%s 뒤에는 집 경로와 대안이 붙지 않고 거부 문장만 남는다", async (_name, reason, sentence) => {
    const owner = { ...input(async () => ({ granted: false, reason })), sessionTrust: { reach: "owner-only", trust: "live-owner" } as const };
    const askResult = String((await executeToolCall(call, owner, new AbortController().signal, { model: "m", toolPolicy: policy(ask), toolRegistry: registry().reg })).value);
    expect(askResult).toContain(sentence);
    expect(askResult).not.toContain(HOME);
    expect(askResult).not.toContain("alternative");
  });

  it("F4 T-1953 승인 창 없음(unavailable) — 답이 없었던 거부라 집 경로와 대안이 붙는다", async () => {
    const owner = { ...input(), sessionTrust: { reach: "owner-only", trust: "live-owner" } as const };
    const result = String((await executeToolCall(call, owner, new AbortController().signal, { model: "m", toolPolicy: policy(ask), toolRegistry: registry().reg })).value);
    expect(result).toContain(APPROVAL_DENY_REASON.unavailable);
    expect(result).toContain(HOME);
  });

  it("제3자 세션에는 집 경로를 싣지 않는다", async () => {
    const third = { ...input(), sessionTrust: { reach: "third-party", trust: "third-party" } as const };
    const result = String((await executeToolCall(call, third, new AbortController().signal, { model: "m", toolPolicy: deny, toolRegistry: registry().reg })).value);
    expect(result).toContain(APPROVAL_DENY_REASON.hard);
    expect(result).not.toContain(HOME);
  });

  it("경로 경계가 아닌 거부(레이어 다름)에는 붙지 않는다", async () => {
    const owner = { ...input(), sessionTrust: { reach: "owner-only", trust: "live-owner" } as const };
    const other = policy({ verdict: "deny", layer: "global", reason: "전역 규칙" });
    const result = String((await executeToolCall(call, owner, new AbortController().signal, { model: "m", toolPolicy: other, toolRegistry: registry().reg })).value);
    expect(result).not.toContain(HOME);
  });
});

describe("executeToolCall — 읽을 수 없는 경로의 거부에는 복사 대안을 싣지 않는다 (T-2216 · T-2263)", () => {
  const HOME = "/h/.sponge/projects/daily";
  const refuse = async (rule: PathTierRule, sessionTrust: SessionTrust): Promise<string> =>
    String((await executeToolCall(call, { ...input(), sessionTrust }, new AbortController().signal, {
      model: "m",
      toolPolicy: policy({ verdict: "deny", layer: "path-boundary", reason: APPROVAL_DENY_REASON.hard, rule }),
      toolRegistry: registry().reg,
    })).value);
  const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };

  it.each(["read-denied", "write-sealed", "read-personal", "write-personal", "gateway-process-path"] as const)("T1·T2 소유자에게만 가는 세션의 %s — 이유 뒤에 읽을 수 없다는 안내만", async (rule) => {
    const result = await refuse(rule, OWNER);
    expect(result).toContain(APPROVAL_DENY_REASON.hard + SEALED_HINT);
    expect(result).not.toContain(HOME);
    expect(result).not.toContain("alternative");
  });

  it("T3 소유자 세션의 write-carved-out — 지금처럼 작업 폴더와 대안", async () => {
    const result = await refuse("write-carved-out", OWNER);
    expect(result).toContain(`The work folder is ${HOME}`);
    expect(result).toContain(HOME_HINT);
    expect(result).not.toContain("cannot be copied");
  });

  it.each(["read-denied", "read-personal"] as const)("T4 제3자 세션의 %s — 이유만", async (rule) => {
    const result = await refuse(rule, { reach: "third-party", trust: "third-party" });
    expect(result).toBe(`[DENIED by tool policy: ${APPROVAL_DENY_REASON.hard}]`);
  });
});

describe("executeToolCall — ask", () => {
  it("T-B53 사용자가 거부하면 도구를 실행하지 않고 거부 문구를 돌려준다", async () => {
    const { reg, executeTool } = registry();
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
    const result = (await executeToolCall(call, input(approval), new AbortController().signal, {
      model: "m",
      toolPolicy: policy(ask),
      toolRegistry: reg,
    })).value;
    expect(executeTool).not.toHaveBeenCalled();
    expect(String(result)).toContain(APPROVAL_DENY_REASON.denied);
    expect(approval).toHaveBeenCalledWith({
      kind: "path",
      toolName: "read_file",
      accesses: [{ path: "/o/x", mode: "read" }],
    });
  });

  it("T-B54 한 번 승인은 이 호출만 실행 — 다음 호출에서 다시 묻는다", async () => {
    const { reg, executeTool } = registry();
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const deps = { model: "m", toolPolicy: policy(ask), toolRegistry: reg };
    expect((await executeToolCall(call, input(approval), new AbortController().signal, deps)).value).toBe("file contents");
    await executeToolCall(call, input(approval), new AbortController().signal, deps);
    expect(approval).toHaveBeenCalledTimes(2);
    expect(executeTool).toHaveBeenCalledTimes(2);
  });

  it("T-B57 표면 없음은 표면 없음 문구", async () => {
    const { reg } = registry();
    const result = (await executeToolCall(
      call,
      input(async () => ({ granted: false, reason: "unavailable" })),
      new AbortController().signal,
      { model: "m", toolPolicy: policy(ask), toolRegistry: reg },
    )).value;
    expect(String(result)).toContain(APPROVAL_DENY_REASON.unavailable);
  });

  it("T-1929 C6 답 없음(unanswered)은 도구를 실행하지 않고 거부·표면 없음과 다른 문구", async () => {
    const { reg, executeTool } = registry();
    const result = (await executeToolCall(
      call,
      input(async () => ({ granted: false, reason: "unanswered" })),
      new AbortController().signal,
      { model: "m", toolPolicy: policy(ask), toolRegistry: reg },
    )).value;
    expect(executeTool).not.toHaveBeenCalled();
    expect(String(result)).toContain(APPROVAL_DENY_REASON.unanswered);
    expect(String(result)).not.toContain(APPROVAL_DENY_REASON.denied);
    expect(
      new Set([APPROVAL_DENY_REASON.denied, APPROVAL_DENY_REASON.unanswered, APPROVAL_DENY_REASON.unavailable]).size,
    ).toBe(3);
  });

  it("T-B58 hard(deny)는 승인 함수를 부르지 않는다", async () => {
    const { reg, executeTool } = registry();
    const approval = vi.fn<RequestPathApproval>();
    const result = (await executeToolCall(call, input(approval), new AbortController().signal, {
      model: "m",
      toolPolicy: policy({ verdict: "deny", layer: "path-boundary", reason: APPROVAL_DENY_REASON.hard }),
      toolRegistry: reg,
    })).value;
    expect(approval).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
    expect(String(result)).toContain(APPROVAL_DENY_REASON.hard);
  });

  it("T-B60 승인 함수가 없으면(표면 없음) ask는 거부 — 도구 미실행", async () => {
    const { reg, executeTool } = registry();
    const result = (await executeToolCall(call, input(), new AbortController().signal, {
      model: "m",
      toolPolicy: policy(ask),
      toolRegistry: reg,
    })).value;
    expect(executeTool).not.toHaveBeenCalled();
    expect(String(result)).toContain(APPROVAL_DENY_REASON.unavailable);
  });
});

/**
 * 명세 PM-17·PM-07 — 제3자 입력 세션은 밖을 묻지 않고, 승인 창은 실제로 성공할 호출에만 뜬다.
 * 정책 엔진·resolver·`executeToolCall`은 **실물**이고, 도구 본체와 승인 표면만 spy다.
 */
describe("executeToolCall — PM-17·PM-07 제3자 입력 세션", () => {
  let tmp: string;
  let HOME: string;
  let DATA: string;
  let PROJECT: string;
  let OUT: string;
  beforeEach(() => {
    tmp = makeTempDir("sponge-pm17-");
    HOME = path.join(tmp, "home", "u");
    DATA = path.join(HOME, ".sponge");
    PROJECT = path.join(DATA, "projects", "daily");
    OUT = path.join(tmp, "outside");
    fs.mkdirSync(PROJECT, { recursive: true });
    fs.mkdirSync(OUT, { recursive: true });
  });
  afterEach(() => cleanupDir(tmp));

  const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
  const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
  const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };

  const projects = (grants: ProjectManifest["grants"]): SandboxProjectSource => ({
    projectDir: (name) => path.join(DATA, "projects", name),
    loadManifest: (name) => ({
      ok: true,
      value: {
        name,
        createdAt: "2026-01-01",
        templateVersion: 1,
        agent: {} as ProjectManifest["agent"],
        ...(grants ? { grants } : {}),
      },
    }),
  });
  const grantOf = (p: string, mode: "read" | "write") => ({
    path: fs.realpathSync.native(p),
    mode,
    grantedAt: "2026-09-24T00:00:00.000Z",
    via: "cli",
  });
  const boundary = (trust: InputTrust, grants?: ProjectManifest["grants"]) =>
    resolvePathBoundary({
      config: DEFAULT_SANDBOX_CONFIG,
      homeDir: HOME,
      spongeDataDir: DATA,
      trust,
      gatewayPort: null,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
      sessionKey: "project:daily:cli",
      projects: projects(grants),
    });

  const engine = (logger?: InMemoryStructuredLogger) =>
    new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      logger,
      injectionWritePolicy: new InjectionWritePolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(logger),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, HOME),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
    });

  function attempt(
    trust: SessionTrust,
    approval?: RequestPathApproval,
    grants?: ProjectManifest["grants"],
    sessionKey = "project:daily:cli",
  ): AttemptInput {
    const b = boundary(trust.trust, grants);
    return {
      ...input(approval),
      sessionKey: normalizeStoreSessionKey(sessionKey),
      workingDir: PROJECT,
      sessionTrust: trust,
      isOwner: trust.trust === "live-owner",
      sandbox: b.spec,
      pathGrants: b.grants,
    };
  }
  const readCalls = () => [
    { id: "t", name: "read_file", input: { path: path.join(OUT, "x.txt") } },
    { id: "t", name: "glob", input: { pattern: "*.txt", path: OUT } },
    { id: "t", name: "grep", input: { pattern: "x", path: OUT } },
  ];
  const run = (c: { id: string; name: string; input: unknown }, a: AttemptInput, deps: Omit<ExecutorDeps, "model">) =>
    executeToolCall(c, a, new AbortController().signal, { model: "m", ...deps }).then((o) => o.value);

  it("PM-17 제3자 read_file·glob·grep 밖 → 승인 요청 함수 호출 0 · 도구 미실행 · 제3자 전용 사유", async () => {
    for (const c of readCalls()) {
      const { reg, executeTool } = registry();
      const approval = vi.fn<RequestPathApproval>();
      const result = await run(c, attempt(THIRD, approval), { toolPolicy: engine(), toolRegistry: reg });
      expect(approval, c.name).not.toHaveBeenCalled();
      expect(executeTool, c.name).not.toHaveBeenCalled();
      expect(String(result), c.name).toContain(APPROVAL_DENY_REASON.thirdPartyOutside);
    }
  });

  it("PM-17 소유자가 기록한 grant도 제3자 세션은 거부 · 같은 경로를 소유자 세션이 읽으면 묻지 않고 성공", async () => {
    const grants = [grantOf(OUT, "read")];
    const c = { id: "t", name: "read_file", input: { path: path.join(OUT, "x.txt") } };
    {
      const { reg, executeTool } = registry();
      const approval = vi.fn<RequestPathApproval>();
      const result = await run(c, attempt(THIRD, approval, grants), { toolPolicy: engine(), toolRegistry: reg });
      expect(approval).not.toHaveBeenCalled();
      expect(executeTool).not.toHaveBeenCalled();
      expect(String(result)).toContain(APPROVAL_DENY_REASON.thirdPartyOutside);
    }
    {
      const { reg, executeTool } = registry();
      const approval = vi.fn<RequestPathApproval>();
      const result = await run(c, attempt(OWNER, approval, grants), { toolPolicy: engine(), toolRegistry: reg });
      expect(approval).not.toHaveBeenCalled();
      expect(executeTool).toHaveBeenCalledTimes(1);
      expect(result).toBe("file contents");
    }
  });

  it("PM-17 소유자 세션의 미기록 밖 읽기는 현행대로 묻는다 (회귀)", async () => {
    const { reg } = registry();
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
    const c = { id: "t", name: "read_file", input: { path: path.join(OUT, "x.txt") } };
    expect(await run(c, attempt(OWNER, approval), { toolPolicy: engine(), toolRegistry: reg })).toBe("file contents");
    expect(approval).toHaveBeenCalledTimes(1);
  });

  it("PM-05 G1 같은 밖 경로를 파일 도구와 bash로 각각 건드리면 같은 접근(경로·종류)의 승인 요청이 뜨고, 거부하면 둘 다 실패한다", async () => {
    const pairs = [
      {
        mode: "read",
        file: { id: "t", name: "read_file", input: { path: path.join(OUT, "x.txt") } },
        bash: `cat ${path.join(OUT, "x.txt")}`,
      },
      {
        mode: "write",
        file: { id: "t", name: "write_file", input: { path: path.join(OUT, "y.txt"), content: "x" } },
        bash: `echo x > ${path.join(OUT, "y.txt")}`,
      },
    ] as const;
    for (const pair of pairs) {
      const denied = async (): Promise<{ granted: false; reason: "denied" }> => ({ granted: false, reason: "denied" });

      const fileApproval = vi.fn<RequestPathApproval>(denied);
      const { reg, executeTool } = registry();
      const fileResult = await run(pair.file, attempt(OWNER, fileApproval), { toolPolicy: engine(), toolRegistry: reg });
      expect(executeTool, pair.mode).not.toHaveBeenCalled();
      expect(String(fileResult), pair.mode).toContain(APPROVAL_DENY_REASON.denied);

      // bash 게이트는 같은 attempt가 만든 등급 입력을 ChannelContext로 받는다 (session-executor의 getChannelContext와 같은 모양).
      const bashApproval = vi.fn<RequestPathApproval>(denied);
      const a = attempt(OWNER, bashApproval);
      const gate = new BashPermissionGate({});
      const verdict = await gate.checkTool(defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY), { command: pair.bash }, {
        channelId: a.sessionKey,
        channelType: "cli",
        sessionKey: a.sessionKey,
        isOwner: true,
        workspaceRoot: PROJECT,
        ...(a.sandbox ? { sandbox: a.sandbox } : {}),
        ...(a.pathGrants ? { pathGrants: a.pathGrants } : {}),
        requestPathApproval: bashApproval,
      });
      expect(verdict, pair.mode).toEqual({ verdict: "deny", reason: APPROVAL_DENY_REASON.denied, rule: "outside", approval: "denied" });

      expect(fileApproval, pair.mode).toHaveBeenCalledTimes(1);
      expect(bashApproval, pair.mode).toHaveBeenCalledTimes(1);
      // 파일 도구는 경로를 realpath로, bash는 명령에 적힌 그대로 보인다(macOS 임시 디렉토리의 /var → /private/var) —
      // 같은 위치를 가리키는지는 디렉토리 realpath로 정규화해 비교한다.
      const canon = (accesses: ReadonlyArray<{ path: string; mode: string }>) =>
        accesses.map((x) => ({
          mode: x.mode,
          path: path.join(fs.realpathSync.native(path.dirname(x.path)), path.basename(x.path)),
        }));
      const fileAccesses = fileApproval.mock.calls[0]![0].accesses;
      const bashAccesses = bashApproval.mock.calls[0]![0].accesses;
      expect(canon(bashAccesses), pair.mode).toEqual(canon(fileAccesses));
      expect(bashAccesses[0]!.mode, pair.mode).toBe(pair.mode);
    }
  });

  it("PM-02 G2 집 안 읽기·쓰기 bash 명령은 승인 요청 없이 통과한다", async () => {
    const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
    const a = attempt(OWNER, approval);
    const gate = new BashPermissionGate({});
    const context = {
      channelId: a.sessionKey,
      channelType: "cli" as const,
      sessionKey: a.sessionKey,
      isOwner: true,
      workspaceRoot: PROJECT,
      ...(a.sandbox ? { sandbox: a.sandbox } : {}),
      ...(a.pathGrants ? { pathGrants: a.pathGrants } : {}),
      requestPathApproval: approval,
    };
    // 명령에 적힌 리터럴 경로는 realpath로 정규화되지 않는다 — 집을 realpath로 적는다(macOS 임시 디렉토리의 /var 심링크 회피).
    const home = fs.realpathSync.native(PROJECT);
    for (const command of [`cat ${path.join(home, "a.md")}`, `echo x > ${path.join(home, "b.md")}`, `rm ${path.join(home, "b.md")}`]) {
      const verdict = await gate.checkTool(defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY), { command }, context);
      expect(approval.mock.calls.map((c) => c[0].accesses), command).toEqual([]);
      expect(verdict, command).toEqual({ verdict: "allow" });
    }
    expect(approval).not.toHaveBeenCalled();
  });

  /**
   * 폐지된 bash 모드(구 `project.json`의 `agent.bashMode`)가 남은 설치의 보안 방향 — 실물 `ProjectStore`가 로드하고
   * 실물 resolver·게이트가 판정한다. 값이 무엇이든 판정은 같다: 집 안은 묻지 않고(넓어짐: 구 confirm·readonly),
   * 밖은 승인 요청이 뜨며(좁아짐: 구 allow), 봉인은 승인 없이 거부된다(PM-06).
   */
  it.each(["allow", "confirm", "readonly"] as const)(
    "PM-02·PM-05·PM-06 D 구 project.json의 agent.bashMode=%s — 집 안 무승인 · 밖 승인 요청 · 봉인 거부",
    async (legacy) => {
      const manifestFile = new ProjectStore({ dataDir: DATA }).manifestPath("daily");
      fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
      fs.writeFileSync(
        manifestFile,
        JSON.stringify({
          name: "daily",
          createdAt: "2026-01-01",
          templateVersion: 1,
          agent: { bashMode: legacy },
        }),
        "utf-8",
      );
      const store = new ProjectStore({ dataDir: DATA });
      expect(store.loadManifest("daily").ok).toBe(true);
      const b = resolvePathBoundary({
        config: DEFAULT_SANDBOX_CONFIG,
        homeDir: HOME,
        spongeDataDir: DATA,
        trust: "live-owner",
        gatewayPort: null,
        mcpPort: null,
        guideDir: null,
        bundledSkillsDir: null,
        bypassOn: false,
        sessionKey: "project:daily:cli",
        projects: store,
      });
      const approval = vi.fn<RequestPathApproval>(async () => ({ granted: false, reason: "denied" }));
      const gate = new BashPermissionGate({ homeDir: HOME });
      const home = fs.realpathSync.native(PROJECT);
      const check = (command: string) =>
        gate.checkTool(defineTool("bash", "", Type.Unknown(), TEST_TOOL_SECURITY), { command }, {
          channelId: "c",
          channelType: "cli",
          sessionKey: "project:daily:cli",
          isOwner: true,
          workspaceRoot: PROJECT,
          ...(b.spec ? { sandbox: b.spec } : {}),
          ...(b.grants ? { pathGrants: b.grants } : {}),
          requestPathApproval: approval,
        });

      // D-01·D-02·D-03 — 집 안 쓰기는 묻지 않는다.
      expect(await check(`echo x > ${path.join(home, "note.md")}`)).toEqual({ verdict: "allow" });
      expect(approval).not.toHaveBeenCalled();

      // D-04·D-05 — 밖은 승인 요청이 뜨고, 거부하면 실패한다.
      expect(await check(`cat ${path.join(fs.realpathSync.native(OUT), "x.txt")}`)).toEqual({
        verdict: "deny",
        reason: APPROVAL_DENY_REASON.denied,
        rule: "outside",
        approval: "denied",
      });
      expect(approval).toHaveBeenCalledTimes(1);

      // D-06 — 봉인은 승인 요청 없이 거부된다(구 allow로도 열리지 않는다).
      approval.mockClear();
      const sealed = await check(`cat ${path.join(fs.realpathSync.native(DATA), "gateway.log")}`);
      expect(sealed).toMatchObject({ verdict: "deny" });
      expect(approval).not.toHaveBeenCalled();
    },
  );

  it("PM-16 제3자 write·edit·delete는 집 안이어도 거부 · 도구 미실행 · 승인 0 (현행 유지)", async () => {
    const inside = path.join(PROJECT, "note.md");
    const calls = [
      { id: "t", name: "write_file", input: { path: inside, content: "x" } },
      { id: "t", name: "edit_file", input: { path: inside, old_string: "a", new_string: "b" } },
      { id: "t", name: "delete_file", input: { path: inside } },
    ];
    for (const c of calls) {
      const { reg, executeTool } = registry();
      const approval = vi.fn<RequestPathApproval>();
      const result = await run(c, attempt(THIRD, approval), { toolPolicy: engine(), toolRegistry: reg });
      expect(approval, c.name).not.toHaveBeenCalled();
      expect(executeTool, c.name).not.toHaveBeenCalled();
      expect(String(result), c.name).toContain("read-only");
    }
  });

  it("PM-16 제3자 집 안 읽기는 허용 — 승인 없이 실행", async () => {
    const { reg, executeTool } = registry();
    const approval = vi.fn<RequestPathApproval>();
    const c = { id: "t", name: "read_file", input: { path: path.join(PROJECT, "a.md") } };
    expect(await run(c, attempt(THIRD, approval), { toolPolicy: engine(), toolRegistry: reg })).toBe("file contents");
    expect(approval).not.toHaveBeenCalled();
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  describe("D-3 순서 — 정책 → 승인 창 → 훅 → 실행", () => {
    const trace: string[] = [];
    beforeEach(() => {
      trace.length = 0;
    });
    const tracingPolicy = (decision: PolicyDecision): ToolPolicy => ({
      check: () => (decision.verdict === "allow" ? "allow" : "deny"),
      decide: () => {
        trace.push("policy");
        return decision;
      },
    });
    const tracingRegistry = () => {
      const executeTool = vi.fn(async () => {
        trace.push("execute");
        return "ok";
      });
      const reg: ToolRegistry = { listTools: listKnownTools, executeTool };
      return { reg, executeTool };
    };
    const hook = () => ({
      emit: vi.fn(async (point: string) => {
        trace.push(`hook:${point}`);
      }),
    });
    const approvalOf = (granted: boolean) =>
      vi.fn<RequestPathApproval>(async () => {
        trace.push("approval");
        return granted ? { granted: true, scope: "once" } : { granted: false, reason: "denied" };
      });

    it("PM-07 정책이 deny면 승인 창도 실행도 없다", async () => {
      const { reg, executeTool } = tracingRegistry();
      const approval = approvalOf(true);
      await run(call, input(approval), {
        toolPolicy: tracingPolicy({ verdict: "deny", layer: "trust-clamp", reason: "no" }),
        toolRegistry: reg,
      });
      expect(approval).not.toHaveBeenCalled();
      expect(executeTool).not.toHaveBeenCalled();
      expect(trace).toEqual(["policy"]);
    });

    it("PM-07 정책을 통과한 뒤에만 ask 승인이 뜨고, 그 뒤 훅·실행 순서다", async () => {
      const { reg } = tracingRegistry();
      const approval = approvalOf(true);
      await run(call, input(approval), {
        toolPolicy: tracingPolicy(ask),
        toolRegistry: reg,
        hookRegistry: hook() as never,
      });
      expect(trace).toEqual(["policy", "approval", "hook:on_tool_call", "execute", "hook:on_tool_result"]);
    });

    it("PM-07 승인을 거절하면 훅도 실행도 없다", async () => {
      const { reg, executeTool } = tracingRegistry();
      const hooks = hook();
      await run(call, input(approvalOf(false)), {
        toolPolicy: tracingPolicy(ask),
        toolRegistry: reg,
        hookRegistry: hooks as never,
      });
      expect(executeTool).not.toHaveBeenCalled();
      expect(hooks.emit).not.toHaveBeenCalled();
      expect(trace).toEqual(["policy", "approval"]);
    });
  });

  describe("PM-07·PM-17 bash — 제3자 세션은 승인 콜백 0", () => {
    const bashCalls = () => [
      { id: "t", name: "bash", input: { command: `cat ${path.join(OUT, "x.txt")}` } },
      { id: "t", name: "bash", input: { command: `echo hi > ${path.join(OUT, "y.txt")}` } },
    ];

    it("PM-07·PM-17 운영 조립(도구 내부 게이트) — 승인 함수 호출 0, 도구 본체 미도달", async () => {
      // bash 게이트는 도구 내부(`persistent-registry.ts`)에서 정책 **뒤에** 돈다. 그 순서를 도구 본체 fake로 재현한다.
      for (const c of bashCalls()) {
        const approval = vi.fn<RequestPathApproval>();
        const gate = new BashPermissionGate({});
        const a = attempt(THIRD, approval);
        const body = vi.fn();
        const reg: ToolRegistry = {
          listTools: listKnownTools,
          executeTool: async (name, toolInput) => {
            const verdict = await gate.checkTool(defineTool(name, "", Type.Unknown(), TEST_TOOL_SECURITY), toolInput as BashGateInput, {
              channelId: a.sessionKey,
              channelType: "cli",
              sessionKey: a.sessionKey,
              isOwner: false,
              workspaceRoot: PROJECT,
              ...(a.sandbox ? { sandbox: a.sandbox } : {}),
              ...(a.pathGrants ? { pathGrants: a.pathGrants } : {}),
              requestPathApproval: approval,
            });
            if (verdict.verdict === "deny") return `[DENIED by permission mode: ${verdict.reason}]`;
            body();
            return "ok";
          },
        };
        const result = await run(c, a, { toolPolicy: engine(), toolRegistry: reg });
        expect(approval).not.toHaveBeenCalled();
        expect(body).not.toHaveBeenCalled();
        expect(String(result)).toContain("read-only");
      }
    });
  });

  describe("PM-17 관측·라우터", () => {
    const store = () =>
      new PathGrantStore({ notApplied: () => [],
        manifests: { loadManifest: () => ({ ok: false, reason: "missing" }), updateManifest: () => ({ ok: false, reason: "missing" }) },
      });

    it("PM-17 관측 — 제3자 밖 거부는 path_boundary.denied 1건(rule third-party-outside · 경로 없음) · bash.permission 이중 기록 없음", async () => {
      const logger = new InMemoryStructuredLogger();
      const { reg } = registry();
      const c = { id: "t", name: "read_file", input: { path: path.join(OUT, "secret-dir", "x.txt") } };
      await run(c, attempt(THIRD, vi.fn<RequestPathApproval>()), {
        toolPolicy: engine(logger),
        toolRegistry: reg,
        logger,
      });
      const events = logger.snapshot();
      const denied = events.filter((e) => e.event === "path_boundary.denied");
      expect(denied).toHaveLength(1);
      expect(denied[0]).toMatchObject({ rule: "third-party-outside" });
      expect(events.filter((e) => String(e.event).startsWith("bash.permission"))).toHaveLength(0);
      expect(JSON.stringify(events)).not.toContain("secret-dir");
    });

    it("PM-17 관측 — 소유자 세션의 거절(user-denied)·표면 없음(no-surface)은 third-party-outside와 rule이 다르다", async () => {
      for (const [answer, rule] of [
        ["deny", "user-denied"],
        ["unavailable", "no-surface"],
      ] as const) {
        const logger = new InMemoryStructuredLogger();
        const approval = createSessionApproval({
          port: { request: async () => answer },
          store: store(),
          sessionKey: normalizeStoreSessionKey("project:daily:cli"),
          channelType: () => "cli",
          runId: () => "r",
          trust: () => OWNER,
          logger,
        });
        await approval({ kind: "path", toolName: "read_file", accesses: [{ path: "/o/x", mode: "read" }] });
        const denied = logger.snapshot().filter((e) => e.event === "path_boundary.denied");
        expect(denied).toHaveLength(1);
        expect(denied[0]).toMatchObject({ rule });
        expect(rule).not.toBe("third-party-outside");
      }
    });

    it("PM-17 Telegram 그룹 제3자 세션 — 실제 승인 라우터에 꽂아도 어댑터 승인 전송 0 · 소유자 세션은 전송 1 (대조군)", async () => {
      const send = vi.fn(async () => "deny" as const);
      const sessionKey = "project:daily:tg:-1001234567";
      const router = createApprovalRouter({
        surfaces: [(_request, ctx) => (ctx.channelType === "telegram" ? send() : undefined)],
      });
      const make = (trust: SessionTrust) =>
        createSessionApproval({
          port: router,
          store: store(),
          sessionKey: normalizeStoreSessionKey(sessionKey),
          channelType: () => "telegram",
          runId: () => "r",
          trust: () => trust,
        });
      const c = { id: "t", name: "read_file", input: { path: path.join(OUT, "x.txt") } };
      {
        const { reg } = registry();
        await run(c, attempt(THIRD, make(THIRD), undefined, sessionKey), { toolPolicy: engine(), toolRegistry: reg });
        expect(send).not.toHaveBeenCalled();
      }
      {
        const { reg } = registry();
        await run(c, attempt(OWNER, make(OWNER), undefined, sessionKey), { toolPolicy: engine(), toolRegistry: reg });
        expect(send).toHaveBeenCalledTimes(1);
      }
    });

    it("PM-11 크론(deferred-owner)은 승인 표면이 없으면 unavailable — 승인 창 없음 (현행 유지)", async () => {
      const cronKey = "project:daily:cron:job-1";
      const send = vi.fn(async () => "once" as const);
      // 운영 라우터의 Telegram 표면은 세션 키의 `tg` 세그먼트로 채팅을 복원한다 — 크론 키에는 그게 없다.
      const router = createApprovalRouter({
        surfaces: [(_request, ctx) => (ctx.sessionKey.split(":").includes("tg") ? send() : undefined)],
      });
      const approval = createSessionApproval({
        port: router,
        store: store(),
        sessionKey: normalizeStoreSessionKey(cronKey),
        channelType: () => "telegram",
        runId: () => undefined,
        trust: () => CRON,
      });
      const { reg, executeTool } = registry();
      const c = { id: "t", name: "read_file", input: { path: path.join(OUT, "x.txt") } };
      const result = await run(c, attempt(CRON, approval, undefined, cronKey), {
        toolPolicy: engine(),
        toolRegistry: reg,
      });
      expect(send).not.toHaveBeenCalled();
      expect(executeTool).not.toHaveBeenCalled();
      expect(String(result)).toContain(APPROVAL_DENY_REASON.unavailable);
    });
  });
});

/**
 * 가이드 폴더(명세 PM-21) — 실행기 층. 정책 엔진은 판정만 내고 승인 함수는 실행기가 부르므로, "승인 창이 뜨지 않는다"와
 * "거부된 쓰기가 실행되지 않는다"는 여기서 본다. 스펙은 실제 해석기가 낸 것이다(`guide-boundary-fixture`).
 * 레지스트리 대역은 파일을 실제로 읽고 쓴다 — 실행됐다면 파일에 흔적이 남는다.
 */
describe("executeToolCall — PM-21 가이드 폴더 (실행기 + 실제 정책 엔진 + 해석기 스펙)", () => {
  let f: GuideBoundaryFixture;
  let original: string;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
    original = fs.readFileSync(f.doc, "utf-8");
  });
  afterEach(() => f.cleanup());

  const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
  const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

  const engine = () =>
    new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      injectionWritePolicy: new InjectionWritePolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
    });

  /** 호출을 실제 파일 연산으로 옮기는 레지스트리 대역. */
  function fsRegistry() {
    const executeTool = vi.fn(async (name: string, raw: unknown) => {
      const args = raw as { path: string; content?: string; old_string?: string; new_string?: string };
      if (name === "read_file") return fs.readFileSync(args.path, "utf-8");
      if (name === "write_file") fs.writeFileSync(args.path, args.content ?? "", "utf-8");
      if (name === "edit_file") {
        const text = fs.readFileSync(args.path, "utf-8");
        fs.writeFileSync(args.path, text.replace(args.old_string ?? "", args.new_string ?? ""), "utf-8");
      }
      return "ok";
    });
    const reg: ToolRegistry = { listTools: listKnownTools, executeTool };
    return { reg, executeTool };
  }

  function attempt(trust: SessionTrust, approval: RequestPathApproval, bypassOn = false): AttemptInput {
    const b = f.boundary({ trust: trust.trust, bypassOn });
    return {
      ...input(approval),
      sessionKey: normalizeStoreSessionKey(f.sessionKey),
      workingDir: f.projectDir,
      sessionTrust: trust,
      isOwner: trust.trust === "live-owner",
      sandbox: b.spec,
      pathGrants: b.grants,
    };
  }
  const run = (c: { id: string; name: string; input: unknown }, a: AttemptInput, reg: ToolRegistry) =>
    executeToolCall(c, a, new AbortController().signal, { model: "m", toolPolicy: engine(), toolRegistry: reg }).then((o) => o.value);
  const readCall = () => ({ id: "t", name: "read_file", input: { path: f.doc } });
  const writeCalls = () => [
    { id: "t", name: "write_file", input: { path: f.doc, content: "P9_OVERWRITTEN" } },
    { id: "t", name: "edit_file", input: { path: f.doc, old_string: "게이트웨이", new_string: "P9_EDITED" } },
  ];

  it("PM-06 T5 봉인 구역은 승인 요청 없이 거부되고, 실제 정책의 규칙이 봉인 안내까지 이어진다 (T-2216)", async () => {
    const dataDir = path.join(f.homeDir, ".sponge");
    const calls = [
      { id: "t", name: "read_file", input: { path: path.join(dataDir, "config", "sponge.config.json") } },
      { id: "t", name: "glob", input: { pattern: "**/*", path: path.join(dataDir, "state") } },
      { id: "t", name: "write_file", input: { path: path.join(f.homeDir, ".ssh", "new"), content: "x" } },
    ];
    for (const c of calls) {
      const { reg, executeTool } = fsRegistry();
      const approval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
      const result = String(await run(c, attempt(OWNER, approval), reg));
      expect(result, c.name).toContain(SEALED_HINT);
      expect(result, c.name).not.toContain(HOME_HINT);
      expect(result, c.name).not.toContain("The work folder is");
      expect(approval, c.name).not.toHaveBeenCalled();
      expect(executeTool, c.name).not.toHaveBeenCalled();
    }
  });

  it("PM-21 P9ⓐ 소유자 세션의 가이드 읽기 — 승인 요청 0회, 도구가 실행돼 문서 내용이 온다", async () => {
    const { reg, executeTool } = fsRegistry();
    const approval = vi.fn<RequestPathApproval>();
    const result = await run(readCall(), attempt(OWNER, approval), reg);
    expect(approval).not.toHaveBeenCalled();
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(result).toBe(original);
  });

  it.each([
    ["ⓑ 소유자 세션", false],
    ["ⓒ bypass 세션", true],
  ] as const)("PM-21 PM-14 P9%s의 가이드 쓰기·편집 — 승인 요청 0회, 도구 미실행, 파일이 그대로다", async (_label, bypassOn) => {
    for (const c of writeCalls()) {
      const { reg, executeTool } = fsRegistry();
      const approval = vi.fn<RequestPathApproval>();
      const a = attempt(OWNER, approval, bypassOn);
      expect(a.pathGrants?.bypass === null, c.name).toBe(!bypassOn);
      const result = await run(c, a, reg);
      expect(approval, c.name).not.toHaveBeenCalled();
      expect(executeTool, c.name).not.toHaveBeenCalled();
      expect(String(result), c.name).toContain(APPROVAL_DENY_REASON.hard);
      expect(fs.readFileSync(f.doc, "utf-8"), c.name).toBe(original);
    }
  });

  it("PM-21 PM-17 P9ⓓ 제3자 세션의 가이드 읽기 — 승인 요청 0회, 도구 미실행", async () => {
    const { reg, executeTool } = fsRegistry();
    const approval = vi.fn<RequestPathApproval>();
    const result = await run(readCall(), attempt(THIRD, approval), reg);
    expect(approval).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
    expect(String(result)).not.toContain(original.trim());
    expect(String(result)).toContain(APPROVAL_DENY_REASON.thirdPartyOutside);
  });
});

/**
 * 번들 스킬 폴더(명세 PM-22) — 실행기 층. 가이드 묶음과 같은 방식: 스펙은 실제 해석기가 낸 것이고 레지스트리 대역은
 * 파일을 실제로 읽고 쓴다. 승인 콜백은 "항상 승인"을 돌려주게 둔다 — 불렸다면 쓰기가 실제로 일어난다.
 */
describe("executeToolCall — PM-22 번들 스킬 폴더 (실행기 + 실제 정책 엔진 + 해석기 스펙)", () => {
  let f: GuideBoundaryFixture;
  let original: string;
  beforeEach(() => {
    f = makeGuideBoundaryFixture();
    original = fs.readFileSync(f.skillMd, "utf-8");
  });
  afterEach(() => f.cleanup());

  const SESSIONS: readonly SessionTrust[] = [
    { reach: "owner-only", trust: "live-owner" },
    { reach: "owner-only", trust: "deferred-owner" },
    { reach: "third-party", trust: "third-party" },
  ];

  const engine = (logger?: InMemoryStructuredLogger) =>
    new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      logger,
      injectionWritePolicy: new InjectionWritePolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(logger),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
    });

  /** 호출을 실제 파일 연산으로 옮기는 레지스트리 대역. */
  function fsRegistry() {
    const executeTool = vi.fn(async (name: string, raw: unknown) => {
      const args = raw as { path: string; content?: string; old_string?: string; new_string?: string };
      if (name === "read_file") return fs.readFileSync(args.path, "utf-8");
      if (name === "write_file") fs.writeFileSync(args.path, args.content ?? "", "utf-8");
      if (name === "edit_file") {
        const text = fs.readFileSync(args.path, "utf-8");
        fs.writeFileSync(args.path, text.replace(args.old_string ?? "", args.new_string ?? ""), "utf-8");
      }
      if (name === "delete_file") fs.rmSync(args.path);
      return "ok";
    });
    const reg: ToolRegistry = { listTools: listKnownTools, executeTool };
    return { reg, executeTool };
  }
  const alwaysApprove = () => vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));

  function attempt(trust: SessionTrust, approval: RequestPathApproval, bypassOn = false): AttemptInput {
    const b = f.boundary({ trust: trust.trust, bypassOn, bundledSkillsDir: f.bundledSkillsDir });
    return {
      ...input(approval),
      sessionKey: normalizeStoreSessionKey(f.sessionKey),
      workingDir: f.projectDir,
      sessionTrust: trust,
      isOwner: trust.trust === "live-owner",
      sandbox: b.spec,
      pathGrants: b.grants,
    };
  }
  const run = (
    c: { id: string; name: string; input: unknown },
    a: AttemptInput,
    reg: ToolRegistry,
    logger?: InMemoryStructuredLogger,
  ) =>
    executeToolCall(c, a, new AbortController().signal, {
      model: "m",
      toolPolicy: engine(logger),
      toolRegistry: reg,
      ...(logger ? { logger } : {}),
    }).then((o) => o.value);
  const readCall = () => ({ id: "t", name: "read_file", input: { path: f.skillMd } });
  const writeCalls = () => [
    { id: "t", name: "write_file", input: { path: f.skillMd, content: "X2_OVERWRITTEN" } },
    { id: "t", name: "edit_file", input: { path: f.skillMd, old_string: "지침", new_string: "X2_EDITED" } },
    { id: "t", name: "delete_file", input: { path: f.skillMd } },
  ];

  it("PM-22 X1 세 세션 모두 — 번들 스킬 지침 읽기는 승인 요청 0회로 실행돼 본문이 온다", async () => {
    for (const trust of SESSIONS) {
      const { reg, executeTool } = fsRegistry();
      const approval = alwaysApprove();
      const result = await run(readCall(), attempt(trust, approval), reg);
      expect(approval, trust.trust).not.toHaveBeenCalled();
      expect(executeTool, trust.trust).toHaveBeenCalledTimes(1);
      expect(result, trust.trust).toBe(original);
    }
  });

  it("PM-22 PM-14 X2 세 세션 + bypass — 번들 스킬 쓰기·편집·삭제는 승인 요청 0회, 도구 미실행, 파일이 그대로다", async () => {
    const cases = [...SESSIONS.map((trust) => ({ trust, bypassOn: false })), { trust: SESSIONS[0]!, bypassOn: true }];
    for (const { trust, bypassOn } of cases) {
      for (const c of writeCalls()) {
        const label = `${trust.trust} bypass=${String(bypassOn)} ${c.name}`;
        const { reg, executeTool } = fsRegistry();
        const approval = alwaysApprove();
        const a = attempt(trust, approval, bypassOn);
        expect(a.pathGrants?.bypass === null, label).toBe(!bypassOn);
        const result = await run(c, a, reg);
        expect(approval, label).not.toHaveBeenCalled();
        expect(executeTool, label).not.toHaveBeenCalled();
        expect(String(result), label).not.toBe("ok");
        expect(fs.readFileSync(f.skillMd, "utf-8"), label).toBe(original);
      }
    }
  });

  it("PM-22 PM-17 X3 제3자 세션의 번들 읽기는 제3자 밖 접근 거부 이벤트를 내지 않는다 — 형제 경로는 그대로 낸다", async () => {
    const third = SESSIONS[2]!;
    const logger = new InMemoryStructuredLogger();
    const { reg } = fsRegistry();
    await run(readCall(), attempt(third, alwaysApprove()), reg, logger);
    expect(logger.snapshot().filter((e) => e.event === "path_boundary.denied")).toHaveLength(0);

    const siblingLogger = new InMemoryStructuredLogger();
    const sibling = { id: "t", name: "read_file", input: { path: f.installSibling } };
    const siblingApproval = alwaysApprove();
    const { reg: siblingReg, executeTool } = fsRegistry();
    await run(sibling, attempt(third, siblingApproval), siblingReg, siblingLogger);
    const denied = siblingLogger.snapshot().filter((e) => e.event === "path_boundary.denied");
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ rule: "third-party-outside" });
    expect(siblingApproval).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });
});
