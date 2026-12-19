/**
 * T-334 §5 W1 — 조립(`assembleGatewayCore`)이 소유자 명령 서비스에 넘기는 두 포트(`lastConversationAt`·`scheduledJobCount`)가
 * 그 프로젝트의 세션·예약만 센다. 서비스를 직접 만들면 조립의 배선(projectId 필터·cron 세션 제외)이 빠져도 통과하므로
 * 조립 함수를 거친다. 조립이 만지는 다른 부품은 생성 시점에 닿는 것만 가짜로 준다.
 */
import { describe, expect, it, vi } from "vitest";
import { assembleGatewayCore } from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { OwnerCommandCaller } from "../../../../src/contracts/commands/owner-commands.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";

const RPC: OwnerCommandCaller = { source: "gateway-connection" };

type Session = { key: string; updatedAt: string; projectId: string };

const SESSIONS: Session[] = [
  { projectId: "alpha", key: "project:alpha:cli:main", updatedAt: "2026-11-01T00:00:00.000Z" },
  // A scheduled run of alpha, newer than its conversation: not a conversation.
  { projectId: "alpha", key: "project:alpha:cron:daily", updatedAt: "2026-11-03T00:00:00.000Z" },
  // beta's conversation is the newest of all: counted for alpha only if the project filter is lost.
  { projectId: "beta", key: "project:beta:telegram:dm:1", updatedAt: "2026-11-04T00:00:00.000Z" },
];
const JOBS: Record<string, readonly unknown[]> = { alpha: [{ id: "a1" }, { id: "a2" }], beta: [{ id: "b1" }] };

function assemble() {
  const logger = new InMemoryStructuredLogger();
  const sessionStore = {
    listSessions: vi.fn((filter?: { projectId?: string }) =>
      SESSIONS.filter((s) => filter?.projectId === undefined || s.projectId === filter.projectId).map((s) => ({
        sessionId: s.key,
        key: s.key,
        createdAt: s.updatedAt,
        updatedAt: s.updatedAt,
        lastRunId: null,
        usage: {},
      })),
    ),
  };
  const cronScheduler = {
    jobSnapshotsFor: vi.fn((projectId: string) => JOBS[projectId] ?? []),
    setOnActivity: vi.fn(),
    stop: vi.fn(),
  };
  const projectStore = {
    listProjectNames: () => ({ ok: true, value: ["alpha", "beta"] }),
    resolveBinding: () => undefined,
    readProjectFile: () => undefined,
  };
  const deps = {
    env: { serviceManaged: false },
    logger,
    spongeConfig: {},
    gatewayPidPath: "/nonexistent/gateway.pid",
    // Paths the foundation hands the core: a folder that does not exist, as for the pid file above.
    dataLayoutPaths: dataLayout("/nonexistent/sponge-data"),
    configPath: "/nonexistent/sponge-data/config/sponge.config.json",
    usageAggregator: {},
    locale: "ko",
    prompts: { projectKickoff: "" },
    runtime: { onEvent: vi.fn(), runStore: { activeRunCount: 0 } },
    sessionStore,
    projectStore,
    missedInbox: {},
    skillDraftService: {},
    skillLoader: {},
    transcriptWriter: {},
    structureReviewService: {},
    channels: new Map(),
    cronScheduler,
    userCronJobs: () => 0,
    sessionExecutor: {},
    projectContextService: {},
    systemJobQueue: { status: () => [], inFlightCount: 0 },
    systemJobHistory: {},
    grantStore: {},
    bypassStore: {},
    shellManager: {},
    agentService: {},
    modelProfiles: [],
    fetchProfiles: undefined,
    profilesAccessor: {},
    exit: vi.fn(),
    recordOutOfBand: { recordInbox: vi.fn() },
    resources: [],
  };
  const cells = { gateway: { set: vi.fn() }, ownerCommands: { set: vi.fn() }, wsServer: { require: vi.fn() } };
  const core = assembleGatewayCore(deps as never, cells as never);
  return { core, sessionStore, cronScheduler };
}

describe("assembleGatewayCore — /project list 의 마지막 대화·예약 수 배선 (T-334)", () => {
  it("W1 alpha 예약 2·beta 1, 마지막 대화는 각자 세션 기준이고 cron 세션은 빠진다", () => {
    const { core, sessionStore, cronScheduler } = assemble();
    const listed = core.ownerCommands.listProjects(RPC, "cli:default");
    if (!listed.ok) throw new Error(listed.text);
    const byName = new Map(listed.summaries.map((s) => [s.name, s]));
    expect(byName.get("alpha")).toMatchObject({ scheduledJobs: 2, lastActiveAt: "2026-11-01T00:00:00.000Z" });
    expect(byName.get("beta")).toMatchObject({ scheduledJobs: 1, lastActiveAt: "2026-11-04T00:00:00.000Z" });
    expect(sessionStore.listSessions.mock.calls.map(([filter]) => filter?.projectId).sort()).toEqual(["alpha", "beta"]);
    expect(cronScheduler.jobSnapshotsFor.mock.calls.map(([id]) => id).sort()).toEqual(["alpha", "beta"]);
  });
});
