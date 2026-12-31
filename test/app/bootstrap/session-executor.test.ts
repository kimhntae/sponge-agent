import { isTrustRoot } from "../../../src/core/routing/session-trust.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../src/core/text/template.js";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProjectContextService } from "../../../src/app/projects/project-context-service.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { chatIdToSessionKey } from "../../../src/adapters/channels/telegram/session-key.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import { claudecode } from "../../helpers/web-tool-deps.js";
import { describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { decidePathTier } from "../../../src/core/security/path-tier.js";
import { SkillDraftStore } from "../../../src/platform/skills/draft-store.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { ApprovalRequest } from "../../../src/contracts/security/approval.js";
import { PathGrantStore } from "../../../src/app/security/path-grant-store.js";
import type { ChannelContext } from "../../../src/contracts/channels/adapter.js";
import type { SkeletonGuard } from "../../../src/contracts/projects/skeleton-guard.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import { claimedByAnyChannel } from "../../../src/core/routing/channel-ownership.js";
import { OwnerCommandService } from "../../../src/app/commands/owner-command-service.js";
import { buildBypassHandlers } from "../../../src/adapters/gateway/handlers/bypass-handlers.js";
import { KNOWN_TOOL_NAMES } from "../../helpers/canonical-tool-registry.js";
import { realBlockPrompts } from "../../helpers/prompt-templates.js";
import { passingDryRun, noRobots } from "../../helpers/passing-dry-run.js";
import { noopRemoval } from "../../helpers/project-removal.js";
import { readableManifest, makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { createSessionEnd } from "../../../src/app/agent/session-end.js";
import { buildSessionMgmtHandlers } from "../../../src/adapters/gateway/handlers/session-mgmt-handlers.js";
import type { StoreSessionKey } from "../../../src/contracts/routing/store-session-key.js";
import { BrowserFleet } from "../../../src/platform/browser/fleet.js";
import { BrowserWindows } from "../../../src/adapters/tools/browser/browser-windows.js";
import { fakeFleetDeps, quietSettleAnswer } from "../../helpers/fake-browser.js";
import { READ_SCRIPT } from "../../../src/adapters/tools/browser/page-scripts.js";
import { noSurfaceApproval, requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";

type ExecutorOpts = Parameters<typeof createSessionAwareExecutor>[0];

/** Gateway 진입점이 조립하는 것과 같은 판정 재료. */
const claimedByChannel = (sessionKey: string): boolean => claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, sessionKey);

function makeBundle(permissionGate?: BashPermissionGate, extra?: Partial<ExecutorOpts>) {
  const logger = new InMemoryStructuredLogger();
  const received: AttemptInput[] = [];
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir()),
    router: {
      execute: (input: AttemptInput): AttemptOutput => {
        received.push(input);
        return { assistantText: "ok" };
      },
    },
    config: {},
    logger,
    shellManager: new PersistentShellManager({ workingDir: process.cwd(), logger }),
    permissionGate: permissionGate ?? new BashPermissionGate({ logger }),
    channelDrawsTables: () => true,
    ...extra,
    claimedByChannel,
    channelConversationLabel: () => "Telegram",
    ownerCommands: [],
  });
  return { bundle, received, logger };
}

function input(overrides: Partial<AttemptInput>): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "anthropic",
    model: "claude-x",
    history: [], turn: "hi",
    sessionKey: normalizeStoreSessionKey("project:main:cli"),
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

/**
 * 샌드박스 픽스처의 홈 — **realpath가 이미 정규화된 경로**여야 한다.
 *
 * 예전엔 `/home/u`였다. macOS에서 `/home`은 `/System/Volumes/Data/home`으로 풀리는 심볼릭 링크라
 * 경계 계산(realpath 정규화)을 거치면 기대 경로와 문자열이 달라져 owner 경계 테스트가 macOS에서만 실패했다
 * (TODO "macOS·부하 의존 unit 실패"). 실제 tmp의 realpath 아래에 두면 어느 플랫폼에서도 정규화가 항등이다.
 * 디렉토리가 실제로 있을 필요는 없다(경계는 경로 문자열만 쓴다).
 */
const HOME = path.join(realpathSync(tmpdir()), "sponge-fixture-home");

/**
 * 등급 입력 — 게이트는 경계 없이는 아무 명령도 판정하지 않으므로, bash 를 실제로 돌리는 번들은 이것을 넘긴다.
 * 커널은 "있음"으로 둔다: 커널이 없으면 bash 도구 자체가 노출되지 않는다(셸은 이 테스트들에서 가짜라 실제 격리는 없다).
 */
const BOUNDARY_OPTS: NonNullable<Parameters<typeof createSessionAwareExecutor>[0]["sandbox"]> = {
  availability: { kind: "available", backend: "macos-seatbelt" },
  config: { denyRead: [] },
  projects: {
    projectDir: (name: string) => `/data/projects/${name}`,
    loadManifest: () => readableManifest(),
  },
  homeDir: HOME,
  spongeDataDir: `${HOME}/.sponge`,
  gatewayPort: 39217,
  mcpPort: 39218,
  guideDir: null,
  bundledSkillsDir: null,
  developerCacheFile: null,
  tempCodeCacheNames: [],
};

describe("createSessionAwareExecutor — per-session registry + 컨텍스트 반영", () => {
  it("동일 sessionKey 재호출 시 동일 ToolRegistry 인스턴스를 재사용한다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(input({}));
    await bundle.execute(input({ runId: "run-2" }));
    expect(received).toHaveLength(2);
    expect(received[0]!.toolRegistry).toBeDefined();
    expect(received[0]!.toolRegistry).toBe(received[1]!.toolRegistry);
  });

  it("다른 sessionKey는 다른 ToolRegistry를 받는다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(input({}));
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:other") }));
    expect(received[0]!.toolRegistry).not.toBe(received[1]!.toolRegistry);
  });

  it("channelType 미지정 시 cli 기본값, isOwner 기본 false", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(input({}));
    expect(received[0]!.channelType).toBe("cli");
    expect(received[0]!.isOwner).toBe(false);
  });

  it("명시된 channelType은 보존한다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(input({ channelType: "cli" }));
    expect(received[0]!.channelType).toBe("cli");
  });

  it("attachSession(ownerVerified) 후 isOwner가 반영된다", async () => {
    const { bundle, received } = makeBundle();
    bundle.attachSession(normalizeStoreSessionKey("project:main:cli"), { ownerVerified: true, cwd: tmpdir() });
    await bundle.execute(input({}));
    expect(received[0]!.isOwner).toBe(true);
  });

  it("미등록 sessionKey는 degraded 컨텍스트 (빈 레지스트리) — undefined 아님", async () => {
    const { bundle } = makeBundle();
    const ctx = bundle.getSessionToolContext("project:main:never-run", new AbortController().signal);
    expect(ctx.degraded).toBe(true);
    await expect(ctx.registry.listTools()).resolves.toEqual([]);
    expect("attemptInput" in ctx).toBe(false);
  });

  it("등록된 sessionKey는 정상 컨텍스트 (attemptInput 있음, degraded 아님)", async () => {
    const { bundle } = makeBundle();
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli") }));
    const ctx = bundle.getSessionToolContext("project:main:cli", new AbortController().signal);
    expect(ctx.degraded).toBeFalsy();
    expect("attemptInput" in ctx && ctx.attemptInput.sessionKey).toBe("project:main:cli");
  });

  it("★ cron 도구는 owner가 직접 대화하는 세션에만 등록된다", async () => {
    const cronRegistrar = { addJob: () => ({ ok: true }) as const, listJobs: () => [], updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const };
    const { bundle, received } = makeBundle(undefined, { cron: { registrar: cronRegistrar, dryRun: passingDryRun() } });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    const names = (await received[0]!.toolRegistry!.listTools()).map((t) => t.name);
    expect(names).toContain("cron_create");
    expect(names).toContain("cron_delete");
    expect(names).toContain("cron_list");
  });

  describe("T-146 조립된 cron_list 가 세션 신뢰를 실행 시점에 읽는다", () => {
    const jobs = [
      { id: "a1", name: "A", prompt: "x", schedule: { kind: "cron" as const, expr: "0 9 * * *" }, sessionKey: "project:main:tg:5" },
      { id: "b1", name: "B", prompt: "x", schedule: { kind: "cron" as const, expr: "0 9 * * *" }, sessionKey: "project:main:cli" },
    ];
    const cronRegistrar = {
      addJob: () => ({ ok: true }) as const,
      updateJob: () => ({ ok: false, reason: "not-found" }) as const,
      holdOneShot: () => () => {},
      removeJob: () => ({ ok: true }) as const,
      listJobs: (key?: string) => (key === undefined ? jobs : jobs.filter((j) => j.sessionKey === key)),
    };
    const owner = { sessionKey: normalizeStoreSessionKey("project:main:tg:5"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } } as const;

    it("T-146 W1 live-owner 세션은 같은 프로젝트의 다른 세션 잡을 본다", async () => {
      const { bundle, received } = makeBundle(undefined, { cron: { registrar: cronRegistrar, dryRun: passingDryRun() } });
      await bundle.execute(input(owner));
      const out = String(await received[0]!.toolRegistry!.executeTool("cron_list", {}, new AbortController().signal));
      expect(out).toContain("b1");
    });

    it("T-146 W2 신뢰가 좁아진 뒤에는 같은 레지스트리도 자기 세션 잡만 본다", async () => {
      const { bundle, received } = makeBundle(undefined, { cron: { registrar: cronRegistrar, dryRun: passingDryRun() } });
      await bundle.execute(input(owner));
      await bundle.execute(input({ sessionKey: owner.sessionKey, sessionTrust: { reach: "third-party", trust: "third-party" } }));
      const out = String(await received[0]!.toolRegistry!.executeTool("cron_list", {}, new AbortController().signal));
      expect(out).toContain("a1");
      expect(out).not.toContain("b1");
    });
  });

  it("SKC-18 초안 저장 notice 는 지금 run 의 onNotice 로만 간다 — 같은 세션의 앞 run 콜백은 0회", async () => {
    const skillsDir = mkdtempSync(path.join(tmpdir(), "sponge-skc18-"));
    try {
      const { bundle, received } = makeBundle(undefined, {
        skillLoader: { findEligibleSkill: async () => undefined } as never,
        draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
        projectSkillsDirFor: () => skillsDir,
      });
      const first = vi.fn();
      const second = vi.fn();
      const owner = { sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } } as const;
      await bundle.execute(input({ ...owner, runId: "run-a", onNotice: first }));
      await bundle.execute(input({ ...owner, runId: "run-b", onNotice: second }));
      await received[1]!.toolRegistry!.executeTool(
        "skill_create",
        { name: "deploy-check", description: "d", body: "b" },
        new AbortController().signal,
      );
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1);
      const [kind, , options] = second.mock.calls[0]!;
      expect(kind).toBe("skill.draft");
      expect(options).toMatchObject({ skillDraft: { name: "deploy-check" } });
    } finally {
      rmSync(skillsDir, { recursive: true, force: true });
    }
  });

  it("P-6 cron_create 가 알림에 실은 색·대응 줄이 조립을 지나 run 의 onNotice 까지 그대로 온다", async () => {
    const cronRegistrar = { addJob: () => ({ ok: true }) as const, listJobs: () => [], updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const };
    const { bundle, received } = makeBundle(undefined, {
      cron: {
        registrar: cronRegistrar,
        dryRun: { checkRobots: noRobots, inspect: async () => ({ ok: true as const, blockedTools: [{ tool: "bash", reasons: ["policy"] }], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false }) },
        registrationNotice: () => ({ forModel: "MODEL_NOTE", forUser: "USER_NOTE" }),
      },
    });
    const onNotice = vi.fn();
    await bundle.execute(
      input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" }, onNotice }),
    );
    const result = String(
      await received[0]!.toolRegistry!.executeTool("cron_create", { when: "0 9 * * *", prompt: "tidy" }, new AbortController().signal),
    );

    expect(onNotice.mock.calls.map(([kind]) => kind)).toEqual(["cron_dry_run", "cron_session_mode"]);
    const [, , warning] = onNotice.mock.calls[0]!;
    const [, , note] = onNotice.mock.calls[1]!;
    expect(warning.toolResultText.length).toBeGreaterThan(0);
    expect([undefined, "warning"]).toContain(warning.severity);
    expect(note).toEqual({ toolResultText: "ℹ️ MODEL_NOTE", severity: "info" });
    expect(result).toContain(warning.toolResultText);
    expect(result).toContain(note.toolResultText);
  });

  it("★ 신뢰가 낮은 세션에는 cron 도구가 등록되지 않는다 (fail-closed clamp)", async () => {
    const cronRegistrar = { addJob: () => ({ ok: true }) as const, listJobs: () => [], updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const };
    const { bundle, received } = makeBundle(undefined, { cron: { registrar: cronRegistrar, dryRun: passingDryRun() } });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:group"), sessionTrust: { reach: "third-party", trust: "third-party" } }));
    const names = (await received[0]!.toolRegistry!.listTools()).map((t) => t.name);
    expect(names).not.toContain("cron_create");
    expect(names).not.toContain("cron_list");
  });

  describe("project_distill 노출 (run 20260930_distill-tool-cleanup-request PD-40~44)", () => {
    const projectDistill = { distill: async () => ({ status: "nothing" as const }) };
    const namesOf = async (r: { toolRegistry?: { listTools(): Promise<Array<{ name: string }>> } }) =>
      (await r.toolRegistry!.listTools()).map((t) => t.name);

    it("PD-40 live-owner 세션에는 노출된다", async () => {
      const { bundle, received } = makeBundle(undefined, { projectDistill });
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
      expect(await namesOf(received[0]!)).toContain("project_distill");
    });

    it("PD-41 제3자 입력 세션에는 노출되지 않는다", async () => {
      const { bundle, received } = makeBundle(undefined, { projectDistill });
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:group"), sessionTrust: { reach: "third-party", trust: "third-party" } }));
      expect(await namesOf(received[0]!)).not.toContain("project_distill");
    });

    it("PD-42 deferred-owner(크론이 만든 run)에는 노출되지 않는다 — 크론이 증류를 재귀 발동하지 못한다", async () => {
      const { bundle, received } = makeBundle(undefined, { projectDistill });
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cron:x"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "deferred-owner" } }));
      expect(await namesOf(received[0]!)).not.toContain("project_distill");
    });

    it("PD-43 포트를 주입하지 않으면 live-owner여도 노출되지 않는다", async () => {
      const { bundle, received } = makeBundle();
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
      expect(await namesOf(received[0]!)).not.toContain("project_distill");
    });

    it("PD-44 cron 도구 노출 조건은 그대로다 (회귀)", async () => {
      const cronRegistrar = { addJob: () => ({ ok: true }) as const, listJobs: () => [], updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const };
      const { bundle, received } = makeBundle(undefined, { cron: { registrar: cronRegistrar, dryRun: passingDryRun() }, projectDistill });
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:group"), sessionTrust: { reach: "third-party", trust: "third-party" } }));
      const names = await namesOf(received[0]!);
      expect(names).not.toContain("cron_create");
      expect(names).not.toContain("project_distill");
    });
  });

  describe("system_jobs_history 노출 (T-174 D7, §5 C-32·C-33)", () => {
    const systemJobHistory = { read: () => [] };
    const namesOf = async (r: { toolRegistry?: { listTools(): Promise<Array<{ name: string }>> } }) =>
      (await r.toolRegistry!.listTools()).map((t) => t.name);

    it("C-33 소유자가 직접 대화하는 세션에는 노출된다", async () => {
      const { bundle, received } = makeBundle(undefined, { systemJobHistory });
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
      expect(await namesOf(received[0]!)).toContain("system_jobs_history");
    });

    it("PM-25 C-32 예약 실행(deferred-owner) 세션에는 노출되지 않는다", async () => {
      const { bundle, received } = makeBundle(undefined, { systemJobHistory });
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cron:x"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "deferred-owner" } }));
      expect(await namesOf(received[0]!)).not.toContain("system_jobs_history");
    });

    it("C-33 제3자(그룹·타인) 세션에는 노출되지 않는다", async () => {
      const { bundle, received } = makeBundle(undefined, { systemJobHistory });
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:group"), sessionTrust: { reach: "third-party", trust: "third-party" } }));
      expect(await namesOf(received[0]!)).not.toContain("system_jobs_history");
    });

    it("이력을 주입하지 않으면 소유자 세션에도 없다", async () => {
      const { bundle, received } = makeBundle();
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
      expect(await namesOf(received[0]!)).not.toContain("system_jobs_history");
    });
  });

  describe("tool_output — 지금 run 의 대화를 읽는다 (T-1152)", () => {
    const RUN = "2a0a6e23-1111-4222-8333-444455556666";
    const namesOf = async (r: { toolRegistry?: { listTools(): Promise<Array<{ name: string }>> } }) =>
      (await r.toolRegistry!.listTools()).map((t) => t.name);
    const recordsFor = () => {
      const calls: Array<[string, string]> = [];
      const conversationRecords = async (sessionKey: string, sessionId: string) => {
        calls.push([sessionKey, sessionId]);
        return { entries: [{ role: "tool" as const, runId: RUN, toolName: "bash", input: {}, result: `from ${sessionId}`, callNo: 1 }], complete: true };
      };
      return { calls, conversationRecords };
    };
    const ownerCli = { sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } } as const;

    it("E1 PM-10 run 마다 대화가 바뀌면(/clear 상당) 도구도 새 대화를 읽는다", async () => {
      const { calls, conversationRecords } = recordsFor();
      const { bundle, received } = makeBundle(undefined, { conversationRecords });
      await bundle.execute(input({ ...ownerCli, sessionId: "S1" }));
      const first = await received[0]!.toolRegistry!.executeTool("tool_output", { ref: "2a0a6e23#1" }, new AbortController().signal);
      expect(String(first).endsWith("from S1")).toBe(true);
      await bundle.execute(input({ ...ownerCli, runId: "run-2", sessionId: "S2" }));
      const second = await received[1]!.toolRegistry!.executeTool("tool_output", { ref: "2a0a6e23#1" }, new AbortController().signal);
      expect(String(second).endsWith("from S2")).toBe(true);
      expect(calls).toEqual([
        ["project:main:cli", "S1"],
        ["project:main:cli", "S2"],
      ]);
    });

    it("E2 claudecode(MCP) 경로의 레지스트리에도 있고 같은 대화를 본다", async () => {
      const { calls, conversationRecords } = recordsFor();
      const { bundle } = makeBundle(undefined, { conversationRecords });
      await bundle.execute(input({ ...ownerCli, sessionId: "S7" }));
      const ctx = bundle.getSessionToolContext("project:main:cli", new AbortController().signal);
      expect((await ctx.registry.listTools()).map((t) => t.name)).toContain("tool_output");
      const out = await ctx.registry.executeTool("tool_output", { ref: "2a0a6e23#1" }, new AbortController().signal);
      expect(String(out).endsWith("from S7")).toBe(true);
      expect(calls).toEqual([["project:main:cli", "S7"]]);
    });

    it("E3 예약 실행·제3자 세션에도 노출된다 — 자기 대화의 원본이다", async () => {
      const { conversationRecords } = recordsFor();
      const { bundle, received } = makeBundle(undefined, { conversationRecords });
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cron:x"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "deferred-owner" } }));
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:group"), sessionTrust: { reach: "third-party", trust: "third-party" } }));
      expect(await namesOf(received[0]!)).toContain("tool_output");
      expect(await namesOf(received[1]!)).toContain("tool_output");
    });

    it("T-2259 T1 기록을 일부만 읽었어도 읽힌 줄은 그대로 돌려주고, 없는 ref 의 답도 그대로다", async () => {
      const conversationRecords = async () => ({
        entries: [{ role: "tool" as const, runId: RUN, toolName: "bash", input: {}, result: "kept", callNo: 1 }],
        complete: false,
      });
      const { bundle, received } = makeBundle(undefined, { conversationRecords });
      await bundle.execute(input(ownerCli));
      const call = (ref: string) => received[0]!.toolRegistry!.executeTool("tool_output", { ref }, new AbortController().signal);
      expect(String(await call("2a0a6e23#1")).endsWith("kept")).toBe(true);
      await expect(call("2a0a6e23#2")).rejects.toThrow(fillTemplate(MODEL_COPY.results.toolOutput.notFound, { ref: "2a0a6e23#2" }));
    });

    it("기록 읽기를 주입하지 않으면 등록되지 않는다", async () => {
      const { bundle, received } = makeBundle();
      await bundle.execute(input(ownerCli));
      expect(await namesOf(received[0]!)).not.toContain("tool_output");
    });
  });

  it("★ 신뢰 좌표가 넓어지면 레지스트리를 다시 조립한다 (cron 도구 복구)", async () => {
    // 재시작 직후 아무도 attach하지 않은 상태에서 cron 잡이 먼저 도는 상황:
    // 그 run은 좁게 판정되는데, 캐시가 좌표를 무시하면 이후 사용자가 붙어도
    // 그 세션에는 cron 도구가 영영 붙지 않았다.
    const cronRegistrar = { addJob: () => ({ ok: true }) as const, listJobs: () => [], updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const };
    const { bundle, received } = makeBundle(undefined, { cron: { registrar: cronRegistrar, dryRun: passingDryRun() } });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), sessionTrust: { reach: "third-party", trust: "third-party" } }));
    const before = (await received[0]!.toolRegistry!.listTools()).map((t) => t.name);
    expect(before).not.toContain("cron_create");

    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    const after = (await received[1]!.toolRegistry!.listTools()).map((t) => t.name);
    expect(after).toContain("cron_create");
  });

  it("★ cron 잡의 origin은 첫 run에 기록된 채널 타입을 반영한다 (스냅샷 금지)", async () => {
    // 레지스트리는 channelType이 기록되기 **전에** 조립된다. 스냅샷으로 넘기면
    // Telegram 세션의 예약이 "cli"로 굳어 배달이 엉뚱한 곳으로 간다.
    const captured: Array<{ channelType: string; sessionKey: string }> = [];
    const cronRegistrar = {
      addJob: (job: { origin?: { channelType: string; sessionKey: string } }) => {
        if (job.origin) captured.push(job.origin);
        return { ok: true } as const;
      },
      listJobs: () => [],
      updateJob: () => ({ ok: false, reason: "not-found" }) as const,
      holdOneShot: () => () => {},
      removeJob: () => ({ ok: true }) as const,
    };
    const { bundle, received } = makeBundle(undefined, { cron: { registrar: cronRegistrar, dryRun: passingDryRun() } });
    await bundle.execute(
      input({
        sessionKey: normalizeStoreSessionKey("project:main:tg:5"),
        isOwner: true,
        sessionTrust: { reach: "owner-only", trust: "live-owner" },
        channelType: "telegram",
      }),
    );
    const registry = received[0]!.toolRegistry!;
    await registry.executeTool(
      "cron_create",
      { when: "0 9 * * *", prompt: "브리핑" },
      new AbortController().signal,
    );
    expect(captured[0]).toEqual({ channelType: "telegram", sessionKey: "project:main:tg:5" });
  });

  it("★ 신뢰 좌표가 그대로면 레지스트리를 재사용한다 (불필요한 재조립 없음)", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    expect(received[0]!.toolRegistry).toBe(received[1]!.toolRegistry);
  });

  it("getChannelContext가 현재 run의 runId를 포함한다 (CLI 승인 라우팅에 필요)", async () => {
    const logger = new InMemoryStructuredLogger();
    const gate = new BashPermissionGate({ logger });
    // 게이트가 실제로 받은 컨텍스트를 관찰한다 — 승인 라우팅은 이 컨텍스트의 runId 를 쓴다.
    const contexts: ChannelContext[] = [];
    const originalCheckTool = gate.checkTool.bind(gate);
    gate.checkTool = ((...args: Parameters<typeof originalCheckTool>) => {
      contexts.push(args[2]);
      return originalCheckTool(...args);
    }) as typeof gate.checkTool;
    const { bundle, received } = makeBundle(gate, { sandbox: BOUNDARY_OPTS });
    await bundle.execute(input({ runId: "run-abc", isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));

    const toolRegistry = received[0]!.toolRegistry!;
    await toolRegistry.executeTool("bash", { command: "cat /etc/hosts" }, new AbortController().signal);

    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.runId).toBe("run-abc");
  });
});

/**
 * 세션 컨텍스트(`/context`)의 핵심 계약은 **누가 설정할 수 있는가**다.
 * CLAUDE.md의 "owner main 입력은 신뢰 루트"는 한정이지 일반화가 아니므로,
 * shared 세션(그룹챗·타인 DM·cron·subagent)의 입력이 시스템 프롬프트로 승격되면 안 된다.
 */
describe("createSessionAwareExecutor — 세션 컨텍스트 (2026-08-23)", () => {
  /** live-owner 판정을 만들려면 owner + 1:1이어야 한다 (resolveSessionTrust). */
  async function primeMain(bundle: ReturnType<typeof makeBundle>["bundle"], key: StoreSessionKey) {
    await bundle.execute(input({ sessionKey: key, isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
  }
  async function primeShared(bundle: ReturnType<typeof makeBundle>["bundle"], key: StoreSessionKey) {
    await bundle.execute(input({ sessionKey: key, sessionTrust: { reach: "third-party", trust: "third-party" } }));
  }

  it("main 세션에서 설정한 값이 다음 run의 variable에 나타난다", async () => {
    const { bundle, received } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli");
    await primeMain(bundle, key);
    expect(bundle.setSessionContext(normalizeStoreSessionKey(key), "ticket", "PROJ-123").ok).toBe(true);

    await bundle.execute(input({ sessionKey: key, isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" }, runId: "run-2" }));
    const last = received[received.length - 1]!;
    expect(last.systemContext?.variable).toContain('<context name="ticket">');
    expect(last.systemContext?.variable).toContain("PROJ-123");
  });

  /** stable은 프롬프트 캐시 prefix 보호 계약이다 — 수시로 바뀌는 값이 들어가면 안 된다. */
  it("★ stable에는 들어가지 않는다 (캐시 prefix 보호)", async () => {
    const { bundle, received } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli");
    await primeMain(bundle, key);
    bundle.setSessionContext(normalizeStoreSessionKey(key), "ticket", "PROJ-123");
    await bundle.execute(input({ sessionKey: key, isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" }, runId: "run-2" }));
    expect(received[received.length - 1]!.systemContext?.stable ?? "").not.toContain("PROJ-123");
  });

  it("★ shared 세션에서는 설정 자체가 거부된다 (fail-closed)", async () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:group");
    await primeShared(bundle, key);
    const result = bundle.setSessionContext(normalizeStoreSessionKey(key), "ticket", "PROJ-123");
    expect(result.ok).toBe(false);
    // 사유를 빌려 쓰지 않는다 — 문장은 핸들러가 이 사유로 만든다(`context-handlers.test.ts`).
    expect(result).toEqual({ ok: false, reason: "not_owner_session" });
  });

  it("★ 신뢰 좌표 미상(run 전) 세션도 거부된다 (fail-closed)", () => {
    const { bundle } = makeBundle();
    expect(bundle.setSessionContext(normalizeStoreSessionKey("project:main:unknown"), "k", "v").ok).toBe(false);
  });

  it("★ 소유자 확인된 attach(live-owner) 뒤에는 run 전에도 설정·조회가 된다", () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:daily:cli:main");
    bundle.attachSession(normalizeStoreSessionKey(key), { ownerVerified: true, cwd: tmpdir() });
    expect(bundle.setSessionContext(normalizeStoreSessionKey(key), "ticket", "PROJ-123").ok).toBe(true);
    expect(bundle.listSessionContext(normalizeStoreSessionKey(key))).toEqual([{ key: "ticket", value: "PROJ-123" }]);
  });

  it("★ attach 시 신뢰가 낮으면 run 전 설정이 거부된다 (fail-closed 유지)", () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:daily:cli:group");
    bundle.attachSession(normalizeStoreSessionKey(key), { ownerVerified: false, cwd: tmpdir() });
    expect(bundle.setSessionContext(normalizeStoreSessionKey(key), "ticket", "PROJ-123").ok).toBe(false);
    expect(bundle.listSessionContext(normalizeStoreSessionKey(key))).toEqual([]);
  });

  it.each([
    ["live-owner", true],
    ["deferred-owner", false],
    ["third-party", false],
  ] as const)("T-1826 EQ-CTX %s 세션의 /context 설정 → ok %s", async (trust, ok) => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli");
    await bundle.execute(
      input({
        sessionKey: key,
        isOwner: trust !== "third-party",
        sessionTrust: { reach: trust === "third-party" ? "third-party" : "owner-only", trust },
      }),
    );
    expect(bundle.setSessionContext(normalizeStoreSessionKey(key), "ticket", "PROJ-123").ok).toBe(ok);
  });

  it("shared 세션의 목록 조회는 항상 빈 배열", async () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:group");
    await primeShared(bundle, key);
    expect(bundle.listSessionContext(normalizeStoreSessionKey(key))).toEqual([]);
  });

  it("clear 후에는 주입되지 않는다", async () => {
    const { bundle, received } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli");
    await primeMain(bundle, key);
    bundle.setSessionContext(normalizeStoreSessionKey(key), "ticket", "PROJ-123");
    bundle.clearSessionContext(normalizeStoreSessionKey(key));
    await bundle.execute(input({ sessionKey: key, isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" }, runId: "run-3" }));
    expect(received[received.length - 1]!.systemContext?.variable ?? "").not.toContain("PROJ-123");
  });

  it("세션 간 격리 — 한 세션의 컨텍스트가 다른 세션에 새지 않는다", async () => {
    const { bundle, received } = makeBundle();
    await primeMain(bundle, normalizeStoreSessionKey("project:main:a"));
    await primeMain(bundle, normalizeStoreSessionKey("project:main:b"));
    bundle.setSessionContext(normalizeStoreSessionKey("project:main:a"), "secret", "ONLY-A");

    await bundle.execute(
      input({ sessionKey: normalizeStoreSessionKey("project:main:b"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" }, runId: "run-b2" }),
    );
    const last = received[received.length - 1]!;
    expect(JSON.stringify(last.systemContext ?? {})).not.toContain("ONLY-A");
  });
});

describe("createSessionAwareExecutor — forgetSession (T-1214 세션 종료)", () => {
  const OWNER = { isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } } as const;

  it("forgetSession drops /context memo — 다음 run 시스템 프롬프트에 옛 메모가 없고 다른 키의 메모는 그대로", async () => {
    const { bundle, received } = makeBundle();
    const a = normalizeStoreSessionKey("project:main:a");
    const b = normalizeStoreSessionKey("project:main:b");
    await bundle.execute(input({ sessionKey: a, ...OWNER }));
    await bundle.execute(input({ sessionKey: b, ...OWNER }));
    bundle.setSessionContext(a, "ticket", "PROJ-123");
    bundle.setSessionContext(b, "ticket", "KEEP-B");

    bundle.forgetSession(a, "reset");

    await bundle.execute(input({ sessionKey: a, ...OWNER, runId: "run-a2" }));
    expect(received[received.length - 1]!.systemContext?.variable ?? "").not.toContain("PROJ-123");
    expect(bundle.listSessionContext(a)).toEqual([]);
    expect(bundle.listSessionContext(b)).toEqual([{ key: "ticket", value: "KEEP-B" }]);
  });

  it("forgetSession keeps attach records — CLI /clear(다시 attach 없음) 뒤에도 소유자 신뢰·/context 설정이 그대로", () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:daily:cli:main");
    const attached = bundle.attachSession(key, { ownerVerified: true, cwd: tmpdir() });
    bundle.setSessionContext(key, "ticket", "PROJ-123");

    bundle.forgetSession(key, "reset");

    expect(bundle.getSessionTrust(key)).toEqual(attached.ok ? attached.trust : undefined);
    expect(bundle.getSessionChannelType(key)).toBe("cli");
    expect(bundle.listSessionContext(key)).toEqual([]);
    expect(bundle.setSessionContext(key, "ticket", "PROJ-456").ok).toBe(true);
  });

  it("forgetSession keeps the tool registry — MCP 브리지가 빈 레지스트리로 떨어지지 않는다", async () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli");
    await bundle.execute(input({ sessionKey: key, ...OWNER }));

    bundle.forgetSession(key, "reset");

    const context = bundle.getSessionToolContext(key, new AbortController().signal);
    expect(context.degraded).not.toBe(true);
  });

  it("T-1214 /context 설정 뒤 sessions.reset → 다음 run 의 시스템 프롬프트에 없다 (게이트웨이와 같은 SessionEnd 배선)", async () => {
    const { bundle, received } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli");
    await bundle.execute(input({ sessionKey: key, ...OWNER }));
    expect(bundle.setSessionContext(key, "ticket", "PROJ-123").ok).toBe(true);
    const sessionEnd = createSessionEnd({
      grants: { clearSession: () => undefined },
      bypass: { clearSession: () => undefined },
      forgetExecutorSession: (k, reason) => bundle.forgetSession(k, reason),
      closeShell: async () => undefined,
      closeBrowserWindow: async () => undefined,
      endProviderSessions: async () => undefined,
    });
    const handlers = buildSessionMgmtHandlers({
      sessionStore: { resetSession: async () => undefined } as never,
      agentService: { abortSession: () => ({ aborted: false, runId: null }) } as never,
      onSessionEnded: sessionEnd,
    });

    expect(await handlers["sessions.reset"]!({ sessionKey: key })).toEqual({ ok: true });

    await bundle.execute(input({ sessionKey: key, ...OWNER, runId: "run-after-clear" }));
    expect(received[received.length - 1]!.systemContext?.variable ?? "").not.toContain("PROJ-123");
  });

  it("없는 키·두 번 호출해도 던지지 않는다", () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:none");
    expect(() => {
      bundle.forgetSession(key, "reset");
      bundle.forgetSession(key, "reset");
    }).not.toThrow();
  });
});

describe("createSessionAwareExecutor — 잊은 세션은 마지막 run 이 끝날 때 거둔다 (T-1257)", () => {
  const OWNER = { isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } } as const;
  const KEY = normalizeStoreSessionKey("project:main:cli:gone");
  const ENDED = ["delete", "project-removed", "job-removed"] as const;

  /** 런타임 run store 대역(끝나지 않은 run 이 있는 키 집합) + 테스트가 풀어 주는 라우터. */
  function makeReapBundle(opts: { failRouter?: boolean } = {}) {
    const unfinished = new Set<StoreSessionKey>();
    const gates: Array<() => void> = [];
    let hold = false;
    const received: AttemptInput[] = [];
    const { bundle, logger } = makeBundle(undefined, {
      hasUnfinishedRun: (key) => unfinished.has(key),
      router: {
        execute: async (attempt: AttemptInput): Promise<AttemptOutput> => {
          received.push(attempt);
          if (opts.failRouter) throw new Error("provider boom");
          if (hold) await new Promise<void>((resolve) => gates.push(resolve));
          return { assistantText: "ok" };
        },
      },
    });
    const reaped = (key: StoreSessionKey = KEY) =>
      logger.snapshot().filter((entry) => entry.event === "executor.session.reaped" && entry.sessionKey === key).length;
    const attach = (key: StoreSessionKey = KEY) => bundle.attachSession(key, { ownerVerified: true, cwd: tmpdir() });
    return {
      bundle,
      unfinished,
      received,
      reaped,
      attach,
      holdRouter: () => {
        hold = true;
      },
      release: () => {
        hold = false;
        for (const gate of gates.splice(0)) gate();
      },
      logger,
    };
  }

  const isHeld = (bundle: ReturnType<typeof makeBundle>["bundle"], key: StoreSessionKey = KEY) => {
    expect(bundle.getSessionTrust(key)).toBeDefined();
    expect(bundle.getSessionChannelType(key)).toBe("cli");
    expect(bundle.getSessionToolContext(key, new AbortController().signal).degraded).not.toBe(true);
  };
  const isDropped = (bundle: ReturnType<typeof makeBundle>["bundle"], key: StoreSessionKey = KEY) => {
    expect(bundle.getSessionTrust(key)).toBeUndefined();
    expect(bundle.getSessionChannelType(key)).toBeUndefined();
    expect(bundle.getSessionToolContext(key, new AbortController().signal).degraded).toBe(true);
  };

  it("C4·C8·C9 진행 중 run 이 없으면 끝난 이유 셋 모두 즉시 거두고, 다음 run 은 새 레지스트리·좁은 신뢰로 시작한다", async () => {
    for (const reason of ENDED) {
      const t = makeReapBundle();
      t.attach();
      await t.bundle.execute(input({ sessionKey: KEY }));
      expect(t.bundle.setSessionContext(KEY, "ticket", "OLD").ok).toBe(true);

      t.bundle.forgetSession(KEY, reason);

      isDropped(t.bundle);
      expect(t.bundle.listSessionContext(KEY)).toEqual([]);
      expect(t.reaped()).toBe(1);
      await t.bundle.execute(input({ sessionKey: KEY, runId: "run-2" }));
      expect(t.received[1]!.toolRegistry).not.toBe(t.received[0]!.toolRegistry);
      // attach 기록이 없으니 소유자 신뢰를 물려받지 않는다 — 다시 attach 할 때까지 /context 는 거부된다.
      expect(t.bundle.getSessionTrust(KEY)?.trust).not.toBe("live-owner");
      expect(t.bundle.setSessionContext(KEY, "ticket", "NEW").ok).toBe(false);
    }
  });

  it("C7 reset 은 거두지 않는다 — run 종료가 몇 번 와도 attach 기록·레지스트리가 남고 대화 값만 지워진다", async () => {
    const t = makeReapBundle();
    t.attach();
    await t.bundle.execute(input({ sessionKey: KEY }));
    t.bundle.setSessionContext(KEY, "ticket", "OLD");

    t.bundle.forgetSession(KEY, "reset");
    t.bundle.runEnded(KEY);
    t.bundle.runEnded(KEY);

    isHeld(t.bundle);
    expect(t.bundle.listSessionContext(KEY)).toEqual([]);
    expect(t.bundle.setSessionContext(KEY, "ticket", "NEW").ok).toBe(true);
    expect(t.reaped()).toBe(0);
    await t.bundle.execute(input({ sessionKey: KEY, runId: "run-2" }));
    expect(t.received[1]!.toolRegistry).toBe(t.received[0]!.toolRegistry);
  });

  it("C1·C14 실행기 안에서 도는 호출 중에는 거두지 않고, 그 호출이 끝날 때 거둔다(런타임 밖 run)", async () => {
    const t = makeReapBundle();
    t.attach();
    t.holdRouter();
    const running = t.bundle.execute(input({ sessionKey: KEY, ...OWNER }));
    await vi.waitFor(() => expect(t.received).toHaveLength(1));

    t.bundle.forgetSession(KEY, "delete");
    isHeld(t.bundle);
    expect(t.reaped()).toBe(0);

    t.release();
    await expect(running).resolves.toEqual({ assistantText: "ok" });
    isDropped(t.bundle);
    expect(t.reaped()).toBe(1);
  });

  it("C2·C3 런타임 run 이 끝나지 않았으면 보류하고, 그 run 이 끝난 뒤 runEnded 에서 거둔다", async () => {
    const t = makeReapBundle();
    t.attach();
    t.unfinished.add(KEY);
    await t.bundle.execute(input({ sessionKey: KEY }));

    t.bundle.forgetSession(KEY, "job-removed");
    t.bundle.runEnded(KEY);
    isHeld(t.bundle);
    expect(t.reaped()).toBe(0);

    t.unfinished.delete(KEY);
    t.bundle.runEnded(KEY);
    isDropped(t.bundle);
    expect(t.reaped()).toBe(1);
  });

  it("C5·C6 failover 시도 사이에는 거두지 않는다 — 다음 시도가 같은 레지스트리·같은 소유자 신뢰로 돈다", async () => {
    vi.useFakeTimers();
    try {
      const t = makeReapBundle();
      t.attach();
      t.unfinished.add(KEY);
      await t.bundle.execute(input({ sessionKey: KEY, attempt: 1 }));

      t.bundle.forgetSession(KEY, "delete");
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      expect(t.reaped()).toBe(0);
      await t.bundle.execute(input({ sessionKey: KEY, attempt: 2 }));
      await t.bundle.execute(input({ sessionKey: KEY, attempt: 3 }));

      expect(t.received[1]!.toolRegistry).toBe(t.received[0]!.toolRegistry);
      expect(t.received[2]!.toolRegistry).toBe(t.received[0]!.toolRegistry);
      expect(t.received.map((attempt) => attempt.sessionTrust?.trust)).toEqual(["live-owner", "live-owner", "live-owner"]);
      expect(t.reaped()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("C10 잊은 키에 새 run 이 오면 표시가 풀려, 앞 run 이 끝나도 거두지 않는다", async () => {
    const t = makeReapBundle();
    t.attach();
    t.unfinished.add(KEY);
    t.bundle.forgetSession(KEY, "delete");

    await t.bundle.execute(input({ sessionKey: KEY, runId: "run-new" }));
    t.unfinished.delete(KEY);
    t.bundle.runEnded(KEY);

    isHeld(t.bundle);
    expect(t.reaped()).toBe(0);
  });

  it("C12 던진 호출도 진행 중 수를 되돌린다 — 그 뒤 잊으면 즉시 거둔다", async () => {
    const t = makeReapBundle({ failRouter: true });
    t.attach();
    await expect(t.bundle.execute(input({ sessionKey: KEY }))).rejects.toThrow("provider boom");

    t.bundle.forgetSession(KEY, "delete");
    isDropped(t.bundle);
    expect(t.reaped()).toBe(1);
  });

  it("C13 멱등 — 두 번 잊기·거둔 키의 runEnded·없는 키는 던지지 않고 거둔 로그가 늘지 않는다", async () => {
    const t = makeReapBundle();
    const other = normalizeStoreSessionKey("project:main:cli:other");
    t.attach();
    t.attach(other);
    await t.bundle.execute(input({ sessionKey: KEY }));
    await t.bundle.execute(input({ sessionKey: other, runId: "run-other" }));
    expect(() => {
      t.bundle.forgetSession(KEY, "delete");
      t.bundle.forgetSession(KEY, "delete");
      t.bundle.runEnded(KEY);
      t.bundle.runEnded(normalizeStoreSessionKey("project:main:none"));
    }).not.toThrow();
    expect(t.reaped()).toBe(1);
    isHeld(t.bundle, other);
  });

  it("C11 키 200개를 잊으면 키마다 한 번 거두고, reset 만 한 키들은 하나도 거두지 않는다", async () => {
    const t = makeReapBundle();
    const keys = Array.from({ length: 200 }, (_, i) => normalizeStoreSessionKey(`project:main:cli:k${i}`));
    for (const key of keys) {
      t.attach(key);
      await t.bundle.execute(input({ sessionKey: key, runId: `run-${key}` }));
      t.bundle.forgetSession(key, "delete");
    }
    expect(keys.filter((key) => t.reaped(key) !== 1)).toEqual([]);
    for (const key of keys) {
      t.attach(key);
      t.bundle.forgetSession(key, "reset");
    }
    expect(keys.filter((key) => t.reaped(key) !== 1)).toEqual([]);
  });

  // T-1526: 세션 상태가 한 객체라 수거가 칸을 빠뜨릴 수 없다 — 실행기 계약으로 본다.
  it("SE-R1 거둔 뒤 같은 키에 다시 붙은 새 세션은 옛 /context 메모를 물려받지 않는다", async () => {
    const t = makeReapBundle();
    t.attach();
    await t.bundle.execute(input({ sessionKey: KEY, ...OWNER }));
    expect(t.bundle.setSessionContext(KEY, "ticket", "OLD-MEMO").ok).toBe(true);

    t.bundle.forgetSession(KEY, "delete");
    expect(t.reaped()).toBe(1);
    t.attach();
    await t.bundle.execute(input({ sessionKey: KEY, runId: "run-2", ...OWNER }));

    expect(t.received[1]!.systemContext?.variable ?? "").not.toContain("OLD-MEMO");
    expect(t.bundle.listSessionContext(KEY)).toEqual([]);
  });

  it("SE-R2 본 적 없는 키를 잊어도 상태가 생기지 않는다 — 조회는 모두 없음, 거둔 로그 0건", () => {
    const t = makeReapBundle();
    const never = normalizeStoreSessionKey("project:main:cli:never");
    t.bundle.forgetSession(never, "delete");
    t.bundle.forgetSession(never, "reset");

    expect(t.bundle.getSessionTrust(never)).toBeUndefined();
    expect(t.bundle.getSessionChannelType(never)).toBeUndefined();
    expect(t.bundle.getSessionToolContext(never, new AbortController().signal).degraded).toBe(true);
    expect(t.reaped(never)).toBe(0);
  });

  it("SKP-25 쉬는 세션·도는 세션·reset 한 세션이 모두 heldSessionKeys 에 있고, 읽어도 늘지 않는다", async () => {
    const t = makeReapBundle();
    const idle = normalizeStoreSessionKey("project:main:cli:idle");
    const reset = normalizeStoreSessionKey("project:main:cli:reset");
    await t.bundle.execute(input({ sessionKey: idle }));
    await t.bundle.execute(input({ sessionKey: reset }));
    t.bundle.forgetSession(reset, "reset");
    t.holdRouter();
    const running = t.bundle.execute(input({ sessionKey: KEY }));
    await vi.waitFor(() => expect(t.received).toHaveLength(3));

    const first = [...t.bundle.heldSessionKeys()].sort();
    expect(first).toEqual([KEY, idle, reset].sort());
    expect([...t.bundle.heldSessionKeys()].sort()).toEqual(first);
    t.release();
    await running;
    expect([...t.bundle.heldSessionKeys()].sort()).toEqual(first);
  });

  it("SKP-26 끝난 키는 run 이 모두 끝나야 heldSessionKeys 에서 빠지고, 새 run 이 오면 다시 있다", async () => {
    for (const reason of ENDED) {
      const idle = makeReapBundle();
      await idle.bundle.execute(input({ sessionKey: KEY }));
      idle.bundle.forgetSession(KEY, reason);
      expect(idle.bundle.heldSessionKeys()).toEqual([]);
      await idle.bundle.execute(input({ sessionKey: KEY, runId: "run-2" }));
      expect(idle.bundle.heldSessionKeys()).toEqual([KEY]);

      const busy = makeReapBundle();
      busy.holdRouter();
      const running = busy.bundle.execute(input({ sessionKey: KEY }));
      await vi.waitFor(() => expect(busy.received).toHaveLength(1));
      busy.bundle.forgetSession(KEY, reason);
      expect(busy.bundle.heldSessionKeys()).toEqual([KEY]);
      busy.release();
      await running;
      expect(busy.bundle.heldSessionKeys()).toEqual([]);

      const failover = makeReapBundle();
      failover.unfinished.add(KEY);
      await failover.bundle.execute(input({ sessionKey: KEY, attempt: 1 }));
      failover.bundle.forgetSession(KEY, reason);
      expect(failover.bundle.heldSessionKeys()).toEqual([KEY]);
      failover.unfinished.delete(KEY);
      failover.bundle.runEnded(KEY);
      expect(failover.bundle.heldSessionKeys()).toEqual([]);
    }
  });

  it("SE-R3 실행기 둘은 세션 상태를 나누지 않는다", () => {
    const a = makeReapBundle();
    const b = makeReapBundle();
    a.attach();
    expect(a.bundle.getSessionTrust(KEY)).toBeDefined();
    expect(b.bundle.getSessionTrust(KEY)).toBeUndefined();
  });
});

// ── 워크스페이스 루트 배선 (2026-08-29) ──────────────────────────────────────
//
// 이 두 값은 typecheck를 통과하면서도 조용히 연결이 끊길 수 있는 자리다(값을 넘기는
// 위치가 콜백 안이라 미도달이 타입으로 드러나지 않는다). 실제로 게이트·셸에 도달하는지
// 여기서 고정한다.

type CapturedShellCall = { sessionKey: string; workingDir: string | undefined };

function makeBundleWithFakeShell(opts: {
  workspaceRootFor?: (sessionKey: string) => string | undefined;
  defaultWorkspaceRoot?: string;
  skeletonGuardFor?: (sessionKey: string) => SkeletonGuard | undefined;
}) {
  const logger = new InMemoryStructuredLogger();
  const received: AttemptInput[] = [];
  const shellCalls: CapturedShellCall[] = [];
  const contexts: ChannelContext[] = [];

  const fakeShell = {
    execute: async () => ({ stdout: "ok", stderr: "", exitCode: 0, cwd: "/x" }),
  };
  const fakeManager = {
    getOrCreate: (sessionKey: string, o?: { workingDir?: string }) => {
      shellCalls.push({ sessionKey, workingDir: o?.workingDir });
      return fakeShell;
    },
    consumeBoundaryRestart: () => false,
    consumeWithdrawnRestart: () => false,
    consumeEndedRestart: () => false,
    consumeClosedRestart: () => false,
  } as unknown as PersistentShellManager;

  // 게이트가 실제로 받은 컨텍스트를 관찰한다 — workspaceRoot가 이탈 판정의 입력이다.
  const gate = new BashPermissionGate({ logger });
  const originalCheckTool = gate.checkTool.bind(gate);
  gate.checkTool = ((...args: Parameters<typeof originalCheckTool>) => {
    const context = args.find(
      (a): a is ChannelContext => typeof a === "object" && a !== null && "sessionKey" in a,
    );
    if (context) contexts.push(context);
    return originalCheckTool(...args);
  }) as typeof gate.checkTool;

  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    claimedByChannel,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    defaultWorkspaceRoot: opts.defaultWorkspaceRoot ?? tmpdir(),
    router: {
      execute: (i: AttemptInput): AttemptOutput => {
        received.push(i);
        return { assistantText: "ok" };
      },
    },
    config: {},
    logger,
    shellManager: fakeManager,
    permissionGate: gate,
    sandbox: BOUNDARY_OPTS,
    ...(opts.workspaceRootFor ? { workspaceRootFor: opts.workspaceRootFor } : {}),
    ...(opts.skeletonGuardFor ? { skeletonGuardFor: opts.skeletonGuardFor } : {}),
  });
  return { bundle, received, shellCalls, contexts };
}

// 예전에는 소유자 세션의 variable에 "## 작업 폴더와 접근 규칙" 블록을 붙였다. 같은 규칙이 기본 지시문(stable)으로
// 옮겨가 그 블록은 어느 세션에도 없다 — 작업 폴더 경로는 세션 실행기가 얹는 것 어디에도 실리지 않는다.
describe("createSessionAwareExecutor — 경계 안내 블록은 붙지 않는다 (기본 지시문이 대신한다)", () => {
  const ROOT = "/home/u/proj";
  const mk = () => makeBundle(undefined, { workspaceRootFor: () => ROOT });

  it("owner-only 세션의 stable·variable 어디에도 작업 폴더 안내 블록이 없다", async () => {
    const { bundle, received } = mk();
    await bundle.execute(input({ isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    const ctx = received[0]!.systemContext;
    expect(JSON.stringify(ctx ?? {})).not.toContain("작업 폴더와 접근 규칙");
    expect(ctx?.stable ?? "").not.toContain(ROOT);
  });

  it("제3자 세션에는 붙지 않는다 (경로가 제3자가 볼 출력에 실리지 않게)", async () => {
    const { bundle, received } = mk();
    await bundle.execute(input({ sessionTrust: { reach: "third-party", trust: "third-party" } }));
    const text = JSON.stringify(received[0]!.systemContext ?? {});
    expect(text).not.toContain("작업 폴더와 접근 규칙");
    expect(text).not.toContain(ROOT);
  });
});

describe("createSessionAwareExecutor — 기본 지시문의 `대화:` 줄", () => {
  const OWNER = { reach: "owner-only", trust: "live-owner" } as const;
  const SCHEDULED = { reach: "owner-only", trust: "deferred-owner" } as const;
  const THIRD = { reach: "third-party", trust: "third-party" } as const;
  const LINES = {
    cli: "대화: CLI — 소유자 본인과의 1:1 대화",
    telegram: "대화: Telegram — 소유자 본인과의 1:1 대화",
    scheduled: "대화: 예약 실행 — 소유자가 미리 등록해 둔 지시다. 결과는 소유자에게만 간다",
    third: "대화: Telegram — 소유자가 아닌 사람이 함께 있는 대화",
  };

  /** 실제 조립기(임시 프로젝트 하나)와 고정 지시문을 붙인 실행기 — stable은 서비스가, `대화:` 줄은 실행기가 만든다. */
  function mk(options: { withBasePrompt?: boolean; drawsTables?: boolean } = {}) {
    const dataDir = mkdtempSync(path.join(tmpdir(), "sponge-conv-line-"));
    const store = new ProjectStore({ dataDir });
    store.createProject({ name: "stocks", tone: "concise and natural." });
    const basePrompt = basePromptFixture();
    const projectContext = new ProjectContextService({
      blockPrompts: realBlockPrompts(),
      store,
      skillsPrompt: async () => undefined,
      basePrompt,
      logger: new InMemoryStructuredLogger(),
    });
    const { bundle, received } = makeBundle(undefined, {
      projectContext,
      ...(options.withBasePrompt === false ? {} : { basePrompt: { template: basePrompt, locale: "ko" as const } }),
      channelDrawsTables: () => options.drawsTables ?? true,
    });
    const run = async (overrides: Partial<AttemptInput>) => {
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:stocks:cli:main"), isOwner: true, ...overrides }));
      return received[received.length - 1]!.systemContext!;
    };
    return { bundle, run, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) };
  }
  const telegramKey = normalizeStoreSessionKey(chatIdToSessionKey(999, "stocks"));
  /** 실행기가 조립 결과 뒤에 얹은 세션 블록 — `대화:` 줄부터 끝까지. */
  const sessionBlock = (variable: string | undefined): string => {
    const text = variable ?? "";
    const at = text.split("\n").findIndex((line) => line.startsWith("대화: "));
    return at < 0 ? "" : text.split("\n").slice(at).join("\n");
  };

  it.each([
    ["F1 CLI 소유자", { sessionTrust: OWNER }, LINES.cli],
    ["F1 채널 값 cli", { sessionTrust: OWNER, channelType: "cli" as const }, LINES.cli],
    ["F2 Telegram 소유자", { sessionKey: telegramKey, channelType: "telegram" as const, sessionTrust: OWNER }, LINES.telegram],
    ["F3 예약 실행", { sessionKey: normalizeStoreSessionKey("project:stocks:cron:abc"), sessionTrust: SCHEDULED }, LINES.scheduled],
    ["F4 제3자에게 닿는 세션", { sessionKey: telegramKey, channelType: "telegram" as const, isOwner: false, sessionTrust: THIRD }, LINES.third],
  ])("%s — variable에 얹은 세션 블록의 첫 줄이다", async (_label, overrides, expected) => {
    const { run, cleanup } = mk();
    try {
      const ctx = await run(overrides);
      expect(sessionBlock(ctx.variable).split("\n")[0]).toBe(expected);
      expect((ctx.variable ?? "").split("\n").filter((line) => line.startsWith("대화: "))).toHaveLength(1);
      // F7 — stable에는 `대화:` 줄이 없다.
      expect(ctx.stable.split("\n").some((line) => line.startsWith("대화:"))).toBe(false);
      // F6 — 옛 경계 안내 블록은 어느 경우에도 없다.
      expect(JSON.stringify(ctx)).not.toContain("작업 폴더와 접근 규칙");
    } finally {
      cleanup();
    }
  });

  it("세션 컨텍스트가 있으면 `대화:` 줄이 그 앞이다", async () => {
    const { bundle, run, cleanup } = mk();
    try {
      await run({ sessionTrust: OWNER });
      bundle.setSessionContext(normalizeStoreSessionKey("project:stocks:cli:main"), "ticket", "PROJ-123");
      const block = sessionBlock((await run({ sessionTrust: OWNER, runId: "run-2" })).variable);
      expect(block.split("\n")[0]).toBe(LINES.cli);
      expect(block).toContain("PROJ-123");
    } finally {
      cleanup();
    }
  });

  it("F5 같은 프로젝트를 CLI와 Telegram에서 쓰면 stable은 글자까지 같고 variable만 다르다 (캐시)", async () => {
    const { run, cleanup } = mk();
    try {
      const cli = await run({ sessionTrust: OWNER });
      const telegram = await run({ sessionKey: telegramKey, channelType: "telegram", sessionTrust: OWNER });
      expect(cli.stable).toContain("FIXTURE_IDENTITY");
      expect(telegram.stable).toBe(cli.stable);
      expect(telegram.variable).not.toBe(cli.variable);
    } finally {
      cleanup();
    }
  });

  it("T-2011 S10 표 문장은 표를 못 그리는 채널의 variable 에만 있고, stable 은 채널끼리 글자까지 같다", async () => {
    const MARK = "FIXTURE_NO_TABLES Telegram";
    const count = (text: string | undefined): number => (text ?? "").split("FIXTURE_NO_TABLES").length - 1;
    for (const drawsTables of [false, true]) {
      const { run, cleanup } = mk({ drawsTables });
      try {
        const cli = await run({ sessionTrust: OWNER });
        const owner = await run({ sessionKey: telegramKey, channelType: "telegram", sessionTrust: OWNER });
        const third = await run({ sessionKey: telegramKey, channelType: "telegram", isOwner: false, sessionTrust: THIRD });
        expect(count(cli.variable)).toBe(0);
        for (const remote of [owner, third]) {
          expect(count(remote.variable)).toBe(drawsTables ? 0 : 1);
          if (!drawsTables) expect(remote.variable).toContain(MARK);
          expect(count(remote.stable)).toBe(0);
        }
        expect(owner.stable).toBe(cli.stable);
      } finally {
        cleanup();
      }
    }
  });

  it("F8 지시문을 주입하지 않은 실행기에는 `대화:` 줄이 없고 세션 컨텍스트는 그대로 붙는다", async () => {
    const { bundle, run, cleanup } = mk({ withBasePrompt: false });
    try {
      await run({ sessionTrust: OWNER });
      bundle.setSessionContext(normalizeStoreSessionKey("project:stocks:cli:main"), "ticket", "PROJ-123");
      const ctx = await run({ sessionTrust: OWNER, runId: "run-2" });
      expect(ctx.variable ?? "").not.toContain("대화: ");
      expect(ctx.variable).toContain('<context name="ticket">');
    } finally {
      cleanup();
    }
  });
});

describe("createSessionAwareExecutor — 제3자 세션 도구 노출", () => {
  const MUTATING = ["bash", "write_file", "edit_file", "delete_file"];
  const READERS = ["read_file", "glob", "grep"];

  async function listNames(trust: { reach: "owner-only" | "third-party"; trust: "live-owner" | "third-party" }, isOwner: boolean) {
    const { bundle, received } = makeBundle();
    await bundle.execute(input({ isOwner, sessionTrust: trust }));
    const tools = await received[0]!.toolRegistry!.listTools();
    return tools.map((t) => t.name);
  }

  it("제3자 입력 세션은 쓰기·실행 4종을 노출하지 않는다 — 읽기 도구는 그대로", async () => {
    const names = await listNames({ reach: "third-party", trust: "third-party" }, false);
    for (const n of MUTATING) expect(names).not.toContain(n);
    for (const n of READERS) expect(names).toContain(n);
  });

  it("live-owner 세션은 4종을 노출한다 (정책이 1선 — 노출 제거는 제3자 한정)", async () => {
    const names = await listNames({ reach: "owner-only", trust: "live-owner" }, true);
    for (const n of [...MUTATING, ...READERS]) expect(names).toContain(n);
  });

  it("같은 세션의 신뢰가 owner로 바뀌면 레지스트리를 다시 조립해 도구가 붙는다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(input({ isOwner: false, sessionTrust: { reach: "third-party", trust: "third-party" } }));
    await bundle.execute(input({ runId: "run-2", isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    const names = (await received[1]!.toolRegistry!.listTools()).map((t) => t.name);
    expect(names).toContain("write_file");
    expect(names).toContain("bash");
  });
});

describe("createSessionAwareExecutor — 워크스페이스 루트", () => {
  const ROOT = "/Users/me/work/sponge";

  async function runBash(h: ReturnType<typeof makeBundleWithFakeShell>) {
    // bash는 제3자 입력 세션에 노출되지 않는다 — 셸 동작을 보는 이 테스트들은 owner 세션으로 돈다.
    await h.bundle.execute(input({ isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    const registry = h.received[0]!.toolRegistry!;
    await registry.executeTool("bash", { command: "echo hi" }, new AbortController().signal);
  }

  /**
   * 사용자가 겪은 증상의 회귀 고정: 프로젝트 밖에서 `sponge chat`을 켜면 셸이 거기서
   * 시작하고 경계도 거기가 돼, 정작 프로젝트를 건드리는 명령이 전부 이탈로 잡혔다.
   */
  it("켠 위치가 경계 밖이면 셸과 경계 모두 프로젝트 루트가 된다", async () => {
    const h = makeBundleWithFakeShell({ workspaceRootFor: () => ROOT });
    h.bundle.attachSession(normalizeStoreSessionKey("project:main:cli"), { ownerVerified: true, cwd: "/Users/me/Downloads" });

    await runBash(h);

    expect(h.shellCalls[0]?.workingDir).toBe(ROOT);
    expect(h.contexts[0]?.workspaceRoot).toBe(ROOT);
  });

  it("T-1741 E1 세션 도구 조립마다 skeletonGuardFor 를 한 번 부르고, 그 guard 가 bash 명령 앞뒤로 불린다", async () => {
    const calls = { factory: [] as string[], before: 0, after: 0 };
    const h = makeBundleWithFakeShell({
      workspaceRootFor: () => ROOT,
      skeletonGuardFor: (key) => {
        calls.factory.push(key);
        return {
          beforeCommand: () => {
            calls.before += 1;
            return { afterCommand: () => ((calls.after += 1), "") };
          },
        };
      },
    });
    await runBash(h);
    await h.received[0]!.toolRegistry!.executeTool("bash", { command: "echo again" }, new AbortController().signal);
    expect(calls.factory).toEqual([normalizeStoreSessionKey("project:main:cli")]);
    expect(calls.before).toBe(2);
    expect(calls.after).toBe(2);
  });

  it("SKP-27 guard 를 만들 때·명령 직전·run 뒤 모두, guard 가 받은 키가 그대로 heldSessionKeys 에 있다", async () => {
    const guardKeys: string[] = [];
    const heldAt: Record<string, readonly string[]> = {};
    const h: ReturnType<typeof makeBundleWithFakeShell> = makeBundleWithFakeShell({
      workspaceRootFor: () => ROOT,
      skeletonGuardFor: (key) => {
        guardKeys.push(key);
        heldAt["assembly"] = h.bundle.heldSessionKeys();
        return {
          beforeCommand: () => {
            heldAt["command"] = h.bundle.heldSessionKeys();
            return { afterCommand: () => "" };
          },
        };
      },
    });
    await runBash(h);
    heldAt["after"] = h.bundle.heldSessionKeys();
    expect(guardKeys).toHaveLength(1);
    expect(heldAt).toEqual({ assembly: guardKeys, command: guardKeys, after: guardKeys });
  });

  it("T-A32 켠 위치가 경계 안이어도 셸은 프로젝트 루트에서 시작한다", async () => {
    const h = makeBundleWithFakeShell({ workspaceRootFor: () => ROOT });
    h.bundle.attachSession(normalizeStoreSessionKey("project:main:cli"), { ownerVerified: true, cwd: `${ROOT}/src/app` });

    await runBash(h);

    // 하위 폴더 예외는 코드 프로젝트 모드와 함께 폐지됐다(project-fs-boundary D-A1).
    expect(h.shellCalls[0]?.workingDir).toBe(ROOT);
    expect(h.contexts[0]?.workspaceRoot).toBe(ROOT);
  });

  it("cwd를 보고하지 않는 세션(Telegram)도 프로젝트 루트를 쓴다", async () => {
    const h = makeBundleWithFakeShell({ workspaceRootFor: () => ROOT });

    await runBash(h);

    expect(h.shellCalls[0]?.workingDir).toBe(ROOT);
    expect(h.contexts[0]?.workspaceRoot).toBe(ROOT);
  });

  /** 해석기 미주입 조립(테스트·CLI 단독)은 예전 폴백 그대로여야 한다. */
  it("workspaceRootFor 미주입이면 세션 cwd 폴백을 유지한다", async () => {
    const h = makeBundleWithFakeShell({ defaultWorkspaceRoot: "/fallback" });
    h.bundle.attachSession(normalizeStoreSessionKey("project:main:cli"), { ownerVerified: true, cwd: "/Users/me/Downloads" });

    await runBash(h);

    expect(h.shellCalls[0]?.workingDir).toBe("/Users/me/Downloads");
    expect(h.contexts[0]?.workspaceRoot).toBe("/Users/me/Downloads");
  });
});

describe("createSessionAwareExecutor — 개인층 읽기 축 판정 (cron 격리 세션)", () => {
  function makeProbe(extra?: Partial<Parameters<typeof createSessionAwareExecutor>[0]>) {
    const calls: Array<{ sessionKey: string; reach?: string }> = [];
    const projectContext = {
      assembleWithParts: async (params: { sessionKey: string; reach?: string }) => {
        calls.push(params);
        return { context: { stable: "S" } };
      },
      guideOffered: () => false,
    };
    const { bundle } = makeBundle(undefined, {
      projectContext,
      ...extra,
    } as Partial<Parameters<typeof createSessionAwareExecutor>[0]>);
    return { bundle, calls };
  }

  it("T5.5: 등록된 크론 잡의 세션이면 개인층 읽기가 열린다", async () => {
    const { bundle, calls } = makeProbe({
      isRegisteredCronSession: (key: string) => key === "project:main:cron:abc",
    });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cron:abc") }));
    expect(calls[0]).toMatchObject({ reach: "owner-only" });
  });

  it("T5.6: 잡이 없는 cron 모양 키는 열리지 않는다 (위조 방지·fail-closed)", async () => {
    const { bundle, calls } = makeProbe({
      isRegisteredCronSession: (key: string) => key === "project:main:cron:real",
    });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cron:fake") }));
    expect(calls[0]?.reach).toBe("third-party");
  });

  it("T5.7: 그룹챗 세션은 열리지 않는다", async () => {
    const { bundle, calls } = makeProbe({
      isRegisteredCronSession: () => true,
    });
    await bundle.execute(
      input({ sessionKey: normalizeStoreSessionKey("project:main:tg:5"), sessionTrust: { reach: "third-party", trust: "third-party" } }),
    );
    expect(calls[0]?.reach).toBe("third-party");
  });

  it("판정자 미주입 조립은 언제나 닫힌다", async () => {
    const { bundle, calls } = makeProbe();
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cron:abc") }));
    expect(calls[0]?.reach).toBe("third-party");
  });
});

/**
 * 감사 후속 — 레지스트리 조립과 run 판정이 **같은 답**을 본다 (#5).
 *
 * 예전에는 조립 경로만 `sessionTrusts`(attach 기록)를 한 번 더 봤다. 두 경로가 다른
 * 입력을 보면 도구는 붙었는데 정책이 거부하는 상태가 된다 — 모델이 쓸 수 없는 도구를
 * 보고 부르는 왕복이 생긴다.
 */
describe("createSessionAwareExecutor — 세션 채널 종류 기록 (PM-14)", () => {
  it("PM-14 채널 종류 없이 들어온 run(CLI 경로)은 cli로 기록된다 — CLI /bypass on의 전제", async () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli:main");
    await bundle.execute(input({ sessionKey: key }));
    expect(bundle.getSessionChannelType(normalizeStoreSessionKey(key))).toBe("cli");
  });

  it("PM-14 명시된 채널 종류는 그대로 기록된다 — Telegram 세션이 cli로 바뀌지 않는다", async () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:telegram:dm:1");
    await bundle.execute(input({ sessionKey: key, channelType: "telegram" }));
    expect(bundle.getSessionChannelType(normalizeStoreSessionKey(key))).toBe("telegram");
  });

  it("run이 없던 세션은 여전히 모른다(undefined) — 추측으로 채우지 않는다", () => {
    const { bundle } = makeBundle();
    expect(bundle.getSessionChannelType(normalizeStoreSessionKey("project:main:cli:never"))).toBeUndefined();
  });

  it("PM-14 Gateway 에 붙기만 하고 run이 없던 세션은 cli로 기록된다 — 첫 메시지 전 /bypass on의 전제", () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli:main");
    expect(bundle.attachSession(normalizeStoreSessionKey(key), { ownerVerified: true, cwd: "/Users/me/work" }).ok).toBe(true);
    expect(bundle.getSessionChannelType(normalizeStoreSessionKey(key))).toBe("cli");
  });

  it("PM-14 이미 기록된 채널 종류는 붙을 때 덮이지 않는다", async () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli:main");
    await bundle.execute(input({ sessionKey: key, channelType: "telegram" }));
    expect(bundle.attachSession(normalizeStoreSessionKey(key), { ownerVerified: true, cwd: "/Users/me/work" }).ok).toBe(true);
    expect(bundle.getSessionChannelType(normalizeStoreSessionKey(key))).toBe("telegram");
  });

  it("PM-14 다른 채널이 소유한 키는 붙지 못하고 채널 종류도 기록되지 않는다", () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:tg:-1001234567890");
    expect(bundle.attachSession(normalizeStoreSessionKey(key), { ownerVerified: true, cwd: "/Users/me/work" })).toEqual({
      ok: false,
      reason: "channel_owned_key",
    });
    expect(bundle.getSessionChannelType(normalizeStoreSessionKey(key))).toBeUndefined();
  });

  it("PM-14 붙은 뒤 채널 종류를 명시한 run이 오면 그 값이 기록된다", async () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli:main");
    bundle.attachSession(normalizeStoreSessionKey(key), { ownerVerified: true, cwd: "/Users/me/work" });
    await bundle.execute(input({ sessionKey: key, channelType: "cli" }));
    expect(bundle.getSessionChannelType(normalizeStoreSessionKey(key))).toBe("cli");
  });
});

describe("createSessionAwareExecutor — 신뢰 판정 단일 출처 (감사 #5)", () => {
  it("attach가 넓게 기록해도 run이 명시적으로 좁으면 좁은 쪽을 따른다", async () => {
    const { bundle } = makeBundle();
    const key = normalizeStoreSessionKey("project:main:cli");

    // attach가 live-owner를 선기록했지만, 이후 run은 owner가 아니라고 명시한다.
    bundle.attachSession(normalizeStoreSessionKey(key), { ownerVerified: true, cwd: tmpdir() });
    await bundle.execute(input({ sessionKey: key, isOwner: false }));

    // 캐시를 신뢰 근거로 쓰면 여기서 live-owner가 남는다 — 좁은 쪽으로 떨어져야 한다.
    expect(bundle.getSessionTrust(normalizeStoreSessionKey(key))).toEqual({
      reach: "third-party",
      trust: "third-party",
    });
  });

  it("cron 도구 부착도 같은 판정을 따른다 — 도구와 정책이 갈리지 않는다", async () => {
    const cronRegistrar = { addJob: () => ({ ok: true }) as const, listJobs: () => [], updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const };
    const { bundle, received } = makeBundle(undefined, { cron: { registrar: cronRegistrar, dryRun: passingDryRun() } });
    const key = normalizeStoreSessionKey("project:main:cli");

    bundle.attachSession(normalizeStoreSessionKey(key), { ownerVerified: true, cwd: tmpdir() });
    await bundle.execute(input({ sessionKey: key, isOwner: false }));

    // 정책이 거부할 세션에 cron 도구가 붙어 있으면 안 된다.
    const names = (await received[0]!.toolRegistry!.listTools()).map((t) => t.name);
    expect(names).not.toContain("cron_create");
  });

  it("SC-60 skill_run 은 어느 세션에도 등록되지 않는다 — 소유자·제3자·예약 (T-1179 D8; 감사 #6 의 제3자 케이스를 대체)", async () => {
    const sessions = [
      { key: "project:main:cli", trust: { reach: "owner-only", trust: "live-owner" } },
      { key: "project:main:group", trust: { reach: "third-party", trust: "third-party" } },
      { key: "project:main:cron:job-1", trust: { reach: "owner-only", trust: "deferred-owner" } },
    ] as const;
    for (const session of sessions) {
      const { bundle, received } = makeBundle(undefined, {
        skillLoader: { findEligibleSkill: async () => undefined } as never,
        draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
        projectSkillsDirFor: () => "/tmp/sponge-audit/skills",
      });
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey(session.key), sessionTrust: session.trust }));
      const names = (await received[0]!.toolRegistry!.listTools()).map((t) => t.name);
      expect(names, session.key).not.toContain("skill_run");
      expect(names, session.key).toContain("skill_view");
    }
  });
});

/**
 * 경로 판정 경계와 커널 경계의 분리 (2026-09-18).
 *
 * 그전에는 하나였고, 커널 가용성이 **둘 다** 껐다. 그래서 비-macOS에서는 in-process 파일
 * 도구의 경로 경계가 통째로 사라졌는데(`PathBoundaryPolicy`가 `sandbox === undefined`에서
 * allow) 저장소 문서 두 곳은 그 판정이 "1선이며 크로스플랫폼"이라고 적고 있었다.
 *
 * 분리의 위험한 쪽은 반대 방향이다: 경계 객체가 비-macOS에도 생기는 순간, "객체가 있다 =
 * 커널이 있다"로 읽던 bash 쪽(`pathBoundaryOwner`)이 도구 층 하드 차단까지 생략하게 된다.
 * 아래 두 케이스가 양쪽을 함께 고정한다.
 */
describe("createSessionAwareExecutor — 경계/커널 분리", () => {
  const UNAVAILABLE = {
    kind: "unavailable" as const,
    reason: 'no sandbox backend for platform "linux"',
  };
  const AVAILABLE = { kind: "available" as const, backend: "macos-seatbelt" as const };

  function makeWithSandbox(
    availability: typeof UNAVAILABLE | typeof AVAILABLE,
    logger?: InMemoryStructuredLogger,
  ) {
    return makeBundle(undefined, {
      ...(logger ? { logger } : {}),
      sandbox: {
        availability,
        config: { denyRead: [] },
        projects: {
          projectDir: (name: string) => `/data/projects/${name}`,
          loadManifest: () => readableManifest(),
        },
        homeDir: HOME,
        spongeDataDir: `${HOME}/.sponge`,
        gatewayPort: 39217,
        mcpPort: 39218,
        guideDir: null,
        bundledSkillsDir: null,
        developerCacheFile: null,
        tempCodeCacheNames: [],
      },
    });
  }

  it("PM-22 A1 옵션의 bundledSkillsDir가 세션의 경계에 실린다 — 스펙(셸·커널이 받는 것)과 등급 판정(파일 도구가 받는 것) 양쪽에서, 세 세션 모두 읽기 허용·쓰기 거부", async () => {
    const B = mkdtempSync(path.join(realpathSync(tmpdir()), "sponge-bundled-exec-"));
    try {
      const { bundle, received } = makeBundle(undefined, {
        sandbox: {
          availability: UNAVAILABLE,
          config: { denyRead: [] },
          projects: {
            projectDir: (name: string) => `/data/projects/${name}`,
            loadManifest: () => readableManifest(),
          },
          homeDir: HOME,
          spongeDataDir: `${HOME}/.sponge`,
          gatewayPort: 39217,
          mcpPort: 39218,
          guideDir: null,
          bundledSkillsDir: B,
          developerCacheFile: null,
          tempCodeCacheNames: [],
        },
      });
      const sessions = [
        { sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } },
        { sessionKey: normalizeStoreSessionKey("project:main:cron:job"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "deferred-owner" } },
        { sessionKey: normalizeStoreSessionKey("project:main:group"), isOwner: false, sessionTrust: { reach: "third-party", trust: "third-party" } },
      ] as const;
      const target = path.join(B, "web-access", "SKILL.md");
      for (const [index, session] of sessions.entries()) {
        await bundle.execute(input(session));
        const got = received[index]!;
        const label = session.sessionTrust.trust;
        // 셸·커널·claudecode 설정이 받는 스펙.
        expect(got.sandbox!.allowReadPaths, label).toContain(B);
        expect(got.sandbox!.denyWritePaths, label).toContain(B);
        // 파일 도구 정책이 같은 입력으로 내는 판정.
        expect(decidePathTier({ path: target, mode: "read" }, got.sandbox!, got.pathGrants!), label).toEqual({
          tier: "free",
          rule: "shared-read",
        });
        expect(decidePathTier({ path: target, mode: "write" }, got.sandbox!, got.pathGrants!), label).toEqual({
          tier: "hard",
          rule: "write-carved-out",
        });
      }
    } finally {
      rmSync(B, { recursive: true, force: true });
    }
  });

  it("PM-23 E-1 운영 조립이 임시 구역을 켠다 — 소유자·예약 실행은 쓰기 목록에 /tmp 실경로가 있고 제3자는 없다 (데이터 폴더가 /tmp 아래면 구역이 꺼진다)", async () => {
    const { bundle, received } = makeBundle(undefined, {
      sandbox: {
        availability: UNAVAILABLE,
        config: { denyRead: [] },
        projects: {
          projectDir: (name: string) => `${HOME}/.sponge/projects/${name}`,
          loadManifest: () => readableManifest(),
        },
        homeDir: HOME,
        spongeDataDir: `${HOME}/.sponge`,
        gatewayPort: 39217,
        mcpPort: 39218,
        guideDir: null,
        bundledSkillsDir: null,
        developerCacheFile: null,
        tempCodeCacheNames: [],
      },
    });
    const sessions = [
      { sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } },
      { sessionKey: normalizeStoreSessionKey("project:main:cron:job"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "deferred-owner" } },
      { sessionKey: normalizeStoreSessionKey("project:main:group"), isOwner: false, sessionTrust: { reach: "third-party", trust: "third-party" } },
    ] as const;
    const zone = realpathSync("/tmp");
    // The fixture's data folder lies under the OS temp folder: on Linux that is `/tmp` itself, which
    // contains the seal, so the zone is correctly switched off there (design D4).
    const zoneContainsSeal = `${HOME}/.sponge`.startsWith(zone + path.sep);
    for (const [index, session] of sessions.entries()) {
      await bundle.execute(input(session));
      const label = session.sessionTrust.trust;
      const open = label !== "third-party" && !zoneContainsSeal;
      expect(received[index]!.sandbox!.writePaths.includes(zone), label).toBe(open);
    }
  });

  describe("임시 구역 목록 옵션 (PM-23 D4)", () => {
    const sessions = [
      { sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } },
      { sessionKey: normalizeStoreSessionKey("project:main:cron:job"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "deferred-owner" } },
      { sessionKey: normalizeStoreSessionKey("project:main:group"), isOwner: false, sessionTrust: { reach: "third-party", trust: "third-party" } },
    ] as const;

    const writePathsBySession = async (tempZoneRoots?: readonly string[]) => {
      const { bundle, received } = makeBundle(undefined, {
        sandbox: {
          availability: UNAVAILABLE,
          config: { denyRead: [] },
          projects: {
            projectDir: (name: string) => `${HOME}/.sponge/projects/${name}`,
            loadManifest: () => readableManifest(),
          },
          homeDir: HOME,
          spongeDataDir: `${HOME}/.sponge`,
          gatewayPort: 39217,
          mcpPort: 39218,
          guideDir: null,
          bundledSkillsDir: null,
          developerCacheFile: null,
          tempCodeCacheNames: [],
          ...(tempZoneRoots ? { tempZoneRoots } : {}),
        },
      });
      for (const session of sessions) await bundle.execute(input(session));
      return received.map((r) => r.sandbox!.writePaths);
    };

    it("PM-23 SZ-1 옵션을 생략하면 /tmp 구역이 그대로 켜진다 — 제3자는 없다", async () => {
      const zone = realpathSync("/tmp");
      if (`${HOME}/.sponge`.startsWith(zone + path.sep)) return; // data folder under /tmp: zone is off by design
      const [live, cron, third] = await writePathsBySession();
      expect(live).toContain(zone);
      expect(cron).toContain(zone);
      expect(third).not.toContain(zone);
    });

    it("PM-23 SZ-2 tempZoneRoots 에 둘을 주면 소유자 세션 스펙에 두 구역이 모두 실린다", async () => {
      const T2 = mkdtempSync(path.join(realpathSync(tmpdir()), "sponge-zone2-exec-"));
      try {
        const zone = realpathSync("/tmp");
        const [live, , third] = await writePathsBySession(["/tmp", T2]);
        expect(live).toContain(realpathSync(T2));
        if (!`${HOME}/.sponge`.startsWith(zone + path.sep)) expect(live).toContain(zone);
        expect(third).not.toContain(realpathSync(T2));
      } finally {
        rmSync(T2, { recursive: true, force: true });
      }
    });

    it("PM-23 SZ-3 빈 목록을 주면 어느 세션에도 구역이 없다 — 명시적으로 끈다", async () => {
      const zone = realpathSync("/tmp");
      for (const writePaths of await writePathsBySession([])) expect(writePaths).not.toContain(zone);
    });
  });

  it("PM-23 WR-1 WR-4 옵션의 developerCacheFile 이 세 세션의 쓰기 거부에 실리고, null 이면 아무것도 더해지지 않는다 (T-2331)", async () => {
    const zone = mkdtempSync(path.join(realpathSync(tmpdir()), "sponge-cache-exec-"));
    const marker = path.join(zone, "marker_db");
    try {
      const denied = async (developerCacheFile: string | null) => {
        const { bundle, received } = makeBundle(undefined, { sandbox: { ...makeSandboxOptions(HOME), tempZoneRoots: [zone], developerCacheFile } });
        for (const [rest, trust] of [["cli", "live-owner"], ["cron:job", "deferred-owner"], ["group", "third-party"]] as const) {
          const reach = trust === "third-party" ? "third-party" : "owner-only";
          await bundle.execute(
            input({ sessionKey: normalizeStoreSessionKey(`project:main:${rest}`), isOwner: trust !== "third-party", sessionTrust: { reach, trust } }),
          );
        }
        return received.map((r) => r.sandbox!.denyWritePaths);
      };
      const [closed, open] = [await denied(marker), await denied(null)];
      expect(closed).toHaveLength(3);
      for (const [at, paths] of closed.entries()) {
        expect(paths).toContain(marker);
        expect(paths.filter((p) => p !== marker)).toEqual(open[at]);
      }
    } finally {
      rmSync(zone, { recursive: true, force: true });
    }
  });

  it("PM-21 E1 옵션의 guideDir가 세션의 경계에 실린다 — 소유자는 읽기 허용·쓰기 거부, 제3자는 쓰기 거부만", async () => {
    const G = mkdtempSync(path.join(realpathSync(tmpdir()), "sponge-guide-exec-"));
    try {
      const { bundle, received } = makeBundle(undefined, {
        sandbox: {
          availability: UNAVAILABLE,
          config: { denyRead: [] },
          projects: {
            projectDir: (name: string) => `/data/projects/${name}`,
            loadManifest: () => readableManifest(),
          },
          homeDir: HOME,
          spongeDataDir: `${HOME}/.sponge`,
          gatewayPort: 39217,
          mcpPort: 39218,
          guideDir: G,
          bundledSkillsDir: null,
          developerCacheFile: null,
          tempCodeCacheNames: [],
        },
      });
      await bundle.execute(
        input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }),
      );
      expect(received[0]!.sandbox!.allowReadPaths).toContain(G);
      expect(received[0]!.sandbox!.denyWritePaths).toContain(G);

      await bundle.execute(
        input({ sessionKey: normalizeStoreSessionKey("project:main:group"), isOwner: false, sessionTrust: { reach: "third-party", trust: "third-party" } }),
      );
      expect(received[1]!.sandbox!.allowReadPaths).not.toContain(G);
      expect(received[1]!.sandbox!.denyWritePaths).toContain(G);
    } finally {
      rmSync(G, { recursive: true, force: true });
    }
  });

  it("커널을 쓸 수 없는 플랫폼에서도 경로 판정 경계는 만들어진다 (ISSUE-02)", async () => {
    const { bundle, received } = makeWithSandbox(UNAVAILABLE);
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true }));
    expect(received[0]!.sandbox).toBeDefined();
    expect(received[0]!.sandbox!.writePaths.length).toBeGreaterThan(0);
  });

  it("그 플랫폼에서 커널 경계는 만들어지지 않는다 (G4·WARN-01)", async () => {
    const { bundle, received } = makeWithSandbox(UNAVAILABLE);
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true }));
    expect(received[0]!.kernel).toBeUndefined();
  });

  it("커널을 쓸 수 있으면 두 값이 함께 실리고 같은 경계를 가리킨다", async () => {
    const { bundle, received } = makeWithSandbox(AVAILABLE);
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true }));
    expect(received[0]!.kernel?.backend).toBe("macos-seatbelt");
    expect(received[0]!.kernel?.spec).toEqual(received[0]!.sandbox);
  });

  // 경계는 설정과 무관하게 항상, bash는 커널이 있을 때만.
  it("PM-06 S1 경계는 설정과 무관하게 항상 계산된다", async () => {
    for (const availability of [AVAILABLE, UNAVAILABLE]) {
      const { bundle, received } = makeWithSandbox(availability);
      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true }));
      expect(received[0]!.sandbox).toBeDefined();
    }
  });

  it("PM-04 S2 커널 불가 시 bash를 등록하지 않고 사유를 경고로 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { bundle, received } = makeWithSandbox(UNAVAILABLE, logger);
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true }));
    const names = (await received[0]!.toolRegistry!.listTools()).map((t) => t.name);
    expect(names).not.toContain("bash");
    const warned = logger.snapshot().filter((e) => e.event === "sandbox.unavailable");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ reason: UNAVAILABLE.reason, bashRegistered: false });
    expect("onUnavailable" in warned[0]!).toBe(false);
  });

  it("PM-04 S3 커널 불가 시 claudecode MCP 경로에도 bash가 없다", async () => {
    const { bundle } = makeWithSandbox(UNAVAILABLE);
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, provider: "claudecode" }));
    const ctx = bundle.getSessionToolContext("project:main:cli", new AbortController().signal);
    const names = (await ctx.registry.listTools()).map((t) => t.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain("bash");
  });

  it("S4 커널이 있으면 bash를 등록하고 경고하지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { bundle, received } = makeWithSandbox(AVAILABLE, logger);
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true }));
    const names = (await received[0]!.toolRegistry!.listTools()).map((t) => t.name);
    expect(names).toContain("bash");
    expect(logger.snapshot().filter((e) => e.event === "sandbox.unavailable")).toHaveLength(0);
  });

  it("S5 샌드박스를 모르는 조립(테스트)은 bash를 등록한다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true }));
    const names = (await received[0]!.toolRegistry!.listTools()).map((t) => t.name);
    expect(names).toContain("bash");
  });

  /**
   * protected set — 신뢰축과 무관하게 항상 도려내지는 경로 (가드레일 자기 수정 방어 G1).
   * 설정 폴더(설정·도구 정책·훅)와 상태 폴더(프로젝트 설정·승인 기록·세션·예약)를 폴더째.
   */
  const PROTECTED_SET_PATHS = [
    `${HOME}/.sponge/config`,
    `${HOME}/.sponge/state`,
    // 사용자 프로필 — 전용 도구만 쓴다 (명세 PM-20, 2026-10-13).
    `${HOME}/.sponge/shared/USER.md`,
  ];

  /** 경계가 신뢰 좌표를 실제로 읽는가 (ISSUE-04). */
  it("owner 세션의 경계에는 개인층 carve-out이 없다 (protected set은 항상 있다)", async () => {
    const { bundle, received } = makeWithSandbox(AVAILABLE);
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true }));
    // T-1559: the approval record lives under `state/` (already in the protected set), so it has no entry of its own.
    expect(received[0]!.sandbox!.denyWritePaths).toEqual([...PROTECTED_SET_PATHS]);
  });

  it("PM-06/PM-14 gatewayPort·mcpPort 옵션이 SandboxSpec.denyOutboundPorts로 전달된다 (T-2361)", async () => {
    const { bundle, received } = makeWithSandbox(AVAILABLE);
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true }));
    expect(received[0]!.sandbox!.denyOutboundPorts).toEqual([39217, 39218]);
  });

  // 2026-10-18 T-084: PM-25 개정(#640)으로 STRUCTURE.md 가 지시 파일에 들어갔다 — 이전 기대값(지시 파일 2개·합 8)은 개정 전 명세.
  // T-1187 made the approval record one more protected path (9 → 10); T-1559 moved it under `state/` — back to 9.
  it("PM-25 RP-3 크론 세션의 경계에는 개인층 3개 + 지시 파일 3개 + protected set 3개가 있다", async () => {
    const { bundle, received } = makeBundle(undefined, {
      isRegisteredCronSession: () => true,
      sandbox: {
        availability: AVAILABLE,
        config: { denyRead: [] },
        projects: {
          projectDir: (name: string) => `/data/projects/${name}`,
          loadManifest: () => readableManifest(),
        },
        homeDir: HOME,
        spongeDataDir: `${HOME}/.sponge`,
        gatewayPort: 39217,
        mcpPort: 39218,
        guideDir: null,
        bundledSkillsDir: null,
        developerCacheFile: null,
        tempCodeCacheNames: [],
      },
    });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cron:job-1") }));
    const denyWritePaths = received[0]!.sandbox!.denyWritePaths;
    // T-1559: 9 — the skill approval record's own entry left with the record (now under `state/`, already listed).
    expect(denyWritePaths.length).toBe(9);
    expect(denyWritePaths).not.toContain("/data/projects/main/skills/.approved.json");
    expect(denyWritePaths).toContain("/data/projects/main/PROJECT.md");
    expect(denyWritePaths).toContain("/data/projects/main/STRUCTURE.md");
    expect(denyWritePaths).toContain("/data/projects/main/skills");
  });
});

/**
 * 프로브 run 끝의 "등록되지 않은 도구" 신호 (run 20261003_cron-skillrun-warning §5 CS-1~CS-8).
 *
 * 적격 스킬 카탈로그는 시스템 프롬프트에 주입되고 스킬은 명령을 bash 로 돌리는데, bash 는 커널 샌드박스가 있어야
 * 등록된다 — 없는 환경(샌드박스 없는 Linux)에서는 모델이 스킬을 쓸 수 있다고 믿고도 호출하지 못한다. 점검은 거부된 결과만 모으므로
 * 이 신호가 없으면 `blockedCount:0`으로 조용히 통과했다(2026-10-01 F-2). T-1179 전에는 신호가 `skill_run` 을 가리켰고,
 * 그 도구가 없어진 뒤로는 `bash` 를 가리킨다.
 */
describe("createSessionAwareExecutor — onProbeUnavailable (CS-1~CS-8)", () => {
  const CRON_TRUST = { reach: "owner-only", trust: "deferred-owner" } as const;
  const KEY = normalizeStoreSessionKey("project:main:cron:dry-run");
  const skill = { name: "briefing", description: "d", source: "project", location: "/x/SKILL.md" };

  /** `bashAvailable:false`는 샌드박스를 쓸 수 없는 플랫폼 — bash가 등록되지 않는다. */
  function makeProbeBundle(opts: {
    bashAvailable: boolean;
    skills: readonly unknown[] | "throw";
    routerThrows?: boolean;
    logger?: InMemoryStructuredLogger;
  }) {
    const loadEligibleSkills = vi.fn(async () => {
      if (opts.skills === "throw") throw new Error("skill scan failed");
      return opts.skills as never;
    });
    const { bundle, received } = makeBundle(undefined, {
      skillLoader: { loadEligibleSkills, findEligibleSkill: async () => undefined } as never,
      // 운영 조립은 초안 저장소·스킬 루트를 항상 주입하므로 여기서도 채워 케이스 사이에서 달라지는 것이
      // **bash 유무 하나**가 되게 한다.
      draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
      projectSkillsDirFor: () => path.join(HOME, "skills"),
      ...(opts.logger ? { logger: opts.logger } : {}),
      ...(opts.routerThrows
        ? {
            router: {
              execute: () => {
                throw new Error("run failed");
              },
            },
          }
        : {}),
      sandbox: {
        availability: opts.bashAvailable
          ? { kind: "available" as const, backend: "macos-seatbelt" as const }
          : { kind: "unavailable" as const, reason: 'no sandbox backend for platform "linux"' },
        config: { denyRead: [] },
        projects: {
          projectDir: (name: string) => `/data/projects/${name}`,
          loadManifest: () => readableManifest(),
        },
        homeDir: HOME,
        spongeDataDir: `${HOME}/.sponge`,
        gatewayPort: 39217,
        mcpPort: 39218,
        guideDir: null,
        bundledSkillsDir: null,
        developerCacheFile: null,
        tempCodeCacheNames: [],
      },
    });
    return { bundle, received, loadEligibleSkills };
  }
  const probeInput = (onProbeUnavailable: (names: readonly string[]) => void, overrides: Partial<AttemptInput> = {}) =>
    input({ sessionKey: KEY, probeTools: true, sessionTrust: CRON_TRUST, onProbeUnavailable, ...overrides });

  it("CS-1 프로브 run + 적격 스킬 있음 + bash 없음 → [\"bash\"]를 정확히 1회 보고한다 (T-1179: skill_run 대신 bash)", async () => {
    const { bundle } = makeProbeBundle({ bashAvailable: false, skills: [skill] });
    const report = vi.fn();
    await bundle.execute(probeInput(report));
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(["bash"]);
  });

  it("CS-2 bash가 등록돼 있으면 보고하지 않는다", async () => {
    const { bundle } = makeProbeBundle({ bashAvailable: true, skills: [skill] });
    const report = vi.fn();
    await bundle.execute(probeInput(report));
    expect(report).not.toHaveBeenCalled();
  });

  it("CS-3 적격 스킬이 없으면 bash가 없어도 보고하지 않는다 — 스킬 무관 잡에 오경고 없음", async () => {
    const { bundle } = makeProbeBundle({ bashAvailable: false, skills: [] });
    const report = vi.fn();
    await bundle.execute(probeInput(report));
    expect(report).not.toHaveBeenCalled();
  });

  it("CS-4 스킬 없음 + bash 등록됨 → 보고하지 않는다", async () => {
    const { bundle } = makeProbeBundle({ bashAvailable: true, skills: [] });
    const report = vi.fn();
    await bundle.execute(probeInput(report));
    expect(report).not.toHaveBeenCalled();
  });

  it("CS-5 프로브가 아닌 일반 run은 콜백을 넘겨도 호출하지 않는다 (신호 계산도 하지 않는다)", async () => {
    const { bundle, loadEligibleSkills } = makeProbeBundle({ bashAvailable: false, skills: [skill] });
    const report = vi.fn();
    await bundle.execute(probeInput(report, { probeTools: false }));
    expect(report).not.toHaveBeenCalled();
    expect(loadEligibleSkills).not.toHaveBeenCalled();
  });

  it("CS-6 신호 계산이 실패해도 run은 깨지지 않고 허위 경고 없이 구조화 로그를 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { bundle } = makeProbeBundle({ bashAvailable: false, skills: "throw", logger });
    const report = vi.fn();
    await expect(bundle.execute(probeInput(report))).resolves.toMatchObject({});
    expect(report).not.toHaveBeenCalled();
    expect(logger.snapshot().some((e) => e.event === "cron.probe.unavailable_check_failed")).toBe(true);
  });

  it("CS-7 프로브 run이 실패하면 보고하지 않는다 (성공 뒤에만 계산)", async () => {
    const { bundle } = makeProbeBundle({ bashAvailable: false, skills: [skill], routerThrows: true });
    const report = vi.fn();
    await expect(bundle.execute(probeInput(report))).rejects.toThrow("run failed");
    expect(report).not.toHaveBeenCalled();
  });

  it("CS-8 같은 sessionKey의 프로브 run을 연속 2회 돌리면 run마다 1회씩 보고한다", async () => {
    const { bundle } = makeProbeBundle({ bashAvailable: false, skills: [skill] });
    const first = vi.fn();
    const second = vi.fn();
    await bundle.execute(probeInput(first));
    await bundle.execute(probeInput(second, { runId: "run-2" }));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});

/**
 * 세션 키는 클라이언트가 고른다 — WS 경로의 "1:1 대화" 판정은 그 키를 다른 채널이 소유하지 않을 때만 성립한다.
 *
 * 2026-10-09 점검 F1: 인증된 WS 연결이 Telegram 그룹의 세션 키로 `session.init` → `chat.send` → `bypass.set`을
 * 차례로 부르면 그룹 세션이 소유자 1:1로 승격되고 bypass 켜기가 수락됐다.
 */
describe("createSessionAwareExecutor — 다른 채널이 소유한 세션 키 (PM-14·PM-16·PM-17)", () => {
  const GROUP_KEY = normalizeStoreSessionKey("project:main:tg:-1001234567890");
  const LIVE_OWNER = { reach: "owner-only", trust: "live-owner" } as const;
  const THIRD_PARTY = { reach: "third-party", trust: "third-party" } as const;

  /** 개인층 조립이 어떤 도달 범위로 불렸는지 관측한다. */
  function makeObserved() {
    const reaches: Array<string | undefined> = [];
    const { bundle } = makeBundle(undefined, {
      projectContext: {
        assembleWithParts: async (params: { sessionKey: string; reach?: string }) => {
          reaches.push(params.reach);
          return { context: { stable: "S" } };
        },
        guideOffered: () => false,
      },
    } as Partial<ExecutorOpts>);
    return { bundle, reaches };
  }

  function bypassOf(bundle: ReturnType<typeof makeBundle>["bundle"]) {
    const on = new Set<string>();
    const handlers = buildBypassHandlers({
      ownerCommands: new OwnerCommandService({
        locale: "ko",
        removeProject: noopRemoval,
        bypass: {
          isOn: (key) => on.has(key),
          set: (key, value) => void (value ? on.add(key) : on.delete(key)),
          clearSession: () => undefined,
        },
        getSessionTrust: bundle.getSessionTrust,
        getSessionChannelType: bundle.getSessionChannelType,
      }),
    });
    return { on, set: (sessionKey: string) => handlers["bypass.set"]!({ sessionKey, on: true }, {} as never) };
  }

  it.each([
    ["Telegram run 이력이 있는 대화방", true],
    ["Telegram 메시지가 한 번도 오지 않은 대화방", false],
  ])("PM-14 PM-16 F1 재현 — %s: attach는 거부되고 아무것도 쓰이지 않으며, chat.send·bypass.set으로도 소유자 권한이 생기지 않는다", async (_label, hasTelegramHistory) => {
    const { bundle } = makeObserved();
    if (hasTelegramHistory) {
      await bundle.execute(input({ sessionKey: GROUP_KEY, channelType: "telegram", isOwner: false, sessionTrust: THIRD_PARTY }));
    }
    const trustBefore = bundle.getSessionTrust(normalizeStoreSessionKey(GROUP_KEY));

    // session.init
    expect(bundle.attachSession(normalizeStoreSessionKey(GROUP_KEY), { ownerVerified: true, cwd: "/Users/me/elsewhere" })).toEqual({
      ok: false,
      reason: "channel_owned_key",
    });
    expect(bundle.getSessionTrust(normalizeStoreSessionKey(GROUP_KEY))).toEqual(trustBefore);

    // chat.send — 채널·소유자·신뢰를 넘기지 않는 run
    await bundle.execute(input({ sessionKey: GROUP_KEY }));
    expect(bundle.getSessionTrust(normalizeStoreSessionKey(GROUP_KEY))).toEqual(THIRD_PARTY);

    // bypass.set
    const bypass = bypassOf(bundle);
    await expect(bypass.set(GROUP_KEY)).rejects.toMatchObject({ gatewayError: { code: "FORBIDDEN" } });
    expect(bypass.on.has(GROUP_KEY)).toBe(false);
  });

  it.each(["project:p:cli:main", "room-1"])(
    "회귀 — 정상 키(%s)의 attach는 cwd·소유자·신뢰를 기록하고, 이어진 run과 bypass 켜기가 그 신뢰로 동작한다",
    async (key) => {
      const { bundle, reaches } = makeObserved();
      expect(bundle.attachSession(normalizeStoreSessionKey(key), { ownerVerified: true, cwd: "/Users/me/work" })).toEqual({ ok: true, trust: LIVE_OWNER });
      // 첫 run 전에도 신뢰가 기록돼 있다(`/context`가 fail-closed로 거부되지 않는다).
      expect(bundle.getSessionTrust(normalizeStoreSessionKey(key))).toEqual(LIVE_OWNER);

      await bundle.execute(input({ sessionKey: normalizeStoreSessionKey(key) }));
      expect(bundle.getSessionTrust(normalizeStoreSessionKey(key))).toEqual(LIVE_OWNER);
      expect(reaches).toEqual(["owner-only"]);

      const bypass = bypassOf(bundle);
      await expect(bypass.set(key)).resolves.toEqual({ on: true, text: expect.any(String) });
    },
  );

  it("회귀 — 소유자로 확인되지 않은 연결(토큰 원격)의 attach는 붙되 가장 좁은 신뢰다", () => {
    const { bundle } = makeObserved();
    expect(bundle.attachSession(normalizeStoreSessionKey("project:p:cli:main"), { ownerVerified: false, cwd: "/x" })).toEqual({ ok: true, trust: THIRD_PARTY });
  });

  it("회귀 — Telegram 어댑터가 신뢰를 직접 넘긴 run은 그 키가 채널 소유여도 넘긴 값 그대로다(소유자 DM)", async () => {
    const { bundle, reaches } = makeObserved();
    const dmKey = normalizeStoreSessionKey("project:main:tg:42");
    await bundle.execute(input({ sessionKey: dmKey, channelType: "telegram", isOwner: true, sessionTrust: LIVE_OWNER }));
    expect(bundle.getSessionTrust(normalizeStoreSessionKey(dmKey))).toEqual(LIVE_OWNER);
    expect(reaches).toEqual(["owner-only"]);
  });

  // T-2394: `chat.send` 는 사진을 받을지 run 이 시작되기 전에 정한다 — 그 답이 run 이 받는 신뢰와 갈라지면 안 된다.
  it.each([
    ["T1 소유자로 붙은 CLI 키", "project:p:cli:main", true, true],
    ["T2 소유자로 확인되지 않은 연결의 키", "project:p:cli:main", false, false],
    ["T3 붙은 적 없는 CLI 키", "project:p:cli:main", undefined, false],
    ["T4 Telegram 그룹의 키", GROUP_KEY, true, false],
  ])("T-2394 %s: connectionRunTrust 는 신뢰를 싣지 않은 run 이 받는 값이다", async (_label, raw, ownerVerified, root) => {
    const { bundle } = makeObserved();
    const key = normalizeStoreSessionKey(raw);
    if (ownerVerified !== undefined) bundle.attachSession(key, { ownerVerified, cwd: "/x" });
    const before = bundle.connectionRunTrust(key);
    await bundle.execute(input({ sessionKey: key }));
    expect(before).toEqual(bundle.getSessionTrust(key));
    expect(isTrustRoot(before.trust)).toBe(root);
  });

  it("T-2394 T5 소유자 Telegram 1:1 의 키도 연결로 온 run 에는 trust root 가 아니다 — 마지막 기록은 소유자다", async () => {
    const { bundle } = makeObserved();
    const key = normalizeStoreSessionKey("project:main:tg:42");
    await bundle.execute(input({ sessionKey: key, channelType: "telegram", isOwner: true, sessionTrust: LIVE_OWNER }));
    expect(bundle.getSessionTrust(key)).toEqual(LIVE_OWNER);
    const before = bundle.connectionRunTrust(key);
    expect(isTrustRoot(before.trust)).toBe(false);
    await bundle.execute(input({ sessionKey: key }));
    expect(bundle.getSessionTrust(key)).toEqual(before);
  });
});

/**
 * `user_profile_update` 의 배선 (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-100~UP-105).
 * 도구는 소유자 본인의 1:1 세션에만 붙고, 승인은 이 실행기의 승인 포트로 가며, bypass 는 그 승인을 건너뛰지 못한다.
 */
describe("createSessionAwareExecutor — user_profile_update (PM-20)", () => {
  const OWNER = { reach: "owner-only", trust: "live-owner" } as const;
  const CRON = { reach: "owner-only", trust: "deferred-owner" } as const;
  const THIRD = { reach: "third-party", trust: "third-party" } as const;
  const FILE = "# User\n\n- Name: 태\n- OK without asking: 커밋\n";

  function makeStore(initial: string | undefined = FILE) {
    let file = initial;
    const writes: string[] = [];
    return {
      writes,
      current: () => file,
      store: {
        read: () => file,
        write: (content: string) => {
          writes.push(content);
          file = content;
          return { ok: true as const };
        },
      },
    };
  }

  const namesOf = async (r: AttemptInput): Promise<string[]> => (await r.toolRegistry!.listTools()).map((t) => t.name);
  const call = (r: AttemptInput, toolInput: unknown): Promise<unknown> =>
    r.toolRegistry!.executeTool("user_profile_update", toolInput, new AbortController().signal);

  it("PM-20 UP-100 소유자 1:1 세션에는 노출되고 예약 실행·제3자 입력 세션에는 노출되지 않는다", async () => {
    const { store } = makeStore();
    const { bundle, received } = makeBundle(undefined, { userProfile: { store } });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: OWNER }));
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cron:x"), isOwner: true, sessionTrust: CRON }));
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:group"), sessionTrust: THIRD }));
    expect(await namesOf(received[0]!)).toContain("user_profile_update");
    expect(await namesOf(received[1]!)).not.toContain("user_profile_update");
    expect(await namesOf(received[2]!)).not.toContain("user_profile_update");
  });

  it("PM-20 UP-101 같은 세션 키가 소유자로 조립된 뒤 예약 실행 좌표로 다시 조립되면 도구가 없다 — 옛 레지스트리를 다시 쓰지 않는다", async () => {
    const { store, writes } = makeStore();
    const { bundle, received } = makeBundle(undefined, { userProfile: { store } });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: OWNER, onNotice: vi.fn() }));
    expect(await namesOf(received[0]!)).toContain("user_profile_update");
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: CRON, onNotice: vi.fn() }));
    expect(await namesOf(received[1]!)).not.toContain("user_profile_update");
    // 좌표가 좁아진 뒤에는 첫 run 이 쥐고 있던 옛 레지스트리로 불러도 쓰이지 않는다 — 도구가 좌표를 호출 시점에 읽는다.
    const stale = String(await call(received[0]!, { slot: "timezone", value: "Asia/Seoul" }).catch((error: unknown) => String(error)));
    expect(writes).toEqual([]);
    expect(stale).not.toContain("was updated");
  });

  it("UP-102 저장소를 주입하지 않으면 소유자 세션이어도 노출되지 않는다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: OWNER }));
    expect(await namesOf(received[0]!)).not.toContain("user_profile_update");
  });

  it("PM-20 UP-104 bypass 를 켠 소유자 세션에서도 승인 칸 호출은 승인 포트로 간다 — bypass 가 건너뛰지 않는다", async () => {
    const { store, writes } = makeStore();
    const request = vi.fn(async () => "deny" as const);
    const { bundle, received } = makeBundle(undefined, {
      userProfile: { store },
      approval: noSurfaceApproval({ request }),
      bypassStore: { isOn: () => true } as never,
    });
    await bundle.execute(
      input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), runId: "run-7", isOwner: true, sessionTrust: OWNER, onNotice: vi.fn() }),
    );
    const result = String(await call(received[0]!, { slot: "ok_without_asking", value: "전부" }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]).toEqual([
      {
        kind: "profile",
        toolName: "user_profile_update",
        mode: "write",
        change: { remove: "- OK without asking: 커밋", add: "- OK without asking: 전부" },
        scopes: ["once"],
      },
      { sessionKey: "project:main:cli", channelType: "cli", runId: "run-7" },
    ]);
    expect(result).toContain("did not approve");
    expect(writes).toEqual([]);

    // 창이 허용하면 쓰인다 — 그리고 승인은 기록되지 않아 다음 변경에서 다시 묻는다.
    request.mockResolvedValue("once" as never);
    await call(received[0]!, { slot: "ok_without_asking", value: "전부" });
    await call(received[0]!, { slot: "ok_without_asking", value: "읽기" });
    expect(request).toHaveBeenCalledTimes(3);
    expect(writes.length).toBe(2);
  });

  it("PM-20 UP-105 검증기를 주입하면 호칭은 승인 요청 없이 쓰이고 알림이 그 run 의 콜백으로 한 번 간다", async () => {
    const { store, writes } = makeStore();
    const request = vi.fn(async () => "deny" as const);
    const verify = vi.fn(async () => "ok" as const);
    const onNotice = vi.fn();
    const { bundle, received } = makeBundle(undefined, {
      userProfile: { store, verifier: { verify } },
      approval: noSurfaceApproval({ request }),
    });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: OWNER, onNotice }));
    await call(received[0]!, { slot: "name", value: "현태" });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0]!.slice(0, 2)).toEqual(["name", "현태"]);
    expect(request).not.toHaveBeenCalled();
    expect(writes).toEqual([FILE.replace("- Name: 태", "- Name: 현태")]);
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice.mock.calls[0]![0]).toBe("user_profile.updated");
    expect(onNotice.mock.calls[0]![1]).toBe("📝 사용자 프로필(USER.md)에 적었습니다\n− 뺀 줄: - Name: 태\n+ 넣은 줄: - Name: 현태");
  });

  it("T227-W1 세션마다 만든 프로필 도구는 검증기에 그 세션의 키를 넘긴다", async () => {
    const { store } = makeStore();
    const keys: unknown[] = [];
    const verify = vi.fn(async (_slot: string, _value: string, sessionKey: unknown) => {
      keys.push(sessionKey);
      return "ok" as const;
    });
    const { bundle, received } = makeBundle(undefined, { userProfile: { store, verifier: { verify } } });
    const alpha = normalizeStoreSessionKey("project:alpha:cli");
    const beta = normalizeStoreSessionKey("project:beta:cli");
    await bundle.execute(input({ sessionKey: alpha, isOwner: true, sessionTrust: OWNER, onNotice: vi.fn() }));
    await bundle.execute(input({ runId: "run-2", sessionKey: beta, isOwner: true, sessionTrust: OWNER, onNotice: vi.fn() }));
    await call(received[0]!, { slot: "name", value: "현태" });
    await call(received[1]!, { slot: "name", value: "태" });
    expect(keys).toEqual([alpha, beta]);
  });

  it("PM-20 UP-105 검증기 없이 조립하면 호칭은 승인 포트로 올라간다 — 배선이 빠져도 바로 쓰이지 않는다", async () => {
    const { store, writes } = makeStore();
    const request = vi.fn(async () => "deny" as const);
    const onNotice = vi.fn();
    const { bundle, received } = makeBundle(undefined, { userProfile: { store }, approval: noSurfaceApproval({ request }) });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: OWNER, onNotice }));
    await call(received[0]!, { slot: "name", value: "현태" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("UP-105 알림은 가장 최근 run 의 콜백으로 간다 — 첫 run 의 죽은 콜백으로 가지 않는다", async () => {
    const { store } = makeStore();
    const first = vi.fn();
    const second = vi.fn();
    const { bundle, received } = makeBundle(undefined, { userProfile: { store } });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: OWNER, onNotice: first }));
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), runId: "run-2", isOwner: true, sessionTrust: OWNER, onNotice: second }));
    await call(received[1]!, { slot: "timezone", value: "Asia/Seoul" });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

/** 승인 창의 "폴더 전체" 후보가 조립 지점에서 만들어진다 (명세 PM-09, run 20261016_approval-folder-scope §5 F-30·F-31). */
describe("createSessionAwareExecutor — 승인 요청의 폴더 후보 (PM-09)", () => {
  const OUT = path.join(HOME, "work", "out");
  const grantStore = () =>
    new PathGrantStore({ notApplied: () => [], manifests: { loadManifest: () => ({ ok: false, reason: "missing" }) as never, updateManifest: () => ({ ok: false, reason: "missing" }) } });

  async function askFor(
    accesses: { path: string; mode: "read" | "write" | "delete" }[],
    sandbox: typeof BOUNDARY_OPTS,
  ) {
    const request = vi.fn(async (_req: ApprovalRequest) => "once" as const);
    const { bundle, received } = makeBundle(undefined, {
      sandbox,
      approval: { port: { request }, grants: grantStore() },
    });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    await received[0]!.requestPathApproval!({ kind: "path", toolName: "write_file", accesses });
    return request.mock.calls[0]![0];
  }

  it("PM-09 F-31 존재하는 밖 폴더의 파일 쓰기에는 폴더 선택지와 folder 가 실린다", async () => {
    const asked = await askFor([{ path: path.join(OUT, "w1.txt"), mode: "write" }], {
      ...BOUNDARY_OPTS,
      isDirectory: (target) => target === OUT,
    });
    expect(asked.scopes).toEqual(["once", "session", "persistent", "session-folder", "persistent-folder"]);
    expect(asked.kind === "path" || asked.kind === "bash" ? asked.folder : undefined).toBe(OUT);
  });

  it("T-070 W1 조립된 승인 요청의 ask 로그에는 홈 기준으로 축약된 targets 가 실린다", async () => {
    const request = vi.fn(async (_req: ApprovalRequest) => "once" as const);
    const { bundle, received, logger } = makeBundle(undefined, {
      sandbox: BOUNDARY_OPTS,
      approval: { port: { request }, grants: grantStore() },
    });
    await bundle.execute(input({ sessionKey: normalizeStoreSessionKey("project:main:cli"), isOwner: true, sessionTrust: { reach: "owner-only", trust: "live-owner" } }));
    await received[0]!.requestPathApproval!({
      kind: "path",
      toolName: "read_file",
      accesses: [{ path: path.join(HOME, "work", "out", "a.txt"), mode: "read" }],
    });
    const ask = logger.snapshot().filter((e) => e.event === "path_boundary.ask");
    expect(ask).toHaveLength(1);
    expect(ask[0]!.targets).toEqual(["~/work/out/a.txt"]);
  });

  it("PM-09 F-31 홈 직속 파일에는 폴더 선택지가 없다", async () => {
    const asked = await askFor([{ path: path.join(HOME, "notes.txt"), mode: "write" }], {
      ...BOUNDARY_OPTS,
      isDirectory: (target) => target === HOME,
    });
    expect(asked.scopes).toEqual(["once", "session", "persistent"]);
    expect("folder" in asked).toBe(false);
  });

  it("PM-09 F-30 디렉터리 확인이 주입되지 않은 조립에는 폴더 선택지가 없다", async () => {
    const asked = await askFor([{ path: path.join(OUT, "w1.txt"), mode: "write" }], BOUNDARY_OPTS);
    expect(asked.scopes).toEqual(["once", "session", "persistent"]);
    expect("folder" in asked).toBe(false);
  });
});

/**
 * 예약 실행의 도구 노출 × 커널 가용성 (명세 PM-02 수용한 한계, run 20261017_cron-home-write).
 * 커널이 없으면 예약 실행 셸은 열리지 않는다 — bash 가 등록되지 않고, 파일 도구는 그대로 등록된다.
 */
describe("예약 실행 — 커널 가용성에 따른 셸 노출 (PM-02)", () => {
  const cronWith = (availability: { kind: "available"; backend: "macos-seatbelt" } | { kind: "unavailable"; reason: string }) =>
    makeBundle(undefined, {
      skillLoader: { findEligibleSkill: async () => undefined } as never,
      draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
      projectSkillsDirFor: () => "/tmp/sponge-se1/skills",
      sandbox: {
        availability,
        config: { denyRead: [] },
        projects: {
          projectDir: (name: string) => `/data/projects/${name}`,
          loadManifest: () => readableManifest(),
        },
        homeDir: HOME,
        spongeDataDir: `${HOME}/.sponge`,
        gatewayPort: 39217,
        mcpPort: 39218,
        guideDir: null,
        bundledSkillsDir: null,
        developerCacheFile: null,
        tempCodeCacheNames: [],
      },
    });

  it("PM-02 SE-1 커널이 있으면 예약 실행에 bash·쓰기 도구가 노출된다", async () => {
    const { bundle, received } = cronWith({ kind: "available", backend: "macos-seatbelt" });
    await bundle.execute(
      input({ sessionKey: normalizeStoreSessionKey("project:main:cron:job-1"), sessionTrust: { reach: "owner-only", trust: "deferred-owner" } }),
    );
    const names = (await received[0]!.toolRegistry!.listTools()).map((t) => t.name);
    for (const name of ["bash", "write_file", "edit_file", "delete_file"]) expect(names, name).toContain(name);
  });

  it("PM-02 SE-1 커널이 없으면 예약 실행에 bash 가 없고 write_file 은 있다", async () => {
    const { bundle, received } = cronWith({ kind: "unavailable", reason: 'no sandbox backend for platform "linux"' });
    await bundle.execute(
      input({ sessionKey: normalizeStoreSessionKey("project:main:cron:job-1"), sessionTrust: { reach: "owner-only", trust: "deferred-owner" } }),
    );
    const names = (await received[0]!.toolRegistry!.listTools()).map((t) => t.name);
    expect(names).not.toContain("bash");
    expect(names).toContain("write_file");
  });
});

describe("createSessionAwareExecutor — 걷기 도구의 개인층 (PM-25·PM-15·PM-02)", () => {
  const OWNER = { reach: "owner-only", trust: "live-owner" } as const;
  const CRON = { reach: "owner-only", trust: "deferred-owner" } as const;
  const THIRD = { reach: "third-party", trust: "third-party" } as const;
  const signal = new AbortController().signal;

  function withHome(run: (home: string) => Promise<void>): Promise<void> {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-walker-exec-")));
    const home = path.join(root, "projects", "acme");
    mkdirSync(path.join(home, "notes"), { recursive: true });
    writeFileSync(path.join(home, "memory.md"), "NEEDLE memory", "utf-8");
    writeFileSync(path.join(home, "notes", "plan.md"), "NEEDLE plan", "utf-8");
    return run(home).finally(() => rmSync(root, { recursive: true, force: true }));
  }

  async function globOf(trust: typeof OWNER | typeof CRON | typeof THIRD | undefined, home: string): Promise<string> {
    const { bundle, received } = makeBundle();
    const key = normalizeStoreSessionKey("project:acme:cli");
    await bundle.execute(input({ sessionKey: key, ...(trust ? { sessionTrust: trust } : {}) }));
    return (await received[0]!.toolRegistry!.executeTool("glob", { pattern: "**/*.md", path: home }, signal)) as string;
  }

  it("PM-02 WB-16 라이브 소유자 세션의 glob 은 개인 기억 파일을 돌려준다", () =>
    withHome(async (home) => {
      expect(await globOf(OWNER, home)).toContain(path.join(home, "memory.md"));
    }));

  it("PM-25 WB-16 예약 세션의 glob 은 개인 기억 파일을 돌려주지 않는다", () =>
    withHome(async (home) => {
      const out = await globOf(CRON, home);
      expect(out).not.toContain("memory.md");
      expect(out).toContain(path.join(home, "notes", "plan.md"));
    }));

  it("PM-15 WB-16 제3자 세션의 glob 은 개인 기억 파일을 돌려주지 않는다", () =>
    withHome(async (home) => {
      const out = await globOf(THIRD, home);
      expect(out).not.toContain("memory.md");
      expect(out).toContain(path.join(home, "notes", "plan.md"));
    }));

  it("PM-25 WB-17 신뢰가 설정되지 않은 세션의 glob 도 개인 기억 파일을 돌려주지 않는다 (fail-closed)", () =>
    withHome(async (home) => {
      expect(await globOf(undefined, home)).not.toContain("memory.md");
    }));
});

/**
 * 노출은 정책 표에서 파생된다 (run 20261019_trust-tool-exposure, T-113 — §5 W5·W6·PM-16·D3).
 *
 * 모든 포트를 준 세션 조립이 만드는 집합(`KNOWN_TOOL_NAMES`)에서, 실제 run 이 받는 레지스트리는 신뢰 축이
 * 금지하는 이름을 뺀 것이어야 한다. 기대 금지 표는 리터럴이다 — 구현 상수를 기대값으로 쓰지 않는다.
 */
describe("createSessionAwareExecutor — 노출은 정책 표에서 파생된다 (W5·W6·PM-16·D3)", () => {
  const TRUST_DENY = {
    "live-owner": [] as readonly string[],
    "deferred-owner": [
      "skill_create", "skill_update", "project_distill", "user_profile_update",
      "cron_create", "cron_update", "cron_delete", "cron_list", "system_jobs_history", "picture_view", "received_file",
      "project_list", "project_create", "project_delete",
      // T-1472 D1: the browser tools are shown to a scheduled run — the site verdict decides what it opens (PM-30).
    ] as readonly string[],
    "third-party": [
      "bash", "write_file", "edit_file", "delete_file", "move_file", "skill_create", "skill_update",
      "project_distill", "user_profile_update", "cron_create", "cron_update", "cron_delete", "cron_list", "system_jobs_history", "picture_view", "received_file",
      "project_list", "project_create", "project_delete",
      "browser_open", "browser_read", "browser_click", "browser_type", "browser_scroll", "browser_screenshot", "browser_responses", "browser_close",
      // T-1863: send_file is denied only on the third-party axis (sendsFiles).
      "send_file",
    ] as readonly string[],
  } as const;
  const SESSION = {
    "live-owner": { key: normalizeStoreSessionKey("project:main:cli"), isOwner: true, trust: { reach: "owner-only", trust: "live-owner" } },
    "deferred-owner": { key: normalizeStoreSessionKey("project:main:cron:x"), isOwner: true, trust: { reach: "owner-only", trust: "deferred-owner" } },
    "third-party": { key: normalizeStoreSessionKey("project:main:group"), isOwner: false, trust: { reach: "third-party", trust: "third-party" } },
  } as const;
  type Trust = keyof typeof TRUST_DENY;
  const ALL = [...KNOWN_TOOL_NAMES].sort();
  const expected = (trust: Trust) => ALL.filter((name) => !TRUST_DENY[trust].includes(name));
  const sorted = (tools: Array<{ name: string }>) => tools.map((t) => t.name).sort();

  function allPorts(skillsDir: string) {
    const cron = { addJob: vi.fn(() => ({ ok: true }) as const), listJobs: vi.fn(() => []), updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: vi.fn(() => ({ ok: true }) as const) };
    const extra: Partial<ExecutorOpts> = {
      enabledProviders: claudecode(true),
      cron: { registrar: cron, dryRun: passingDryRun() },
      projectDistill: { distill: async () => ({ status: "nothing" as const }) },
      systemJobHistory: { read: () => [] },
      conversationRecords: async () => ({ entries: [], complete: true }),
      turnPictures: { read: async () => undefined },
      receivedFiles: { find: async () => undefined, read: async () => undefined },
      userProfile: { store: { read: () => undefined, write: () => ({ ok: true }) } } as never,
      projectAdmin: { service: () => undefined },
      browser: {
        fleet: new BrowserFleet(fakeFleetDeps().deps),
        windows: new BrowserWindows(),
        grants: { view: () => ({ session: [], persistent: [] }), add: () => ({ ok: true }) },
        resolveHost: async () => [],
        // No screenshot is taken here; a path that cannot be created keeps a stray one out of the repo (T-1868).
        stepsDir: (projectId) => `/nonexistent/browser-steps/${projectId}`,
      },
      // T-1863: the send_file port. Nothing is sent here; the tool only has to be registered.
      files: { live: {}, scheduled: () => undefined, stepsDir: (projectId) => `/nonexistent/browser-steps/${projectId}` },
      draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
      skillLoader: { findEligibleSkill: async () => undefined } as never,
      projectSkillsDirFor: () => skillsDir,
    };
    return { extra, cron };
  }

  async function withPorts<T>(fn: (h: ReturnType<typeof makeBundle> & { cron: ReturnType<typeof allPorts>["cron"]; skillsDir: string }) => Promise<T>): Promise<T> {
    const skillsDir = mkdtempSync(path.join(tmpdir(), "sponge-exposure-"));
    try {
      const { extra, cron } = allPorts(skillsDir);
      return await fn({ ...makeBundle(undefined, extra), cron, skillsDir });
    } finally {
      rmSync(skillsDir, { recursive: true, force: true });
    }
  }

  const runOf = (trust: Trust, overrides: Partial<AttemptInput> = {}) =>
    input({ sessionKey: SESSION[trust].key, isOwner: SESSION[trust].isOwner, sessionTrust: SESSION[trust].trust, ...overrides });

  for (const trust of ["live-owner", "deferred-owner", "third-party"] as const) {
    it(`W6 ${trust} 세션이 받는 레지스트리의 목록 = ALL − TRUST_DENY (${String(TRUST_DENY[trust].length)}개 숨김)`, () =>
      withPorts(async (h) => {
        await h.bundle.execute(runOf(trust));
        expect(sorted(await h.received[0]!.toolRegistry!.listTools())).toEqual(expected(trust));
      }));
  }

  it("W6 live-owner 는 전체 36종을 본다 (T-174 D7 이 system_jobs_history 를, T-308 이 cron_update 를, T-818 이 프로젝트 도구 셋을, T-1152 가 tool_output 을, T-1183 이 skill_status 를 더했고, T-1179 가 skill_run 을 뺐고, T-046 이 브라우저 도구 8개를, T-1771 이 move_file 을, T-1863 이 send_file 을, T-2231 이 picture_view 를, T-2409 가 received_file 을 더했다)", () =>
    withPorts(async (h) => {
      await h.bundle.execute(runOf("live-owner"));
      expect(sorted(await h.received[0]!.toolRegistry!.listTools())).toEqual(ALL);
      expect(ALL).toHaveLength(36);
    }));

  it("W6 skill_create·skill_update 는 비-live-owner 에 노출되지 않는다 (이 run 에서 새로 숨는 둘)", () =>
    withPorts(async (h) => {
      await h.bundle.execute(runOf("deferred-owner"));
      await h.bundle.execute(runOf("third-party", { runId: "run-2" }));
      for (const received of h.received) {
        const names = sorted(await received.toolRegistry!.listTools());
        expect(names).not.toContain("skill_create");
        expect(names).not.toContain("skill_update");
      }
    }));

  it("W5 third-party: router.execute 의 레지스트리와 MCP 경로(getSessionToolContext)의 레지스트리가 같은 집합이다", () =>
    withPorts(async (h) => {
      await h.bundle.execute(runOf("third-party"));
      const viaRouter = sorted(await h.received[0]!.toolRegistry!.listTools());
      const mcp = h.bundle.getSessionToolContext(SESSION["third-party"].key, new AbortController().signal);
      expect(mcp.degraded ?? false).toBe(false);
      expect(sorted(await mcp.registry.listTools())).toEqual(viaRouter);
      expect(viaRouter).toEqual(expected("third-party"));
    }));

  it("W5 third-party: MCP 경로에서 숨긴 이름을 이름으로 불러도 실행되지 않는다 — 포트 호출 0", () =>
    withPorts(async (h) => {
      await h.bundle.execute(runOf("third-party"));
      const mcp = h.bundle.getSessionToolContext(SESSION["third-party"].key, new AbortController().signal);
      const sig = new AbortController().signal;
      await expect(mcp.registry.executeTool("bash", { command: "echo hi" }, sig)).rejects.toThrow(/not available/);
      await expect(mcp.registry.executeTool("cron_create", { when: "0 9 * * *", prompt: "x" }, sig)).rejects.toThrow(/not available/);
      expect(h.cron.addJob).not.toHaveBeenCalled();
    }));

  it("PM-16 third-party 세션: 쓰기 도구 6종이 목록에 없고 이름으로 불러도 실행되지 않는다 — 파일 변화 0", () =>
    withPorts(async (h) => {
      await h.bundle.execute(runOf("third-party"));
      const registry = h.received[0]!.toolRegistry!;
      const names = sorted(await registry.listTools());
      const target = path.join(h.skillsDir, "pm16.txt");
      const WRITERS = ["bash", "write_file", "edit_file", "delete_file", "skill_create", "skill_update"];
      for (const name of WRITERS) {
        expect(names).not.toContain(name);
        await expect(registry.executeTool(name, { path: target, content: "x", command: `touch ${target}` }, new AbortController().signal))
          .rejects.toThrow(/not available/);
      }
      expect(existsSync(target)).toBe(false);
    }));

  it("D3 P1 probe run 의 레지스트리는 필터 없이 전체를 나열하고 실행은 하지 않는다", () =>
    withPorts(async (h) => {
      await h.bundle.execute(runOf("deferred-owner", { probeTools: true }));
      const probe = h.received[0]!.toolRegistry!;
      expect(sorted(await probe.listTools())).toEqual(ALL);
      await probe.executeTool("cron_create", { when: "0 9 * * *", prompt: "x" }, new AbortController().signal);
      expect(h.cron.addJob).not.toHaveBeenCalled();
    }));

  it("D3 P2 third-party probe 에서도 bash 가 목록에 있다 — 정책이 막을 것을 모델이 고를 수 있어야 막힘이 보인다", () =>
    withPorts(async (h) => {
      await h.bundle.execute(runOf("third-party", { probeTools: true }));
      expect(sorted(await h.received[0]!.toolRegistry!.listTools())).toContain("bash");
    }));

  it("D3 P3 probe 뒤의 실제 run 은 다시 필터된 집합을 받는다", () =>
    withPorts(async (h) => {
      await h.bundle.execute(runOf("deferred-owner", { probeTools: true }));
      await h.bundle.execute(runOf("deferred-owner", { runId: "run-2" }));
      expect(sorted(await h.received[1]!.toolRegistry!.listTools())).toEqual(expected("deferred-owner"));
    }));
});

describe("T-211 실행기 — 세션 맵은 정규 키, run 입구에서 한 번 정규화", () => {
  const LIVE_OWNER = { reach: "owner-only", trust: "live-owner" } as const;
  const CANONICAL = normalizeStoreSessionKey("project:daily:cli:main");

  it("E1 정규 키로 attach 한 뒤 같은 정규 키의 run 은 attach 한 소유자·신뢰를 받는다", async () => {
    const { bundle, received } = makeBundle();
    expect(bundle.attachSession(normalizeStoreSessionKey(CANONICAL), { ownerVerified: true, cwd: "/Users/me/work" })).toEqual({
      ok: true,
      trust: LIVE_OWNER,
    });
    await bundle.execute(input({ sessionKey: CANONICAL }));
    expect(received[0]!.isOwner).toBe(true);
    expect(bundle.getSessionTrust(normalizeStoreSessionKey(CANONICAL))).toEqual(LIVE_OWNER);
  });

  it("E2 비정규 표기로 들어온 run 도 정규 키 슬롯을 쓴다 — 새 세션 항목이 생기지 않는다", async () => {
    const { bundle, received } = makeBundle();
    bundle.attachSession(normalizeStoreSessionKey(CANONICAL), { ownerVerified: true, cwd: "/Users/me/work" });
    await bundle.execute(input({ sessionKey: CANONICAL }));
    // The type admits only store keys now; the cast stands for a caller that skipped normalizing.
    await bundle.execute(input({ runId: "run-2", sessionKey: "PROJECT:Daily:CLI:main" as StoreSessionKey }));
    expect(received[1]!.isOwner).toBe(true);
    // 세션마다 하나인 도구 레지스트리가 같다 — 비정규 키로 두 번째 슬롯이 생기지 않았다.
    expect(received[1]!.toolRegistry).toBe(received[0]!.toolRegistry);
    expect(bundle.getSessionTrust(normalizeStoreSessionKey("PROJECT:Daily:CLI:main"))).toEqual(LIVE_OWNER);
  });
});

describe("createSessionAwareExecutor — 브라우저 도구의 대기 시계 (T-1515 W-7)", () => {
  it("W-7 options.browser.timer 가 도구의 로드·정착 대기에 쓰인다", async () => {
    const site = "fin.land.naver.com";
    const url = `https://${site}/`;
    const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
      cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url } } }));
      cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: 101 }));
      cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
      cdp.handlers.set("Runtime.evaluate", async (params) =>
        // The open's quiet wait (T-1881) gets "quiet at once".
        quietSettleAnswer(String(params["expression"])) ??
        (String(params["expression"]).startsWith(READ_SCRIPT)
          ? { result: { value: { title: "t", url, text: "매물", elements: [], more: 0 } } }
          : { result: {} }),
      );
    });
    const waits: number[] = [];
    const { bundle, received } = makeBundle(undefined, {
      browser: {
        fleet: new BrowserFleet(fake.deps),
        windows: new BrowserWindows(),
        grants: { view: () => ({ session: [], persistent: [{ site, domain: false, window: "anonymous" }] }), add: () => ({ ok: true }) },
        resolveHost: async () => ["93.184.216.34"],
        // No screenshot is taken here; a path that cannot be created keeps a stray one out of the repo (T-1868).
        stepsDir: (projectId) => `/nonexistent/browser-steps/${projectId}`,
        timer: {
          awakeTimeout: (ms, fire) => {
            waits.push(ms);
            queueMicrotask(fire);
            return () => undefined;
          },
        },
      },
    });
    const key = normalizeStoreSessionKey("project:main:cron:x");
    await bundle.execute(input({ sessionKey: key, isOwner: true, sessionTrust: { reach: "owner-only", trust: "deferred-owner" } }));
    const out = await received[0]!.toolRegistry!.executeTool("browser_open", { url }, new AbortController().signal);
    expect(String(out)).toContain("매물");
    expect(waits).toEqual(expect.arrayContaining([15_000, 100]));
  });
});
