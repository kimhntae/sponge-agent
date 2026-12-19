/**
 * T-1520 — 조립(`assembleState`)된 프로젝트 store 가 못 읽은 projects.json 을 소유자 알림 객체로 보고한다.
 * 기동 전부터 깨져 있으면 조립 때 한 번 읽어 보류해 두었다가 채널 연결(`connect(notifyOwner)`) 때 한 번 나가고,
 * 실행 중 깨져도 같은 길로 한 번 나간다. 테스트가 store 를 직접 만들면 `state.ts` 의 주입이 빠져도 통과하므로 조립된 것을 쓴다.
 */
import { mkdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { assembleState } from "../../../../src/entrypoints/gateway/assembly/state.js";
import { assembleGatewayCore } from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";

const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
let dir: string;

beforeEach(async () => {
  dir = await makeTempDirAsync("sponge-registry-notice-");
  process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
  process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
  await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
});
afterEach(async () => {
  if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
  else process.env["SPONGE_DATA_DIR"] = saved.data;
  if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
  else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
  await cleanupDirAsync(dir);
});

function registryFile(): string {
  return dataLayout(path.join(dir, "data")).projectRegistryFile;
}

function writeRegistry(content: string): void {
  mkdirSync(path.dirname(registryFile()), { recursive: true });
  writeFileSync(registryFile(), content);
}

async function assemble() {
  const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
  const state = await assembleState({
    dataLayoutPaths: foundation.dataLayoutPaths,
    logger: foundation.logger,
    spongeConfig: foundation.spongeConfig,
    injectionScan: foundation.injectionScan,
    hookRegistry: foundation.hookRegistry,
    credentialMonitor: foundation.credentialMonitor,
    globalToolRules: foundation.globalToolRules,
    locale: "ko",
    // Only a run calls the runtime's profile closures; this test runs none.
    profilesAccessor: {} as never,
    installRoot: undefined,
  });
  const sent: string[] = [];
  return { state, sent, connect: () => state.projectRegistryNotice.connect((text) => void sent.push(text)) };
}

describe("projects.json 을 못 읽으면 소유자에게 알린다 — 조립 (T-1520)", () => {
  it("W1 기동 전부터 깨진 파일 — 연결 전 0회, 채널 연결 뒤 1회이고 문구에 파일 경로", async () => {
    writeRegistry("{ broken");
    const { sent, connect } = await assemble();
    expect(sent).toEqual([]);
    connect();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(registryFile());
  });

  it("W2 정상 파일로 기동하면 알림 없음", async () => {
    writeRegistry(JSON.stringify({ projects: {}, lastProject: {} }));
    const { sent, connect } = await assemble();
    connect();
    expect(sent).toEqual([]);
  });

  it("W3 실행 중 깨지면 같은 길로 한 번 — 목록을 두 번 읽어도 1회", async () => {
    writeRegistry(JSON.stringify({ projects: {}, lastProject: {} }));
    const { state, sent, connect } = await assemble();
    connect();
    writeRegistry("{ broken");
    expect(state.projectStore.listProjectNames().ok).toBe(false);
    expect(state.projectStore.listProjectNames().ok).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it("T-1566 W4 기동 전부터 열 수 없는 파일(자리에 폴더)도 조립이 끝나고 같은 길로 한 번 알린다", async () => {
    mkdirSync(registryFile(), { recursive: true });
    const { state, sent, connect } = await assemble();
    expect(sent).toEqual([]);
    connect();
    expect(state.projectStore.listProjectNames().ok).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(registryFile());
  });
});

/** 조립된 gateway-core 의 `status` RPC — store 는 조립된 것, 나머지 부품은 `status` 가 닿는 만큼만 가짜다. */
function statusReader(state: Awaited<ReturnType<typeof assemble>>["state"]): () => Promise<Record<string, unknown>> {
  const noWriteErrors = { getWriteErrorCount: () => 0 };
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
    runtime: {
      onEvent: vi.fn(),
      runStore: { activeRunCount: 0 },
      commandLanes: { snapshot: () => [] },
    },
    sessionStore: { listSessions: () => [], getDiagnostics: () => ({ sessionCount: 0 }), ...noWriteErrors },
    projectStore: state.projectStore,
    missedInbox: {},
    skillDraftService: {},
    skillLoader: {},
    transcriptWriter: noWriteErrors,
    profileStore: noWriteErrors,
    structureReviewService: {},
    channels: new Map(),
    cronScheduler: { jobSnapshotsFor: () => [], setOnActivity: vi.fn(), stop: vi.fn() },
    userCronJobs: () => 0,
    sessionExecutor: {},
    projectContextService: {},
    systemJobQueue: { status: () => [], inFlightCount: 0, wake: vi.fn() },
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
  const status = core.gateway.methodHandlers.get("status")!;
  return async () => (await status({}, { remoteTrusted: true })) as Record<string, unknown>;
}

describe("status RPC 의 projectRegistryUnreadable — 조립 (T-1566)", () => {
  it("열 수 없는 파일이면 true", async () => {
    mkdirSync(registryFile(), { recursive: true });
    const { state } = await assemble();
    expect((await statusReader(state)())["projectRegistryUnreadable"]).toBe(true);
  });

  it("정상이면 칸이 없고, 실행 중 열 수 없게 되면 true, 되돌리면 다시 없다", async () => {
    const good = JSON.stringify({ projects: {}, lastProject: {} });
    writeRegistry(good);
    const { state } = await assemble();
    const status = statusReader(state);
    expect(await status()).not.toHaveProperty("projectRegistryUnreadable");
    rmSync(registryFile());
    mkdirSync(registryFile());
    expect((await status())["projectRegistryUnreadable"]).toBe(true);
    rmdirSync(registryFile());
    writeRegistry(good);
    expect(await status()).not.toHaveProperty("projectRegistryUnreadable");
  });
});
