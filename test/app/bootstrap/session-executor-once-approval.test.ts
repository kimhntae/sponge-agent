/**
 * T-1525 — 세션 실행기가 네 도구(사용자 프로필·프로젝트·브라우저·예약)에 건네는 `once` 승인 요청 (design §5 T1~T8).
 * 승인 맥락(세션 키·채널 종류·runId)은 호출 때 읽힌다. 승인 포트는 필수다(T-1527) — 창이 없는 채널은 라우터의 "unavailable" 답이다.
 * 실제 조립(`createSessionAwareExecutor`)을 쓴다.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { BrowserWindows } from "../../../src/adapters/tools/browser/browser-windows.js";
import { BrowserFleet } from "../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { ChannelType } from "../../../src/contracts/channels/chat-type.js";
import type { OwnerCommandAdmin } from "../../../src/contracts/commands/owner-commands.js";
import type { ApprovalAnswer, ApprovalContext, ApprovalRequest } from "../../../src/contracts/security/approval.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { fakeFleetDeps } from "../../helpers/fake-browser.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { noSurfaceApproval, requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import { noRobots } from "../../helpers/passing-dry-run.js";

const OWNER = { reach: "owner-only", trust: "live-owner" } as const;
const SIGNAL = new AbortController().signal;
const KEY_A = "project:alpha:cli:main";
const KEY_B = "project:beta:cli:main";

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-once-approval-"));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

type Tool = "profile" | "project" | "browser" | "cron";

function harness(opts: { answer?: ApprovalAnswer; noSurface?: true } = {}) {
  const logger = new InMemoryStructuredLogger();
  const received: AttemptInput[] = [];
  const request = vi.fn(async (_req: ApprovalRequest, _ctx: ApprovalContext) => opts.answer ?? ("deny" as const));
  const profileWrites: string[] = [];
  const service = {
    listProjectsInSession: vi.fn(() => ({ ok: true as const, projects: [], current: "alpha", summaries: [], text: "" })),
    createProjectDetached: vi.fn((_c: unknown, seed: { name: string }) => ({ ok: true as const, created: seed.name, text: "" })),
    deleteProjectInSession: vi.fn(),
  };
  const inspect = vi.fn(async () => ({
    ok: true as const,
    blockedTools: [],
    unavailableTools: [],
    readsExternalContent: false,
    writesPersistentLayers: false,
    robotsDisallowed: [],
    robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false,
  }));
  const jobs: unknown[] = [];
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: dataDir,
    sandbox: makeSandboxOptions(dataDir),
    router: {
      execute: (input: AttemptInput): AttemptOutput => {
        received.push(input);
        return { assistantText: "ok" };
      },
    },
    config: {},
    logger,
    shellManager: new PersistentShellManager({ workingDir: process.cwd(), logger }),
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    approval: opts.noSurface ? noSurfaceApproval() : noSurfaceApproval({ request }),
    userProfile: {
      store: {
        read: () => "# User\n",
        write: (content: string) => {
          profileWrites.push(content);
          return { ok: true as const };
        },
      },
    },
    projectAdmin: { service: () => service as unknown as OwnerCommandAdmin },
    browser: {
      fleet: new BrowserFleet(fakeFleetDeps({ spacingMs: 0 }).deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: [] }), add: () => ({ ok: true }) },
      resolveHost: async () => ["93.184.216.34"],
      // No screenshot is taken here; a path that cannot be created keeps a stray one out of the repo (T-1868).
      stepsDir: (projectId) => `/nonexistent/browser-steps/${projectId}`,
    },
    cron: {
      registrar: {
        addJob: (job) => (jobs.push(job), { ok: true } as const),
        listJobs: () => [],
        updateJob: () => ({ ok: false, reason: "not-found" }) as const,
        holdOneShot: () => () => {},
        removeJob: () => ({ ok: true }) as const,
      },
      dryRun: { checkRobots: noRobots, inspect },
    },
  });

  async function run(sessionKey: string, runId: string | undefined, channelType?: ChannelType): Promise<AttemptInput> {
    await bundle.execute({
      ...(runId !== undefined ? { runId } : { runId: "" }),
      sessionId: "sess-1",
      attempt: 1,
      provider: "anthropic",
      model: "claude-x",
      history: [],
      turn: "hi",
      sessionKey: normalizeStoreSessionKey(sessionKey),
      abortSignal: SIGNAL,
      isOwner: true,
      sessionTrust: OWNER,
      // The profile tool refuses before asking when the session cannot show what changed.
      onNotice: () => undefined,
      ...(channelType ? { channelType } : {}),
    });
    return received[received.length - 1]!;
  }

  async function callTool(r: AttemptInput, tool: Tool): Promise<string> {
    const registry = r.toolRegistry!;
    switch (tool) {
      case "profile":
        return String(await registry.executeTool("user_profile_update", { slot: "name", value: "현태" }, SIGNAL));
      case "project":
        return String(await registry.executeTool("project_create", { name: "stocks" }, SIGNAL));
      case "browser":
        return String(await registry.executeTool("browser_open", { url: "https://example.com/" }, SIGNAL));
      case "cron":
        return String(await registry.executeTool("cron_create", { when: "0 9 * * *", prompt: "새 소식 요약" }, SIGNAL));
    }
  }

  return { bundle, request, run, callTool, profileWrites, service, inspect, jobs };
}

const TOOLS: Tool[] = ["profile", "project", "browser", "cron"];

describe("session executor — 네 도구의 once 승인 요청 (T-1525)", () => {
  it.each(TOOLS)("T5 포트가 있으면 %s 도구가 승인 포트를 1번 부르고 맥락은 그 세션 키다", async (tool) => {
    const h = harness();
    const r = await h.run(KEY_A, "run-a");
    await h.callTool(r, tool);
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.request.mock.calls[0]![1]).toEqual({ sessionKey: KEY_A, channelType: "cli", runId: "run-a" });
  });

  it.each(TOOLS)("T1 %s — runId 는 호출 때 읽는다: 같은 세션의 다음 run 은 그 run 의 id 로 묻는다", async (tool) => {
    const h = harness();
    const first = await h.run(KEY_A, "run-1");
    await h.callTool(first, tool);
    const second = await h.run(KEY_A, "run-2");
    await h.callTool(second, tool);
    expect(h.request.mock.calls.map((c) => c[1].runId)).toEqual(["run-1", "run-2"]);
  });

  it.each(TOOLS)("T2 %s — 채널 종류는 호출 때 읽는다: telegram run 이면 telegram 으로 묻는다", async (tool) => {
    const h = harness();
    const first = await h.run(KEY_A, "run-1");
    await h.callTool(first, tool);
    const second = await h.run(KEY_A, "run-2", "telegram");
    await h.callTool(second, tool);
    expect(h.request.mock.calls.map((c) => c[1].channelType)).toEqual(["cli", "telegram"]);
  });

  it.each(TOOLS)("T3 %s — runId 가 비면 맥락에 runId 칸이 없고 채널은 ws", async (tool) => {
    const h = harness();
    const r = await h.run(KEY_A, undefined);
    await h.callTool(r, tool);
    const ctx = h.request.mock.calls[0]![1];
    expect(ctx).toEqual({ sessionKey: KEY_A, channelType: "cli" });
    expect("runId" in ctx).toBe(false);
  });

  it("PM-11 T4b 승인 창이 없는 채널(표면 없는 라우터)이면 프로필 변경은 '창 없음'으로 거부되고 쓰지 않는다 (T-1527)", async () => {
    const h = harness({ noSurface: true });
    const r = await h.run(KEY_A, "run-a");
    expect(await h.callTool(r, "profile")).toContain(MODEL_COPY.results.userProfileTool.approvalUnavailable);
    expect(h.profileWrites).toEqual([]);
    expect(h.request).not.toHaveBeenCalled();
  });

  it("PM-20 T6 프로필 변경은 승인 포트를 거친다 — 거절이면 쓰지 않고 승인이면 한 번 쓴다", async () => {
    const denied = harness({ answer: "deny" });
    await denied.callTool(await denied.run(KEY_A, "run-a"), "profile");
    expect(denied.request).toHaveBeenCalledTimes(1);
    expect(denied.profileWrites).toHaveLength(0);

    const approved = harness({ answer: "once" });
    await approved.callTool(await approved.run(KEY_A, "run-a"), "profile");
    expect(approved.request).toHaveBeenCalledTimes(1);
    expect(approved.profileWrites).toHaveLength(1);
  });

  it("PM-20 T7 프로필 승인은 once — 같은 세션에서 다시 바꾸면 다시 묻는다", async () => {
    const h = harness({ answer: "once" });
    const r = await h.run(KEY_A, "run-a");
    await h.callTool(r, "profile");
    await h.callTool(r, "profile");
    expect(h.request).toHaveBeenCalledTimes(2);
    expect(h.request.mock.calls.every((c) => c[0].scopes.length === 1 && c[0].scopes[0] === "once")).toBe(true);
  });

  it.each(TOOLS)("T8 %s — 두 세션이 한 실행기를 써도 맥락이 섞이지 않는다", async (tool) => {
    const h = harness();
    const a = await h.run(KEY_A, "run-a");
    const b = await h.run(KEY_B, "run-b");
    await h.callTool(a, tool);
    await h.callTool(b, tool);
    expect(h.request.mock.calls.map((c) => c[1])).toEqual([
      { sessionKey: KEY_A, channelType: "cli", runId: "run-a" },
      { sessionKey: KEY_B, channelType: "cli", runId: "run-b" },
    ]);
  });
});
