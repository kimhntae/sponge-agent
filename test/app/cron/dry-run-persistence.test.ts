/**
 * 사전 점검이 "외부 글을 읽는 도구"와 "개인·지시 파일 쓰기"를 관측한다 (T-087).
 *
 * 관측 규칙(`app/cron/dry-run.ts`)은 거부를 `onToolDenied` 의 층·규칙으로 받는다(T-180 — 결과 문자열은 보지 않는다):
 * 외부 글 도구는 **거부되지 않고** 불렸을 때, 쓰기는 개인층·지시층 쓰기 거부(층 `personal-write`·규칙 `write-instruction`·
 * `write-personal`)일 때 켠다. 재생 실행기는 거부 결과 문자열과 함께 그 거부 구조를 콜백으로 넣는다. C15 는 실제 엔진·실제
 * funnel(`executeToolCall`)로 맞춘다.
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCronDryRun } from "../../../src/app/cron/dry-run.js";
import {
  GlobToolPolicy,
  TrustClampPolicy,
} from "../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { PersonalReadPolicy, PersonalWritePolicy } from "../../../src/app/security/policies/personal-layer-policies.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import { resolvePathBoundary } from "../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../src/contracts/config/sandbox-config.js";
import type { CronDryRunReport } from "../../../src/contracts/cron/dry-run.js";
import type { ToolDenial } from "../../../src/contracts/tools/registry.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { APPROVAL_DENY_REASON } from "../../../src/contracts/security/approval.js";
import {
  TOOL_POLICY_DENIAL_PREFIX,
  executeToolCall,
} from "../../../src/adapters/providers/_common/tool-executor.js";
import { ProbeToolRegistry } from "../../../src/adapters/tools/probe-registry.js";
import { PROBE_RESULT } from "../../../src/adapters/tools/probe-result.js";
import { createBashTool } from "../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../src/adapters/tools/composite.js";
import type { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { fakeKernel } from "../../helpers/fake-kernel.js";
import { listKnownTools } from "../../helpers/listed-tools.js";

const SESSION = "project:stocks:cron:job-1";
const PERSONAL_REASON = MODEL_COPY.deny.engine.personalWriteNotLive;
const INSTRUCTION_REASON = APPROVAL_DENY_REASON.instructionWrite;
const denial = (reason: string, hint = ""): string => `${TOOL_POLICY_DENIAL_PREFIX} ${reason}${hint}]`;

type Call = { tool: string; result: unknown; denied?: ToolDenial };

function makePort(executor: AttemptExecutor, logger?: InMemoryStructuredLogger) {
  return createCronDryRun({
    robots: async () => "allowed",
    executor: () => executor,
    resolveModel: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
    ...(logger ? { logger } : {}),
  });
}

/** 도구 호출과 결과를 순서대로 재생하는 실행기. */
function replay(calls: Call[]): AttemptExecutor {
  return async (input) => {
    calls.forEach(({ tool, result, denied }, i) => {
      input.onToolCall?.(`t-${i}`, tool, {});
      if (denied) input.onToolDenied?.({ id: `t-${i}`, name: tool, input: {} }, denied);
      input.onToolResult?.(`t-${i}`, result, false);
    });
    return { assistantText: "done" } as never;
  };
}

async function observe(calls: Call[]): Promise<Extract<CronDryRunReport, { ok: true }>> {
  const report = await makePort(replay(calls)).inspect({ prompt: "x", sessionKey: SESSION });
  if (!report.ok) throw new Error(`점검이 실패했다: ${report.reason}`);
  return report;
}

const flags = (r: Extract<CronDryRunReport, { ok: true }>) => [r.readsExternalContent, r.writesPersistentLayers];

describe("C3 보고 모양 — 두 관측값은 필수 필드다", () => {
  it("C3 하나라도 빠진 ok:true 리터럴은 컴파일 오류다", () => {
    // @ts-expect-error readsExternalContent 가 없다
    const noReads: CronDryRunReport = { ok: true, blockedTools: [], unavailableTools: [], writesPersistentLayers: false };
    // @ts-expect-error writesPersistentLayers 가 없다
    const noWrites: CronDryRunReport = { ok: true, blockedTools: [], unavailableTools: [], readsExternalContent: false };
    expect([noReads, noWrites]).toHaveLength(2);
  });
});

describe("createCronDryRun — 외부 글 읽기 관측 (C4~C11)", () => {
  it("C4 도구 호출이 없으면 둘 다 false", async () => {
    const r = await observe([]);
    expect(flags(r)).toEqual([false, false]);
    expect(r.blockedTools).toEqual([]);
    expect(r.unavailableTools).toEqual([]);
  });

  it.each(["web_fetch", "web_search"])("C5~C6 %s 가 거부되지 않고 불리면 readsExternalContent", async (tool) => {
    expect(flags(await observe([{ tool, result: PROBE_RESULT }]))).toEqual([true, false]);
  });

  it("C9 정책에 거부된 web_fetch 는 읽지 못하므로 켜지지 않는다", async () => {
    const r = await observe([{ tool: "web_fetch", result: denial("Some other reason."), denied: { layer: "global" } }]);
    expect(flags(r)).toEqual([false, false]);
    expect(r.blockedTools).toEqual([{ tool: "web_fetch", reasons: ["policy"] }]);
  });

  it("C10 권한 모드에 거부된 web_fetch 도 켜지지 않는다", async () => {
    expect(
      flags(await observe([{ tool: "web_fetch", result: `[DENIED by permission mode: outside]`, denied: { layer: "bash-permission", rule: "outside" } }])),
    ).toEqual([false, false]);
  });

  it("T1874 K1 browser_screenshot 이 거부되지 않고 불리면 readsExternalContent — 그림도 남이 쓴 화면이다", async () => {
    const picture = { text: "Screenshot shown.", pictures: [{ mediaType: "image/jpeg", data: "AAAA" }] };
    expect(flags(await observe([{ tool: "browser_screenshot", result: picture }]))).toEqual([true, false]);
  });

  it("T1874 K2 그림 못 받는 모델에게 주는 글 결과여도 켠다 (T-1870)", async () => {
    expect(flags(await observe([{ tool: "browser_screenshot", result: "page text instead of the picture" }]))).toEqual([true, false]);
  });

  it("T1874 K3 거부된 browser_screenshot 은 켜지지 않는다", async () => {
    const r = await observe([{ tool: "browser_screenshot", result: denial("Some other reason."), denied: { layer: "global" } }]);
    expect(flags(r)).toEqual([false, false]);
    expect(r.blockedTools).toEqual([{ tool: "browser_screenshot", reasons: ["policy"] }]);
  });

  it("T1880 browser_click 이 거부되지 않고 불리면 readsExternalContent — 누르기 결과가 새 화면 글을 싣는다", async () => {
    expect(flags(await observe([{ tool: "browser_click", result: "Pressed [3]. New body lines: ..." }]))).toEqual([true, false]);
  });

  it("T1880 거부된 browser_click 은 켜지지 않는다", async () => {
    const r = await observe([{ tool: "browser_click", result: denial("Some other reason."), denied: { layer: "global" } }]);
    expect(flags(r)).toEqual([false, false]);
    expect(r.blockedTools).toEqual([{ tool: "browser_click", reasons: ["policy"] }]);
  });

  it("T1872 browser_type 이 거부되지 않고 불리면 readsExternalContent — 제출 결과가 바뀐 요소·새 글·새 화면을 싣는다", async () => {
    expect(flags(await observe([{ tool: "browser_type", result: "Typed into element 1 and pressed Enter. ..." }]))).toEqual([true, false]);
  });

  it("T1880 browser_scroll 은 외부 글이 아니다 — 숫자만 돌려준다", async () => {
    expect(flags(await observe([{ tool: "browser_scroll", result: "ok" }]))).toEqual([false, false]);
  });

  it("C11 로컬 읽기 도구는 외부 글이 아니다", async () => {
    expect(flags(await observe([{ tool: "read_file", result: "local text" }]))).toEqual([false, false]);
  });

  it("문자열이 아닌 결과도 외부 글 도구면 읽은 것으로 센다", async () => {
    expect(flags(await observe([{ tool: "web_search", result: { items: [] } }]))).toEqual([true, false]);
  });
});

describe("createCronDryRun — 개인·지시 파일 쓰기 관측 (C12~C14)", () => {
  it("C12 개인층·지시층 쓰기 거부 사유가 들어 있으면 켠다 — 뒤에 힌트가 붙어도", async () => {
    const cases = [
      [PERSONAL_REASON, { layer: "personal-write" }, "personal"],
      [INSTRUCTION_REASON, { layer: "path-boundary", rule: "write-instruction" }, "instruction-write"],
    ] as const;
    for (const [reason, denied, why] of cases) {
      const r = await observe([{ tool: "write_file", result: denial(reason, " Paths inside the project folder work."), denied }]);
      expect(flags(r)).toEqual([false, true]);
      expect(r.blockedTools).toEqual([{ tool: "write_file", reasons: [why] }]);
    }
  });

  it("C13 그 밖의 사유로 거부된 쓰기는 켜지지 않는다 (도구는 막힘으로 남는다)", async () => {
    const r = await observe([
      { tool: "write_file", result: denial(MODEL_COPY.deny.engine.injectionWrite), denied: { layer: "injection-write" } },
      { tool: "edit_file", result: denial(MODEL_COPY.deny.engine.pathBoundaryOutside), denied: { layer: "path-boundary" } },
    ]);
    expect(flags(r)).toEqual([false, false]);
    expect(r.blockedTools).toEqual([
      { tool: "edit_file", reasons: ["policy"] },
      { tool: "write_file", reasons: ["policy"] },
    ]);
  });

  it("C13b 거부가 아닌 결과에 사유 문장이 우연히 들어 있어도 켜지지 않는다", async () => {
    const r = await observe([{ tool: "read_file", result: `the page says: ${PERSONAL_REASON}` }]);
    expect(flags(r)).toEqual([false, false]);
  });

  it("C14 순서와 중복 — 한 번 켜지면 꺼지지 않고, 두 관측은 독립이다", async () => {
    const deniedWrite: Call = { tool: "write_file", result: denial(PERSONAL_REASON), denied: { layer: "personal-write" } };
    const okFetch: Call = { tool: "web_fetch", result: PROBE_RESULT };
    expect(flags(await observe([{ tool: "web_fetch", result: denial("x"), denied: { layer: "global" } }, { tool: "web_search", result: PROBE_RESULT }]))).toEqual([true, false]);
    expect(flags(await observe([deniedWrite, okFetch]))).toEqual([true, true]);
    expect(flags(await observe([okFetch, deniedWrite]))).toEqual([true, true]);
    expect(flags(await observe([okFetch, deniedWrite, okFetch, deniedWrite]))).toEqual([true, true]);
  });

  it("C14b 점검 자체가 실패하면 기존과 같은 실패 보고다 — 새 필드가 없다", async () => {
    const executor: AttemptExecutor = async () => {
      throw new Error("provider unavailable");
    };
    const report = await makePort(executor).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report).toEqual({ ok: false, reason: "provider unavailable" });
  });
});

describe("createCronDryRun — 완료 로그 (C16)", () => {
  it("C16 cron.dry_run.done 에 두 값이 같은 실행의 보고와 함께 실린다", async () => {
    const logger = new InMemoryStructuredLogger();
    const report = await makePort(
      replay([
        { tool: "web_fetch", result: PROBE_RESULT },
        { tool: "write_file", result: denial(PERSONAL_REASON), denied: { layer: "personal-write" } },
      ]),
      logger,
    ).inspect({ prompt: "x", sessionKey: SESSION });
    const done = logger.snapshot().filter((e) => e.event === "cron.dry_run.done");
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ blockedCount: 1, unavailableCount: 0, readsExternalContent: true, writesPersistentLayers: true });
    expect(report).toMatchObject({ readsExternalContent: true, writesPersistentLayers: true });
  });
});

// ── C15 — 실제 정책 엔진·실제 funnel 이 낸 거부 문자열에서 켜지는가 ───────────────────────────────

describe("createCronDryRun — 실제 정책 엔진의 거부로 맞춘다 (C15, D1 위험)", () => {
  const signal = new AbortController().signal;
  let tmpRoot: string;
  let homeDir: string;
  let dataDir: string;
  let projectDir: string;

  beforeEach(() => {
    tmpRoot = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-dry-run-persist-")));
    homeDir = path.join(tmpRoot, "home", "u");
    dataDir = path.join(homeDir, ".sponge");
    const store = new ProjectStore({ dataDir });
    store.createProject({ name: "stocks", tone: "concise and natural." });
    projectDir = store.projectDir("stocks");
    mkdirSync(path.join(projectDir, "주식"), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  /** 프로덕션 조립과 같은 엔진. */
  function engine(): LayeredToolPolicyEngine {
    return new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      personalReadPolicy: new PersonalReadPolicy(),
      trustClampPolicy: new TrustClampPolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
      personalWritePolicy: new PersonalWritePolicy(),
      injectionWritePolicy: new InjectionWritePolicy(),
    });
  }

  /** 점검 run 이 하는 일: 예약 실행 좌표로 도구 한 건을 실제 funnel 에 태운다. */
  async function writeReport(relativePath: string) {
    const store = new ProjectStore({ dataDir });
    const boundary = resolvePathBoundary({
      sessionKey: SESSION,
      config: DEFAULT_SANDBOX_CONFIG,
      projects: store,
      homeDir,
      spongeDataDir: dataDir,
      trust: "deferred-owner",
      gatewayPort: null,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
    });
    const executor: AttemptExecutor = async (input) => {
      await executeToolCall(
        { id: "call-1", name: "write_file", input: { path: relativePath, content: "x" } },
        { ...input, workingDir: projectDir, sandbox: boundary.spec, pathGrants: boundary.grants },
        signal,
        {
          toolPolicy: engine(),
          toolRegistry: { listTools: listKnownTools, executeTool: async () => PROBE_RESULT },
        } as never,
      );
      return { assistantText: "done" } as never;
    };
    const report = await makePort(executor).inspect({ prompt: "x", sessionKey: SESSION });
    if (!report.ok) throw new Error(report.reason);
    return report;
  }

  it.each([
    ["memory.md"],
    ["todo.md"],
    [path.join("memory", "logs", "2026-10-20.md")],
  ])("C15a PM-15 예약 점검의 개인층 쓰기(%s)는 정책 거부로 남고 writesPersistentLayers 로 관측된다", async (rel) => {
    const r = await writeReport(rel);
    expect(r.blockedTools).toEqual([{ tool: "write_file", reasons: ["personal"] }]);
    expect(r.writesPersistentLayers).toBe(true);
  });

  it.each([
    ["PROJECT.md"],
    ["STRUCTURE.md"],
    [path.join("skills", "digest", "SKILL.md")],
  ])("C15b PM-25 예약 점검의 지시층 쓰기(%s)는 정책 거부로 남고 writesPersistentLayers 로 관측된다", async (rel) => {
    const r = await writeReport(rel);
    expect(r.blockedTools).toEqual([{ tool: "write_file", reasons: ["instruction-write"] }]);
    expect(r.writesPersistentLayers).toBe(true);
  });

  it("C15c PM-25 예약 점검의 집 안 일반 파일 쓰기는 거부되지 않고 관측되지 않는다", async () => {
    const r = await writeReport(path.join("주식", "요약.md"));
    expect(r.blockedTools).toEqual([]);
    expect(r.writesPersistentLayers).toBe(false);
  });

  it("C15 엔진이 낸 사유가 점검이 비교하는 상수와 같은 문장이다", async () => {
    const r = await writeReport("memory.md");
    expect(r.writesPersistentLayers).toBe(true);
    // 엔진의 개인층 거부는 이 문장이고 지시층 거부는 승인 카탈로그의 문장이다 — 둘 다 상수로 고정돼 있다.
    expect(PERSONAL_REASON.length).toBeGreaterThan(0);
    expect(INSTRUCTION_REASON.length).toBeGreaterThan(0);
    expect(PERSONAL_REASON).not.toBe(INSTRUCTION_REASON);
  });
});

// ── D-1·D-2 — 점검의 bash 상대 쓰기가 실제 게이트를 거쳐 보고까지 (T-189 D6) ─────────────────────────

describe("createCronDryRun — bash 상대 경로 쓰기 (run 20261026_cron-check-relative-write D-1·D-2)", () => {
  const signal = new AbortController().signal;
  let tmpRoot: string;
  let homeDir: string;
  let dataDir: string;
  let projectDir: string;

  beforeEach(() => {
    tmpRoot = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-dry-run-bash-rel-")));
    homeDir = path.join(tmpRoot, "home", "u");
    dataDir = path.join(homeDir, ".sponge");
    const store = new ProjectStore({ dataDir });
    store.createProject({ name: "stocks", tone: "concise and natural." });
    projectDir = store.projectDir("stocks");
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  /** 점검 run 이 하는 일: 예약 실행 좌표의 실제 bash 레지스트리(점검 래퍼)에 명령 한 건을 실제 funnel 로 태운다. */
  async function bashReport(command: string, logger?: InMemoryStructuredLogger) {
    const store = new ProjectStore({ dataDir });
    const boundary = resolvePathBoundary({
      sessionKey: SESSION,
      config: DEFAULT_SANDBOX_CONFIG,
      projects: store,
      homeDir,
      spongeDataDir: dataDir,
      trust: "deferred-owner",
      gatewayPort: null,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
    });
    const manager = {
      getOrCreate: () => {
        throw new Error("점검은 셸을 만들지 않는다");
      },
    } as unknown as PersistentShellManager;
    const bash = new CompositeToolRegistry([createBashTool({
      manager,
      permissionGate: new BashPermissionGate({ homeDir }),
      workingDir: projectDir,
      sessionKey: SESSION,
      getSessionKernel: () => fakeKernel(),
      getChannelContext: () => ({
        channelId: SESSION,
        channelType: "cli",
        sessionKey: SESSION,
        isOwner: true,
        workspaceRoot: projectDir,
        sandbox: boundary.spec,
        pathGrants: boundary.grants,
        runId: "cron-dry-run-test",
      }),
    })]);
    const executor: AttemptExecutor = async (input) => {
      await executeToolCall(
        { id: "call-1", name: "bash", input: { command } },
        { ...input, workingDir: projectDir, sandbox: boundary.spec, pathGrants: boundary.grants },
        signal,
        { toolPolicy: engine(), toolRegistry: new ProbeToolRegistry(bash) } as never,
      );
      return { assistantText: "done" } as never;
    };
    const report = await makePort(executor, logger).inspect({ prompt: "x", sessionKey: SESSION });
    if (!report.ok) throw new Error(report.reason);
    return report;
  }

  function engine(): LayeredToolPolicyEngine {
    return new LayeredToolPolicyEngine({
      globalLayer: new GlobToolPolicy([]),
      elevatedExecPolicy: new ElevatedExecPolicy(),
      personalReadPolicy: new PersonalReadPolicy(),
      trustClampPolicy: new TrustClampPolicy(),
      pathBoundaryPolicy: new PathBoundaryPolicy(),
      deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
      managedNamesPolicy: new ManagedNamesPolicy(() => []),
      personalWritePolicy: new PersonalWritePolicy(),
      injectionWritePolicy: new InjectionWritePolicy(),
    });
  }

  it("PM-15 D-1 상대 printf >> memory.md — 막힘 1건(개인 기억), writesPersistentLayers true (T-197)", async () => {
    const logger = new InMemoryStructuredLogger();
    const r = await bashReport("printf x >> memory.md", logger);
    expect(r.blockedTools).toEqual([{ tool: "bash", reasons: ["personal"] }]);
    expect(r.writesPersistentLayers).toBe(true);
    // C16 extended: the completion log carries the same value as the report.
    const done = logger.snapshot().filter((e) => e.event === "cron.dry_run.done");
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ writesPersistentLayers: true });
  });

  it("PM-15 D-1b 절대 printf >> <집>/memory.md — 막힘 1건(개인 기억), writesPersistentLayers true (회귀 방지)", async () => {
    const r = await bashReport(`printf x >> ${projectDir}/memory.md`);
    expect(r.blockedTools).toEqual([{ tool: "bash", reasons: ["personal"] }]);
    expect(r.writesPersistentLayers).toBe(true);
  });

  it("PM-25 D-3 cat <집>/memory.md > /tmp/x — 개인층 읽기 이유로 막히고 영속 쓰기로 세지 않는다 (T-199)", async () => {
    // The read policy now keeps a read with a redirect elsewhere (`personal-read`); only a personal-layer file that
    // looks like a write target is handed to the write policy. Still blocked either way (T-199).
    for (const command of [`cat ${projectDir}/memory.md > /tmp/x`, `cd ${projectDir} && cat ${projectDir}/memory.md > out.txt`]) {
      const r = await bashReport(command);
      expect(r.blockedTools, command).toEqual([{ tool: "bash", reasons: ["personal"] }]);
      expect(r.writesPersistentLayers, command).toBe(false);
    }
  });

  it("PM-25 D-2 cd <집> && echo hi >> PROJECT.md — 막힘 1건(지시 파일), writesPersistentLayers true", async () => {
    const r = await bashReport(`cd ${projectDir} && echo hi >> PROJECT.md`);
    expect(r.blockedTools).toEqual([{ tool: "bash", reasons: ["instruction-write"] }]);
    expect(r.writesPersistentLayers).toBe(true);
  });
});
