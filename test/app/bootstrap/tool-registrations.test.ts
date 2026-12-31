/**
 * test/app/bootstrap/tool-registrations.test.ts
 *
 * 도구 등록 표·세션 핸들로 옮겨도(T-1526 ②) 세션이 받는 도구가 그대로인지 본다 — design §5 TR-1·TR-4.
 *
 * TR-1 의 기대값은 명세가 아니라 **옮기기 전(origin/main 0f502e3ba) 실행기가 낸 목록**을 그대로 박은 골든이다.
 * 동작 불변 리팩터의 합격선이라 일부러 그렇게 했다 — 목록이 옳은지는 각 도구의 노출 테스트(W5·W6 등)가 본다.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { SkillDraftStore } from "../../../src/platform/skills/draft-store.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { ChannelMessageOps } from "../../../src/contracts/channels/message-ops.js";
import type { ChannelType } from "../../../src/contracts/channels/chat-type.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import { claimedByAnyChannel } from "../../../src/core/routing/channel-ownership.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { BrowserFleet } from "../../../src/platform/browser/fleet.js";
import { BrowserWindows } from "../../../src/adapters/tools/browser/browser-windows.js";
import { fakeFleetDeps } from "../../helpers/fake-browser.js";
import { claudecode } from "../../helpers/web-tool-deps.js";
import { okDryRunReport, noRobots, passingDryRun } from "../../helpers/passing-dry-run.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import { createToolRegistry } from "../../../src/app/bootstrap/tools.js";
import { NARROWEST_TRUST } from "../../../src/contracts/projects/context.js";
import { allowAllGate } from "../../helpers/allow-all-gate.js";
import { fakeToolSession, fakeToolShell, toolEnv } from "../../helpers/tool-session.js";
import { BrowserGrantStore, combineGrantAdmins } from "../../../src/app/security/browser-grant-store.js";
import { PathGrantStore } from "../../../src/app/security/path-grant-store.js";
import { WebGrantStore } from "../../../src/app/security/web-grant-store.js";
import type { ManifestParseResult, ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import type { ApprovalRequest } from "../../../src/contracts/security/approval.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";

const MESSAGE_TOOL_NAMES = ["telegram_react", "telegram_edit_message", "telegram_delete_message"];

const ops: ChannelMessageOps = {
  reactToIncoming: vi.fn(async () => ({ ok: true as const })),
  replaceOwnMessage: vi.fn(async () => ({ ok: true as const })),
  deleteOwnMessage: vi.fn(async () => ({ ok: true as const })),
};

const TRUSTS = {
  "live-owner": { key: "project:main:cli", isOwner: true, trust: { reach: "owner-only", trust: "live-owner" } },
  "deferred-owner": { key: "project:main:cron:x", isOwner: true, trust: { reach: "owner-only", trust: "deferred-owner" } },
  "third-party": { key: "project:main:group", isOwner: false, trust: { reach: "third-party", trust: "third-party" } },
} as const satisfies Record<string, { key: string; isOwner: boolean; trust: SessionTrust }>;
type TrustName = keyof typeof TRUSTS;

/** 실행기가 가진 도구 의존을 전부 주입한 조립 — 게이트웨이와 같은 기능 구성, 커널 있음. */
function makeAll(skillsDir: string) {
  const logger = new InMemoryStructuredLogger();
  const received: AttemptInput[] = [];
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: { ...makeSandboxOptions(tmpdir()), availability: { kind: "available", backend: "macos-seatbelt" } },
    router: {
      execute: (attempt: AttemptInput): AttemptOutput => {
        received.push(attempt);
        return { assistantText: "ok" };
      },
    },
    config: {},
    logger,
    shellManager: new PersistentShellManager({ workingDir: process.cwd(), logger }),
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: (sessionKey) => claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, sessionKey),
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    enabledProviders: claudecode(true),
    messageOpsByChannel: { telegram: ops },
    cron: {
      registrar: { addJob: () => ({ ok: true }) as const, listJobs: () => [], updateJob: () => ({ ok: false, reason: "not-found" }) as const, holdOneShot: () => () => {}, removeJob: () => ({ ok: true }) as const },
      dryRun: passingDryRun(),
    },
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
    draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
    skillLoader: { findEligibleSkill: async () => undefined, loadEligibleSkills: async () => [] } as never,
    projectSkillsDirFor: () => skillsDir,
  });
  return { bundle, received, logger };
}

function run(name: TrustName, channelType: ChannelType | undefined, overrides: Partial<AttemptInput> = {}): AttemptInput {
  const t = TRUSTS[name];
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "anthropic",
    model: "claude-x",
    history: [],
    turn: "hi",
    sessionKey: normalizeStoreSessionKey(t.key),
    abortSignal: new AbortController().signal,
    isOwner: t.isOwner,
    sessionTrust: t.trust,
    ...(channelType ? { channelType } : {}),
    ...overrides,
  };
}

async function withAll<T>(fn: (h: ReturnType<typeof makeAll>) => Promise<T>): Promise<T> {
  const skillsDir = mkdtempSync(path.join(tmpdir(), "sponge-registrations-"));
  try {
    return await fn(makeAll(skillsDir));
  } finally {
    rmSync(skillsDir, { recursive: true, force: true });
  }
}

const names = async (registry: { listTools(): Promise<Array<{ name: string }>> } | undefined) =>
  (await registry!.listTools()).map((tool) => tool.name);

/** 세션마다 run 둘(채널 그대로) — 첫 run 의 노출 목록 · 프로브 run 의 전체 목록 · MCP 경로의 노출 목록. */
async function observe(name: TrustName, channelType: ChannelType | undefined) {
  return withAll(async (h) => {
    await h.bundle.execute(run(name, channelType));
    await h.bundle.execute(run(name, channelType, { runId: "run-probe", probeTools: true }));
    const key = normalizeStoreSessionKey(TRUSTS[name].key);
    const mcp = h.bundle.getSessionToolContext(key, new AbortController().signal);
    return {
      exposed: await names(h.received[0]!.toolRegistry),
      full: await names(h.received[1]!.toolRegistry),
      mcp: await names(mcp.registry),
    };
  });
}

/** 커널·의존이 다 있는 세션의 전체 레지스트리(프로브 run 이 받는 것) — 신뢰와 채널에 상관없이 같다. */
const FULL = [
  "bash", "web_fetch", "web_search", "glob", "grep", "read_file", "write_file", "edit_file", "delete_file", "move_file",
  "cron_create", "cron_update", "cron_delete", "cron_list", "project_distill", "system_jobs_history", "user_profile_update",
  "project_list", "project_create", "project_delete",
  "browser_open", "browser_read", "browser_click", "browser_type", "browser_scroll", "browser_screenshot", "browser_responses", "browser_close",
  "tool_output", "picture_view", "received_file", "skill_view", "skill_status", "skill_create", "skill_update",
];
const BROWSER = FULL.filter((tool) => tool.startsWith("browser_"));
/** 실제 run 과 MCP 경로가 보는 목록 — 둘은 같다. */
const EXPOSED: Record<TrustName, string[]> = {
  "live-owner": FULL,
  "deferred-owner": [
    "bash", "web_fetch", "web_search", "glob", "grep", "read_file", "write_file", "edit_file", "delete_file", "move_file",
    ...BROWSER, "tool_output", "skill_view", "skill_status",
  ],
  "third-party": ["web_fetch", "web_search", "glob", "grep", "read_file", "tool_output", "skill_view", "skill_status"],
};
/**
 * A session whose first run is on telegram gets the three message tools in the `messages` group's place (after the
 * web tools); one without a channel does not (see TR-4). Until T-1597 the telegram rows equalled the `(none)` rows —
 * the registry was assembled before the run recorded its channel, and that defect was pinned here.
 */
const onTelegram = (tools: string[]): string[] => {
  const at = tools.indexOf("web_search") + 1;
  return [...tools.slice(0, at), ...MESSAGE_TOOL_NAMES, ...tools.slice(at)];
};
const GOLDEN: Record<string, { exposed: string[]; full: string[]; mcp: string[] }> = Object.fromEntries(
  (Object.keys(TRUSTS) as TrustName[]).flatMap((name) => [
    [`${name}/telegram`, { exposed: onTelegram(EXPOSED[name]), full: onTelegram(FULL), mcp: onTelegram(EXPOSED[name]) }],
    [`${name}/(none)`, { exposed: EXPOSED[name], full: FULL, mcp: EXPOSED[name] }],
  ]),
);

describe("T-1526 TR-1 등록 표로 옮겨도 세션이 받는 도구 목록·순서가 그대로다 (골든)", () => {
  for (const name of Object.keys(TRUSTS) as TrustName[]) {
    for (const channelType of ["telegram", undefined] as const) {
      const label = `${name}/${channelType ?? "(none)"}`;
      it(`TR-1 ${label}`, async () => {
        const seen = await observe(name, channelType);
        if (process.env["TR1_DUMP"]) {
          process.stdout.write(`TR1 ${JSON.stringify({ [label]: seen })}\n`);
          return;
        }
        expect(seen).toEqual(GOLDEN[label]);
      });
    }
  }
});

describe("T-1526 TR-4 메시지 도구는 레지스트리를 조립할 때 기록된 채널로 정한다", () => {
  const messageToolsOf = async (registry: Parameters<typeof names>[0]) =>
    (await names(registry)).filter((tool) => MESSAGE_TOOL_NAMES.includes(tool));

  it("TR-4 (a) 첫 run 이 telegram · (b) 첫 run 채널 미지정 · (c) attach 로 ws 기록 뒤 조립", () =>
    withAll(async (h) => {
      const key = normalizeStoreSessionKey("project:main:cli:attached");
      await h.bundle.execute(run("live-owner", "telegram"));
      await h.bundle.execute(run("third-party", undefined));
      h.bundle.attachSession(key, { ownerVerified: true, cwd: tmpdir() });
      await h.bundle.execute(run("live-owner", undefined, { sessionKey: key, runId: "run-attached" }));
      const counts = await Promise.all(h.received.map(async (attempt) => (await messageToolsOf(attempt.toolRegistry)).length));
      if (process.env["TR1_DUMP"]) {
        process.stdout.write(`TR4abc ${JSON.stringify(counts)}\n`);
        return;
      }
      expect(counts).toEqual(TR4_ABC);
    }));

  it("TR-4 (d) 채널 미지정으로 조립된 세션에 같은 신뢰 좌표로 telegram run 이 오면 레지스트리를 다시 조립해 메시지 도구를 받는다 (T-1604)", () =>
    withAll(async (h) => {
      await h.bundle.execute(run("live-owner", undefined));
      await h.bundle.execute(run("live-owner", "telegram", { runId: "run-2" }));
      const counts = await Promise.all(h.received.map(async (attempt) => (await messageToolsOf(attempt.toolRegistry)).length));
      if (process.env["TR1_DUMP"]) {
        process.stdout.write(`TR4d ${JSON.stringify(counts)}\n`);
        return;
      }
      expect(counts).toEqual(TR4_D);
    }));

  const countsOf = (h: ReturnType<typeof makeAll>) =>
    Promise.all(h.received.map(async (attempt) => (await messageToolsOf(attempt.toolRegistry)).length));

  it("T-1604 (e) telegram 으로 조립된 세션에 같은 좌표로 채널 미지정 run 이 오면 메시지 도구가 따라오지 않는다", () =>
    withAll(async (h) => {
      await h.bundle.execute(run("live-owner", "telegram"));
      await h.bundle.execute(run("live-owner", undefined, { runId: "run-2" }));
      expect(await countsOf(h)).toEqual([3, 0]);
    }));

  it("T-1604 (f) 같은 키·좌표·채널의 run 은 조립을 다시 쓴다 — 레지스트리가 같은 참조다", () =>
    withAll(async (h) => {
      await h.bundle.execute(run("live-owner", "telegram"));
      await h.bundle.execute(run("live-owner", "telegram", { runId: "run-2" }));
      expect(h.received[1]!.toolRegistry).toBe(h.received[0]!.toolRegistry);
      expect(await countsOf(h)).toEqual([3, 3]);
    }));

  it("T-1604 (g) 채널이 번갈아 오면 run 마다 그 run 의 채널에 맞는다", () =>
    withAll(async (h) => {
      await h.bundle.execute(run("live-owner", "telegram"));
      await h.bundle.execute(run("live-owner", undefined, { runId: "run-2" }));
      await h.bundle.execute(run("live-owner", "telegram", { runId: "run-3" }));
      expect(await countsOf(h)).toEqual([3, 0, 3]);
    }));

  it("T-1604 (h) 좌표와 채널이 함께 바뀌면 새 레지스트리가 새 채널 기준으로 조립된다", () =>
    withAll(async (h) => {
      const sessionKey = normalizeStoreSessionKey(TRUSTS["live-owner"].key);
      await h.bundle.execute(run("live-owner", undefined));
      await h.bundle.execute(run("deferred-owner", "telegram", { runId: "run-2", sessionKey }));
      expect(h.received[1]!.toolRegistry).not.toBe(h.received[0]!.toolRegistry);
      expect(await countsOf(h)).toEqual([0, 3]);
    }));

  it("T-1604 (i) 채널 전환으로 다시 조립된 뒤 MCP 컨텍스트는 새 레지스트리를 준다", () =>
    withAll(async (h) => {
      const key = normalizeStoreSessionKey(TRUSTS["live-owner"].key);
      await h.bundle.execute(run("live-owner", undefined));
      await h.bundle.execute(run("live-owner", "telegram", { runId: "run-2" }));
      const mcp = h.bundle.getSessionToolContext(key, new AbortController().signal);
      expect(await names(mcp.registry)).toEqual(await names(h.received[1]!.toolRegistry));
      expect(await messageToolsOf(mcp.registry)).toEqual(MESSAGE_TOOL_NAMES);
    }));
});

/**
 * (a) is 3 since T-1597: the run records its channel before the registry is assembled (it was 0 — the defect pinned
 * by T-1526). (d) is 3 since T-1604: the registry cache key carries the channel, so a later run on another channel
 * with the same coordinates reassembles (it was 0 — the first assembly was kept).
 */
const TR4_ABC = [3, 0, 0];
const TR4_D = [0, 3];

describe("T-1526 세션 핸들 — 도구는 세션 값을 호출 시점에 핸들에서 읽는다", () => {
  const jobs = [
    { id: "a1", name: "A", prompt: "x", schedule: { kind: "cron" as const, expr: "0 9 * * *" }, sessionKey: "project:main:tg:5" },
    { id: "b1", name: "B", prompt: "x", schedule: { kind: "cron" as const, expr: "0 9 * * *" }, sessionKey: "project:main:cli" },
  ];
  const registrar = {
    addJob: () => ({ ok: true }) as const,
    updateJob: () => ({ ok: false, reason: "not-found" }) as const,
    holdOneShot: () => () => {},
    removeJob: () => ({ ok: true }) as const,
    listJobs: (key?: string) => (key === undefined ? jobs : jobs.filter((job) => job.sessionKey === key)),
  };

  it("TR-2 같은 레지스트리가 핸들의 신뢰가 바뀐 뒤에는 바뀐 신뢰로 판정한다 (cron_list)", async () => {
    let trust: SessionTrust = TRUSTS["live-owner"].trust;
    const registry = createToolRegistry(
      toolEnv({ cron: { registrar, dryRun: passingDryRun() } }),
      fakeToolSession({ key: normalizeStoreSessionKey("project:main:tg:5"), getTrust: () => trust }),
    );
    const list = async () => String(await registry.executeTool("cron_list", {}, new AbortController().signal));
    expect(await list()).toContain("b1");
    trust = TRUSTS["third-party"].trust;
    const narrowed = await list();
    expect(narrowed).toContain("a1");
    expect(narrowed).not.toContain("b1");
  });

  // 실행기의 핸들은 run 이 신뢰를 기록한 뒤에만 도구에 닿아(조립 → 같은 run 에서 기록) 기록 전 값을 공개 표면으로는
  // 볼 수 없다. 기록 전 세션이 좁게 읽힌다는 사실은 같은 폴백을 쓰는 `/context` 거부로 보고, 테스트 대역의 기본값도 같다.
  it("TR-3 신뢰가 기록되기 전의 세션은 가장 좁은 신뢰로 읽힌다", () =>
    withAll(async (h) => {
      const key = normalizeStoreSessionKey("project:main:tg:5");
      expect(h.bundle.getSessionTrust(key)).toBeUndefined();
      expect(h.bundle.setSessionContext(key, "k", "v")).toEqual({ ok: false, reason: "not_owner_session" });
      expect(fakeToolSession().getTrust()).toEqual(NARROWEST_TRUST);
    }));

  it("AT-A3 move_file 은 환경의 declaredMoves 에 옮긴 것을 알린다 (T-1776)", async () => {
    const workingDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-registrations-move-")));
    try {
      writeFileSync(path.join(workingDir, "a.md"), "a");
      const fileMoved = vi.fn();
      const registry = createToolRegistry(toolEnv({ declaredMoves: { fileMoved } }), fakeToolSession({ workingDir }));
      await registry.executeTool("move_file", { from: "a.md", to: "b.md" }, new AbortController().signal);
      expect(fileMoved.mock.calls).toEqual([[path.join(workingDir, "a.md"), path.join(workingDir, "b.md")]]);
    } finally {
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it("TR-5 bash 는 핸들에 셸(커널)이 있고 환경에 게이트가 있을 때만 등록된다", async () => {
    const hasBash = async (withShell: boolean, withGate: boolean) =>
      (
        await createToolRegistry(
          toolEnv(withGate ? { permissionGate: allowAllGate() } : {}),
          fakeToolSession(withShell ? { shell: fakeToolShell() } : {}),
        ).listTools()
      ).some((tool) => tool.name === "bash");
    expect(await hasBash(true, true)).toBe(true);
    expect(await hasBash(true, false)).toBe(false);
    expect(await hasBash(false, true)).toBe(false);
  });

  it("TR-6 메시지 도구는 셸 맥락(경계·승인)이 아니라 세션 사실만 읽는다", async () => {
    const shellContext = vi.fn(() => ({ channelId: "c", channelType: "telegram" as const, sessionKey: "c", isOwner: true }));
    const sessionFacts = vi.fn(() => ({ channelId: "c", channelType: "telegram" as const, sessionKey: "c", isOwner: true, runId: "run-1" }));
    const registry = createToolRegistry(
      toolEnv({ messageOpsByChannel: { telegram: ops } }),
      fakeToolSession({
        assembledOnChannel: "telegram",
        getChannelContext: sessionFacts,
        shell: fakeToolShell({ channelContext: shellContext }),
      }),
    );
    await registry.executeTool("telegram_delete_message", {}, new AbortController().signal);
    expect(sessionFacts).toHaveBeenCalled();
    expect(shellContext).not.toHaveBeenCalled();
  });
});

describe("예약 등록의 사이트 영구 승인 — 조립 (PM-30, T-2162)", () => {
  const KEY = normalizeStoreSessionKey("project:daily:cli");
  const registrar = {
    addJob: () => ({ ok: true }) as const,
    updateJob: () => ({ ok: false, reason: "not-found" }) as const,
    holdOneShot: () => () => {},
    removeJob: () => ({ ok: true }) as const,
    listJobs: () => [],
  };

  function assemble(opts: { browser?: false; writeFails?: true } = {}) {
    const files = new Map<string, ProjectManifest>(
      ["daily", "news"].map((name) => [name, { name, createdAt: "2026-01-01", templateVersion: 1, agent: {} }]),
    );
    const manifests = {
      loadManifest: (name: string): ManifestParseResult => ({ ok: true, value: files.get(name)! }),
      updateManifest: (name: string, mutate: (m: ProjectManifest) => ProjectManifest) => {
        if (opts.writeFails) return { ok: false as const, reason: "disk full" };
        files.set(name, mutate(files.get(name)!));
        return { ok: true as const, manifest: files.get(name)! };
      },
    };
    const grants = new BrowserGrantStore({ manifests });
    const asked: ApprovalRequest[] = [];
    const registry = createToolRegistry(
      toolEnv({
        cron: {
          registrar,
          dryRun: {
            inspect: async () =>
              okDryRunReport({
                blockedTools: [{ tool: "browser_open", reasons: ["browser-site"] }],
                approvableSites: [{ site: "a.test", urls: ["https://a.test/"] }],
              }),
            checkRobots: noRobots,
          },
        },
        ...(opts.browser === false
          ? {}
          : {
              browser: {
                fleet: new BrowserFleet(fakeFleetDeps().deps),
                windows: new BrowserWindows(),
                grants,
                resolveHost: async () => [],
                stepsDir: (projectId: string) => `/nonexistent/browser-steps/${projectId}`,
              },
            }),
      }),
      fakeToolSession({
        key: KEY,
        getTrust: () => TRUSTS["live-owner"].trust,
        requestApproval: async (request) => {
          asked.push(request);
          return request.kind === "browser" ? "persistent" : "deny";
        },
      }),
    );
    const create = async () =>
      String(await registry.executeTool("cron_create", { when: "0 9 * * *", prompt: "매물" }, new AbortController().signal));
    const admin = combineGrantAdmins(
      new PathGrantStore({ notApplied: () => [], manifests }),
      grants,
      new WebGrantStore({ file: { read: () => [], update: () => true } }),
    );
    return { create, files, admin, siteWindows: () => asked.filter((request) => request.kind === "browser") };
  }

  it("PM-30 PM-26 J1 허용하면 그 프로젝트의 project.json 에 익명 창 승인이 남고, /grants 에 보이고 철회된다", async () => {
    const h = assemble();
    await h.create();
    expect(h.files.get("daily")?.browserGrants).toEqual([
      { site: "a.test", domain: false, window: "anonymous", grantedAt: expect.any(String), via: "cli" },
    ]);
    expect(h.files.get("news")?.browserGrants).toBeUndefined();
    const listed = h.admin.list(KEY);
    expect(listed).toEqual([expect.objectContaining({ kind: "browser", site: "a.test", window: "anonymous", scope: "persistent" })]);
    expect(h.admin.revoke(KEY, listed[0]!.n)).toMatchObject({ ok: true });
    expect(h.admin.list(KEY)).toEqual([]);
  });

  it("PM-30 J2 저장소가 쓰지 못하면 승인했다고 말하지 않는다", async () => {
    const out = await assemble({ writeFails: true }).create();
    expect(out.startsWith("✅")).toBe(true);
    expect(out).toContain("could not be saved");
    expect(out).not.toContain("the user just approved");
  });

  it("PM-30 J3 브라우저가 없는 환경에서는 묻지 않고 등록한다", async () => {
    const h = assemble({ browser: false });
    expect((await h.create()).startsWith("✅")).toBe(true);
    expect(h.siteWindows()).toHaveLength(0);
  });
});

describe("T-2231 picture_view 는 사진 보관소와 대화 기록이 둘 다 있을 때만 등록된다", () => {
  const listed = async (env: Parameters<typeof toolEnv>[0]) => names(createToolRegistry(toolEnv(env), fakeToolSession()));
  const turnPictures = { read: async () => undefined };
  const conversationRecords = async () => ({ entries: [], complete: true });

  it("PT4 하나만 있으면 없다", async () => {
    expect(await listed({ turnPictures })).not.toContain("picture_view");
    expect(await listed({ conversationRecords })).not.toContain("picture_view");
    expect(await listed({ turnPictures, conversationRecords })).toContain("picture_view");
  });

  it("PT5 자리는 tool_output 바로 뒤", async () => {
    const all = await listed({ turnPictures, conversationRecords });
    expect(all[all.indexOf("tool_output") + 1]).toBe("picture_view");
  });
});

describe("T-2409 received_file 은 파일 저장소와 대화 기록이 둘 다 있을 때만 등록된다", () => {
  it("AX1 하나만 있으면 없다", async () => {
    const listed = async (env: Parameters<typeof toolEnv>[0]) => names(createToolRegistry(toolEnv(env), fakeToolSession()));
    const receivedFiles = { find: async () => undefined, read: async () => undefined };
    const conversationRecords = async () => ({ entries: [], complete: true });
    expect(await listed({ receivedFiles })).not.toContain("received_file");
    expect(await listed({ conversationRecords })).not.toContain("received_file");
    expect(await listed({ receivedFiles, conversationRecords })).toContain("received_file");
  });
});
