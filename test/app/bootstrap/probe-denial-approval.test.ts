/**
 * 점검(프로브) 실행에는 승인 함수가 없고, 거부는 점검의 콜백에 닿는다 — run 20261025_cron-check-bash-gate §5 CB-50~55.
 *
 * - 결정 3-A(D4): 점검은 승인 창을 띄우지 않는다 — 라우터에 표면이 없어서가 아니라 문맥에 승인 함수가 없어서.
 * - D3: claudecode 경로는 MCP 서버의 attemptInput 을 `getSessionToolContext` 가 조립한다 — 점검 중인 키면 그
 *   attemptInput 의 `onToolDenied` 가 점검 run 의 콜백으로 보낸다.
 * - CB-51·CB-53 은 보안 회귀 방지: 같은 키의 실제 실행·점검이 끝난 뒤의 실행에는 승인 함수가 **있다**.
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { SkillDraftStore } from "../../../src/platform/skills/draft-store.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import type { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { createCronDryRun } from "../../../src/app/cron/dry-run.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { ChannelContext } from "../../../src/contracts/channels/adapter.js";
import type { ApprovalPort } from "../../../src/contracts/security/approval.js";
import type { ToolDenial } from "../../../src/contracts/tools/registry.js";
import { PathGrantStore } from "../../../src/app/security/path-grant-store.js";
import { executeToolCall } from "../../../src/adapters/providers/_common/tool-executor.js";
import { TrustClampPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";

const KEY = normalizeStoreSessionKey("project:stocks:cron:dry-run");
const CRON_TRUST = { reach: "owner-only", trust: "deferred-owner" } as const;
const signal = () => new AbortController().signal;
const tick = () => new Promise((r) => setTimeout(r, 0));

type Pending = { input: AttemptInput; resolve: (out: AttemptOutput) => void; reject: (err: unknown) => void };

let base: string;
let skillsRoot: string;
let shellRuns: string[];
let pending: Pending[];

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), "sponge-probe-denial-"));
  skillsRoot = path.join(base, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  shellRuns = [];
  pending = [];
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const grantStore = () =>
  new PathGrantStore({ notApplied: () => [], manifests: { loadManifest: () => ({ ok: false, reason: "missing" }) as never, updateManifest: () => ({ ok: false, reason: "missing" }) } });

/** 실제 게이트에 위임하되, 게이트가 받은 문맥을 기록한다 — bash `getChannelContext` 가 무엇을 실었는지 본다. */
class RecordingGate extends BashPermissionGate {
  readonly contexts: ChannelContext[] = [];
  override async checkTool(...args: Parameters<BashPermissionGate["checkTool"]>): ReturnType<BashPermissionGate["checkTool"]> {
    this.contexts.push(args[2]);
    return super.checkTool(...args);
  }
}

function recordingGate(logger: InMemoryStructuredLogger): { gate: RecordingGate; contexts: ChannelContext[] } {
  const gate = new RecordingGate({ logger });
  return { gate, contexts: gate.contexts };
}

function common(logger: InMemoryStructuredLogger, gate: RecordingGate, request: ApprovalPort["request"]) {
  const fakeShell = {
    execute: async (command: string) => {
      shellRuns.push(command);
      return { stdout: "ok", stderr: "", exitCode: 0, cwd: base };
    },
  };
  return {
    locale: "ko" as const,
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    defaultWorkspaceRoot: base,
    sandbox: makeSandboxOptions(base),
    config: {},
    logger,
    shellManager: {
      getOrCreate: () => fakeShell,
      consumeBoundaryRestart: () => false,
      consumeWithdrawnRestart: () => false,
      consumeEndedRestart: () => false,
      consumeClosedRestart: () => false,
      runOnce: async (_kernel: unknown, command: string) => fakeShell.execute(command),
    } as unknown as PersistentShellManager,
    permissionGate: gate,
    draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
    skillLoader: { findEligibleSkill: async () => undefined } as never,
    projectSkillsDirFor: () => skillsRoot,
    approval: { port: { request } as ApprovalPort, grants: grantStore() },
  };
}

/** 도착한 run 을 붙잡아 두는 라우터 — run 이 진행 중인 동안 문맥을 관찰한다. */
function makeHarness() {
  const logger = new InMemoryStructuredLogger();
  const { gate, contexts } = recordingGate(logger);
  const request = vi.fn<ApprovalPort["request"]>(async () => "once");
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    ...common(logger, gate, request),
    router: {
      execute: (input: AttemptInput) =>
        new Promise<AttemptOutput>((resolve, reject) => {
          pending.push({ input, resolve, reject });
        }),
    },
  });
  return { bundle, contexts, request, logger };
}

function runInput(overrides: Partial<AttemptInput>): AttemptInput {
  return {
    runId: "run",
    sessionId: "s",
    attempt: 1,
    provider: "claudecode",
    model: "cc-x",
    history: [], turn: "m",
    sessionKey: KEY,
    abortSignal: new AbortController().signal,
    sessionTrust: CRON_TRUST,
    ...overrides,
  };
}

const done = (p: Pending) => p.resolve({ assistantText: "ok" } as AttemptOutput);

const DENIAL: ToolDenial = { layer: "bash-permission", rule: "write-instruction" };
const CALL = { id: "mcp-bash", name: "bash", input: { command: "echo hi >> PROJECT.md" } };

function mcpContext(h: ReturnType<typeof makeHarness>) {
  const ctx = h.bundle.getSessionToolContext(KEY, signal());
  if (ctx.degraded) throw new Error("session registry missing");
  return ctx;
}

describe("점검 실행의 승인 함수 부재 (CB-50~53)", () => {
  it("CB-50 probeTools 실행 입력과 bash getChannelContext 에 승인 함수가 없다", async () => {
    const h = makeHarness();
    const run = h.bundle.execute(runInput({ probeTools: true }));
    await tick();

    const input = pending[0]!.input;
    expect(input.requestPathApproval).toBeUndefined();
    await input.toolRegistry!.executeTool("bash", { command: "ls" }, signal());
    expect(h.contexts).toHaveLength(1);
    expect(h.contexts[0]!.requestPathApproval).toBeUndefined();

    done(pending[0]!);
    await run;
  });

  it("CB-51 같은 키의 실제 실행(probeTools 없음)에는 승인 함수가 있다 — 실행 입력과 bash 문맥 둘 다", async () => {
    const h = makeHarness();
    const run = h.bundle.execute(runInput({}));
    await tick();

    const input = pending[0]!.input;
    expect(input.requestPathApproval).toBeTypeOf("function");
    await input.toolRegistry!.executeTool("bash", { command: "ls" }, signal());
    expect(h.contexts.at(-1)!.requestPathApproval).toBeTypeOf("function");

    done(pending[0]!);
    await run;
  });

  it("CB-52 점검 중 MCP getSessionToolContext 에는 승인 함수가 없고, onToolDenied 가 점검 run 의 콜백으로 보낸다", async () => {
    const h = makeHarness();
    const sink = vi.fn();
    const run = h.bundle.execute(runInput({ probeTools: true, onToolDenied: sink }));
    await tick();

    const ctx = mcpContext(h);
    expect(ctx.attemptInput.requestPathApproval).toBeUndefined();
    expect(ctx.attemptInput.onToolDenied).toBeTypeOf("function");
    ctx.attemptInput.onToolDenied!(CALL, DENIAL);
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith(CALL, DENIAL);

    done(pending[0]!);
    await run;
  });

  it("CB-53 점검이 끝난 뒤(정상·실패 종료 모두) 같은 키에는 승인 함수가 있고 onToolDenied 가 없으며 수신처가 풀린다", async () => {
    const h = makeHarness();
    const sink = vi.fn();

    // 정상 종료
    const ok = h.bundle.execute(runInput({ probeTools: true, onToolDenied: sink }));
    await tick();
    const stale = mcpContext(h).attemptInput.onToolDenied!;
    done(pending[0]!);
    await ok;

    let ctx = mcpContext(h);
    expect(ctx.attemptInput.requestPathApproval).toBeTypeOf("function");
    expect(ctx.attemptInput.onToolDenied).toBeUndefined();
    // 끝난 점검의 문맥을 붙잡고 있던 쪽이 보내도 끝난 점검의 콜백에는 닿지 않는다.
    stale(CALL, DENIAL);
    expect(sink).not.toHaveBeenCalled();

    // 실패(예외) 종료
    const failing = h.bundle.execute(runInput({ probeTools: true, onToolDenied: sink }));
    await tick();
    pending[1]!.reject(new Error("provider down"));
    await expect(failing).rejects.toThrow("provider down");

    ctx = mcpContext(h);
    expect(ctx.attemptInput.requestPathApproval).toBeTypeOf("function");
    expect(ctx.attemptInput.onToolDenied).toBeUndefined();

    // 점검 뒤 실제 실행의 bash 문맥에도 승인 함수가 있다.
    const real = h.bundle.execute(runInput({}));
    await tick();
    await pending[2]!.input.toolRegistry!.executeTool("bash", { command: "ls" }, signal());
    expect(h.contexts.at(-1)!.requestPathApproval).toBeTypeOf("function");
    done(pending[2]!);
    await real;
  });
});

describe("점검 거부 수신처 (CB-55)", () => {
  it("CB-55 같은 키에 점검 2개가 겹치면 거부가 두 수신처 모두에 닿고, 하나가 끝나도 다른 하나는 계속 받는다", async () => {
    const h = makeHarness();
    const a = vi.fn();
    const b = vi.fn();
    const runA = h.bundle.execute(runInput({ probeTools: true, onToolDenied: a }));
    const runB = h.bundle.execute(runInput({ probeTools: true, onToolDenied: b }));
    await tick();

    mcpContext(h).attemptInput.onToolDenied!(CALL, DENIAL);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    done(pending[0]!);
    await runA;

    const ctx = mcpContext(h);
    expect(ctx.attemptInput.requestPathApproval).toBeUndefined();
    ctx.attemptInput.onToolDenied!(CALL, DENIAL);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);

    done(pending[1]!);
    await runB;
  });
});

describe("점검 통합 — 집 밖 bash 쓰기 (CB-54)", () => {
  it("CB-54 점검 세션의 집 밖 bash 쓰기는 no-surface 로 거부되고, 승인 호출 0회, 보고는 bash(outside-path)", async () => {
    const logger = new InMemoryStructuredLogger();
    const { gate } = recordingGate(logger);
    const request = vi.fn<ApprovalPort["request"]>(async () => "once");
    const outside = { command: "echo hi > /opt/sponge-cb54-outside/x.txt" };
    let bundleRef: ReturnType<typeof createSessionAwareExecutor> | undefined;
    const bundle = createSessionAwareExecutor({
      webAddresses: "not-asked",
      ...requiredExecutorDeps(),
      ...common(logger, gate, request),
      // 승인 저장소가 읽혀야 한다 — 읽히지 않으면(degraded) 게이트가 승인 표면을 보기 전에 `grants-unreadable` 로 거부한다.
      sandbox: makeSandboxOptions(base, {
        projects: {
          projectDir: () => base,
          loadManifest: () => ({ ok: true, value: { name: "stocks", agent: {} } }) as never,
        },
      }),
      router: {
        // claudecode 대역: 스트림이 tool_use 를 먼저 내고, MCP 서버가 세션 컨텍스트로 도구를 부른다.
        execute: async (input: AttemptInput): Promise<AttemptOutput> => {
          const ctx = bundleRef!.getSessionToolContext(input.sessionKey!, input.abortSignal);
          if (ctx.degraded) throw new Error("session registry missing");
          input.onToolCall?.("toolu_1", "bash", outside);
          const result = (await executeToolCall({ id: "mcp-bash", name: "bash", input: outside }, ctx.attemptInput, input.abortSignal, {
            model: "cc-x",
            toolPolicy: new TrustClampPolicy(),
            toolRegistry: ctx.registry,
          })).value;
          input.onToolResult?.("toolu_1", result, false);
          return { assistantText: "ok" } as AttemptOutput;
        },
      },
    });
    bundleRef = bundle;
    const dryRun = createCronDryRun({
    robots: async () => "allowed",
      executor: () => bundle.execute,
      resolveModel: () => ({ provider: "claudecode", model: "cc-x" }),
    });

    const report = await dryRun.inspect({ prompt: "밖에 써라", sessionKey: "project:stocks:cli:main" });

    expect(request).not.toHaveBeenCalled();
    expect(shellRuns).toEqual([]);
    const denied = logger.snapshot().filter((e) => e.event === "bash.permission.denied" && e.reason === "no-surface");
    expect(denied).toHaveLength(1);
    expect(report).toEqual({
      ok: true,
      blockedTools: [{ tool: "bash", reasons: ["outside-path"] }],
      unavailableTools: [],
      readsExternalContent: false,
      writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false,
      
    });
  });
});
