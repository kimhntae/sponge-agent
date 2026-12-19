/**
 * T-1257 §5 C16 — 조립이 잊은 세션의 실행기 정리를 잇는다: SessionEnd 가 끝난 이유를 실행기에 넘기고, 런타임의 run 종료
 * 이벤트가 `runEnded` 를 부르고, 실행기가 run store 로 끝나지 않은 run 을 본다. 실행기를 직접 만들면 이 배선이 빠져도
 * 통과하므로 조립 함수(`assembleGatewayCore`)와 조립 소스를 거친다. 조립이 생성 시점에 닿는 부품만 가짜로 준다.
 * 조립 소스를 글자로 읽는 케이스는 `test/tooling/entrypoints/gateway/assembly/session-forget-wiring.test.ts` 에 있다(T-1599).
 */
import { describe, expect, it, vi } from "vitest";
import { assembleGatewayCore } from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";

type Listener = (event: { stream: string; runId: string; sessionId: string; sessionKey: string; at: string; data: unknown }) => void;

function assemble() {
  const listeners: Listener[] = [];
  const sessionExecutor = { forgetSession: vi.fn(), runEnded: vi.fn() };
  const deps = {
    env: { serviceManaged: false },
    logger: new InMemoryStructuredLogger(),
    spongeConfig: {},
    gatewayPidPath: "/nonexistent/gateway.pid",
    // Paths the foundation hands the core: a folder that does not exist, as for the pid file above.
    dataLayoutPaths: dataLayout("/nonexistent/sponge-data"),
    configPath: "/nonexistent/sponge-data/config/sponge.config.json",
    usageAggregator: {},
    locale: "ko",
    prompts: { projectKickoff: "" },
    runtime: { onEvent: vi.fn((listener: Listener) => listeners.push(listener)), runStore: { activeRunCount: 0 } },
    sessionStore: { listSessions: () => [] },
    projectStore: { listProjectNames: () => ({ ok: true, value: [] }), resolveBinding: () => undefined, readProjectFile: () => undefined },
    missedInbox: {},
    skillDraftService: {},
    skillLoader: {},
    transcriptWriter: {},
    structureReviewService: {},
    channels: new Map(),
    cronScheduler: { jobSnapshotsFor: () => [], setOnActivity: vi.fn(), stop: vi.fn() },
    userCronJobs: () => 0,
    sessionExecutor,
    projectContextService: {},
    systemJobQueue: { status: () => [], inFlightCount: 0, wake: vi.fn() },
    systemJobHistory: {},
    grantStore: { clearSession: vi.fn() },
    bypassStore: { clearSession: vi.fn() },
    shellManager: { release: vi.fn(async () => undefined) },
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
  const emit = (stream: string, sessionKey: string): void => {
    for (const listener of listeners) listener({ stream, runId: "r1", sessionId: "s1", sessionKey, at: "", data: {} });
  };
  return { core, sessionExecutor, emit };
}

describe("잊은 세션 정리 배선 (T-1257)", () => {
  it("C16 SessionEnd 가 끝난 이유를 그대로 실행기 forgetSession 에 넘긴다", async () => {
    const { core, sessionExecutor } = assemble();
    const key = normalizeStoreSessionKey("project:alpha:cli:main");
    for (const reason of ["reset", "delete", "project-removed", "job-removed"] as const) {
      await core.sessionEnd(key, reason);
      expect(sessionExecutor.forgetSession).toHaveBeenLastCalledWith(key, reason);
    }
  });

  it("C16 run 종료 이벤트(완료·실패·중단)마다 그 키로 runEnded 를 부르고, 다른 이벤트에는 부르지 않는다", () => {
    const { sessionExecutor, emit } = assemble();
    const key = "project:alpha:cli:main";
    emit("run.started", key);
    emit("lifecycle", key);
    expect(sessionExecutor.runEnded).not.toHaveBeenCalled();
    for (const stream of ["run.completed", "run.failed", "run.aborted"]) emit(stream, key);
    expect(sessionExecutor.runEnded.mock.calls).toEqual([0, 1, 2].map(() => [normalizeStoreSessionKey(key)]));
  });

  // C16's run-store half reads the gateway sources as text: test/tooling/entrypoints/gateway/assembly/session-forget-wiring.test.ts.
});
