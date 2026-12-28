/**
 * T-1878 — 조립된 gateway-core 의 세션 끝이 claudecode 세션 끝 허브에 그 키를 넘기고, 종료 자원이 허브의 endAll 을 부른다.
 * `start.ts` 가 자원 목록에 이 자원을 넣는지는 실제 Gateway 를 띄우는 TC-CC-25 가 본다.
 */
import { describe, expect, it, vi } from "vitest";
import {
  CLAUDECODE_SESSIONS_DISPOSE_TIMEOUT_MS,
  assembleGatewayCore,
  claudeCodeSessionsShutdownResource,
} from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { disposeResources } from "../../../../src/entrypoints/gateway/shutdown.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { SHUTDOWN_DEADLINE_MS } from "../../../../src/core/gateway/shutdown-deadline.js";
import { ClaudeCodeSessionEnds } from "../../../../src/adapters/providers/claudecode/session-ends.js";

const KEY = normalizeStoreSessionKey("project:news:cli:main");

/** 세션 끝이 닿는 만큼만 가짜인 조립 — `newer-format-status-wiring.test.ts` 와 같은 방식이다. */
function core(claudeCodeSessions: { endSession: (key: string) => Promise<void> }) {
  const noWriteErrors = { getWriteErrorCount: () => 0 };
  const deps = {
    env: { serviceManaged: false },
    logger: new InMemoryStructuredLogger(),
    configPath: "/nonexistent/config.json",
    dataLayoutPaths: {},
    gatewayPidPath: "/nonexistent/gateway.pid",
    usageAggregator: {},
    locale: "ko",
    prompts: { projectKickoff: "" },
    runtime: { onEvent: vi.fn(), runStore: { activeRunCount: 0 }, commandLanes: { snapshot: () => [] } },
    sessionStore: { listSessions: () => [], getDiagnostics: () => ({ sessionCount: 0 }), ...noWriteErrors },
    projectStore: { registryUnreadable: () => false },
    skillDraftService: {},
    skillLoader: {},
    transcriptWriter: noWriteErrors,
    profileStore: noWriteErrors,
    structureReviewService: {},
    channels: new Map(),
    cronScheduler: { jobSnapshotsFor: () => [], setOnActivity: vi.fn(), stop: vi.fn() },
    userCronJobs: () => 0,
    sessionExecutor: { forgetSession: vi.fn() },
    projectContextService: {},
    systemJobQueue: { status: () => [], inFlightCount: 0, wake: vi.fn() },
    systemJobHistory: {},
    grantAdmin: { clearSession: vi.fn() },
    bypassStore: { clearSession: vi.fn() },
    shellManager: { release: vi.fn(async () => undefined) },
    agentService: {},
    modelProfiles: [],
    fetchProfiles: undefined,
    profilesAccessor: {},
    exit: vi.fn(),
    recordOutOfBand: { recordInbox: vi.fn() },
    resources: [],
    claudeCodeSessions,
  };
  const cells = { gateway: { set: vi.fn() }, ownerCommands: { set: vi.fn() }, wsServer: { require: vi.fn() } };
  return assembleGatewayCore(deps as never, cells as never);
}

describe("gateway-core 세션 끝 → claudecode 세션 끝 허브 (T-1878)", () => {
  it.each(["reset", "delete", "project-removed", "job-removed"] as const)(
    "C16 세션 끝(%s)이 허브의 endSession 을 그 키로 한 번 부른다",
    async (reason) => {
      const endSession = vi.fn(async () => undefined);
      const { sessionEnd } = core({ endSession });
      await sessionEnd(KEY, reason);
      expect(endSession).toHaveBeenCalledTimes(1);
      expect(endSession).toHaveBeenCalledWith(KEY);
    },
  );
});

describe("claudecode-sessions 종료 자원 (T-1878)", () => {
  it("C17 이름·상한 2초, dispose 한 번에 endAll 한 번, 두 번 불러도 무해", async () => {
    const hub = new ClaudeCodeSessionEnds();
    const endAll = vi.fn(async () => undefined);
    const endAllNow = vi.fn();
    hub.register({ endSession: async () => undefined, endAll, endAllNow });
    const resource = claudeCodeSessionsShutdownResource(hub);
    expect(resource.name).toBe("claudecode-sessions");
    expect(resource.timeoutMs).toBe(CLAUDECODE_SESSIONS_DISPOSE_TIMEOUT_MS);
    expect(CLAUDECODE_SESSIONS_DISPOSE_TIMEOUT_MS).toBe(2_000);
    await resource.dispose();
    expect(endAll).toHaveBeenCalledTimes(1);
    await expect(resource.dispose()).resolves.toBeUndefined();
    await disposeResources([resource], new InMemoryStructuredLogger(), { timeoutMs: 1_000 });
    expect(endAllNow).not.toHaveBeenCalled();
  });

  it("C18 끝나지 않는 endAll 도 종료 자원 상한(2초)에서 놓아 주고, 그때 endAllNow 를 한 번 부른다 (T-2276)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const logger = new InMemoryStructuredLogger();
      const hub = new ClaudeCodeSessionEnds();
      const endAllNow = vi.fn();
      hub.register({ endSession: async () => undefined, endAll: () => new Promise<void>(() => undefined), endAllNow });
      const resource = claudeCodeSessionsShutdownResource(hub);
      let done = false;
      const disposing = disposeResources([resource], logger, { timeoutMs: 1_000 }).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(1_900);
      expect(done).toBe(false);
      expect(endAllNow).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      await disposing;
      expect(done).toBe(true);
      expect(CLAUDECODE_SESSIONS_DISPOSE_TIMEOUT_MS).toBeLessThan(SHUTDOWN_DEADLINE_MS);
      expect(endAllNow).toHaveBeenCalledTimes(1);
      const named = (event: string) => logger.snapshot().filter((e) => e.event === event);
      expect(named("gateway.resource.dispose.forced")).toEqual([expect.objectContaining({ name: "claudecode-sessions" })]);
      expect(named("gateway.resource.dispose.timeout")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
