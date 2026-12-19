/**
 * T-1760 — 조립된 gateway-core 의 `status` RPC 가 형식 때문에 읽기 전용인 파일을 부를 때마다 새로 읽어 싣는다.
 * `start.ts` 가 경로를 넘기는지는 e2e(`gateway-boot-config-corrupt` E2E-1)가 본다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataLayout, type DataLayout } from "../../../../src/core/config/data-layout.js";
import { assembleGatewayCore } from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

let dataDir: string;
let layout: DataLayout;
let logger: InMemoryStructuredLogger;

beforeEach(() => {
  dataDir = makeTempDir("newer-status-");
  layout = dataLayout(dataDir);
  logger = new InMemoryStructuredLogger();
});
afterEach(() => cleanupDir(dataDir));

const write = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};

/** `status` 가 닿는 만큼만 가짜인 조립 — `project-registry-notice-wiring.test.ts` 와 같은 방식이다. */
function statusReader(): () => Promise<Record<string, unknown>> {
  const noWriteErrors = { getWriteErrorCount: () => 0 };
  const deps = {
    env: { serviceManaged: false },
    logger,
    configPath: layout.configFile,
    dataLayoutPaths: layout,
    gatewayPidPath: "/nonexistent/gateway.pid",
    usageAggregator: {},
    locale: "ko",
    prompts: { projectKickoff: "" },
    runtime: { onEvent: vi.fn(), runStore: { activeRunCount: 0 }, commandLanes: { snapshot: () => [] } },
    sessionStore: { listSessions: () => [], getDiagnostics: () => ({ sessionCount: 0 }), ...noWriteErrors },
    projectStore: { registryUnreadable: () => false },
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

describe("status RPC 의 newerFormatFiles — 조립 (T-1760)", () => {
  it("T-1760 GC-1 설정이 맨 앞이고 세 종류가 모두 실리며, 항목에는 정한 칸만 있다", async () => {
    write(layout.configFile, { version: 2 });
    write(layout.projectState("a").cronFile, { version: 3, jobs: [] });
    write(layout.projectState("b").cronFile, { version: 2, jobs: [], futureTop: 1 });
    write(layout.projectState("c").cronFile, { version: 1, jobs: [] });
    write(layout.projectState("d").skillApprovalsFile, { $version: 2, s: { approvedAt: "x" } });
    expect((await statusReader()())["newerFormatFiles"]).toStrictEqual([
      { path: layout.configFile, kind: "version" },
      { path: layout.projectState("a").cronFile, kind: "version" },
      { path: layout.projectState("b").cronFile, kind: "fields" },
      { path: layout.projectState("c").cronFile, kind: "older" },
      { path: layout.projectState("d").skillApprovalsFile, kind: "version", consequence: "project_skills_off" },
    ]);
  });

  it("T-1760 GC-2 같은 Gateway 에서 바꾸면 실리고 되돌리면 없어진다 — 설정 파일도 상태 파일도", async () => {
    const cron = layout.projectState("p").cronFile;
    const good = (): void => {
      write(layout.configFile, { version: 1 });
      write(cron, { version: 2, jobs: [] });
    };
    good();
    const status = statusReader();
    expect(await status()).not.toHaveProperty("newerFormatFiles");
    write(layout.configFile, { version: 2 });
    expect((await status())["newerFormatFiles"]).toEqual([{ path: layout.configFile, kind: "version" }]);
    good();
    write(cron, { version: 3, jobs: [] });
    expect((await status())["newerFormatFiles"]).toEqual([{ path: cron, kind: "version" }]);
    good();
    expect(await status()).not.toHaveProperty("newerFormatFiles");
  });

  it("T-1760 GC-3 상태 폴더를 훑지 못해도 status 는 답하고, 설정 파일은 실리며 경고 로그가 남는다", async () => {
    write(layout.configFile, { version: 2 });
    // The folder is listed on every scan; a plain file in its place cannot be.
    write(layout.projectStatesDir, "not a folder");
    const result = await statusReader()();
    expect(result["ok"]).toBe(true);
    expect(typeof result["uptime"]).toBe("number");
    expect(result["newerFormatFiles"]).toEqual([{ path: layout.configFile, kind: "version" }]);
    expect(logger.snapshot().filter((e) => e.event === "persisted.newer_format.scan_failed")).toEqual([
      expect.objectContaining({ level: "warn" }),
    ]);
  });

  it.each([
    ["깨진 JSON", (): void => write(layout.configFile, "{ broken")],
    ["파일 없음", (): void => fs.rmSync(layout.configFile)],
  ])("T-1760 GC-4 설정 파일이 %s 이어도 status 는 답하고 상태 파일은 실린다", async (_name, breakConfig) => {
    const cron = layout.projectState("p").cronFile;
    write(layout.configFile, { version: 1 });
    write(cron, { version: 3, jobs: [] });
    const status = statusReader();
    breakConfig();
    const result = await status();
    expect(result["ok"]).toBe(true);
    expect(result["newerFormatFiles"]).toEqual([{ path: cron, kind: "version" }]);
  });
});
