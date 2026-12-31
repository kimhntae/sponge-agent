/**
 * T-1824 — 상태 알림 등록 한 곳(`assembly/status-notices.ts`)의 조립.
 * 등록한 id 마다 그 조건을 일으키면 `status` 의 notices 에 정확히 하나가 나오고, 쓰기 실패는 저장소마다 첫 실패에 소유자에게
 * 한 번 알린다. 조립된 저장소가 등록판의 카운터를 받았는지, 사용자 데이터 손상이 판에 남는지도 본다.
 */
import fs from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STATUS_NOTICE_ID, type StatusNoticeId } from "../../../../src/contracts/gateway/status-notices.js";
import type { UserStoreProblem } from "../../../../src/contracts/projects/user-store-problem.js";
import { dataLayout, type DataLayout } from "../../../../src/core/config/data-layout.js";
import { assembleGatewayCore } from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { assembleState } from "../../../../src/entrypoints/gateway/assembly/state.js";
import {
  assembleStatusNotices,
  type StatusNotices,
} from "../../../../src/entrypoints/gateway/assembly/status-notices.js";
import { gatewayText, userStoreDamageLine } from "../../../../src/entrypoints/gateway/gateway-text.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { WriteFailureCount } from "../../../../src/platform/observability/write-failure-count.js";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import type { SecretHealth } from "../../../../src/platform/secrets/stored-secrets.js";
import { cleanupDir, cleanupDirAsync, makeTempDir, makeTempDirAsync } from "../../../helpers/temp-dir.js";

const DAMAGE: UserStoreProblem = { store: "conversationList", kind: "corrupt", projectId: "alpha", path: "/d/conv.json.corrupt-1" };

describe("상태 알림 등록 — assembleStatusNotices (T-1824)", () => {
  let dataDir: string;
  let layout: DataLayout;
  beforeEach(() => {
    dataDir = makeTempDir("status-notices-");
    layout = dataLayout(dataDir);
  });
  afterEach(() => cleanupDir(dataDir));

  function build(registryUnreadable = false) {
    const logWriteFailures = new WriteFailureCount();
    const notices = assembleStatusNotices({
      logger: new InMemoryStructuredLogger(),
      locale: "ko",
      dataLayoutPaths: layout,
      configPath: layout.configFile,
      logWriteFailures,
    });
    let unreadable = registryUnreadable;
    let buildUnreadable = false;
    const secretHealth = new Map<string, SecretHealth>();
    let secretListReadable = true;
    notices.register({
      registryUnreadable: () => unreadable,
      buildIdentityUnreadable: () => buildUnreadable,
      storedSecrets: { lastHealth: () => ({ listReadable: secretListReadable, names: secretHealth }) },
    });
    return {
      notices,
      logWriteFailures,
      secretHealth,
      setSecretListUnreadable: () => (secretListReadable = false),
      setUnreadable: (v: boolean) => (unreadable = v),
      setBuildUnreadable: (v: boolean) => (buildUnreadable = v),
    };
  }

  const writeConfigKey = (): void => {
    fs.mkdirSync(path.dirname(layout.configFile), { recursive: true });
    fs.writeFileSync(layout.configFile, JSON.stringify({ providers: { anthropic: { apiKey: "FAKE-SECRET-old" } } }));
  };

  type Built = ReturnType<typeof build>;
  /** How to make each registered notice appear. A new id without a row here fails SN-A1. */
  const CONDITIONS: Record<StatusNoticeId, (b: Built) => void> = {
    projectRegistry: (b) => b.setUnreadable(true),
    buildIdentity: (b) => b.setBuildUnreadable(true),
    newerFormat: () => {
      const file = layout.projectState("a").cronFile;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ version: 99, jobs: [] }));
    },
    secretsUnreadable: (b) => b.secretHealth.set("provider.anthropic", "unreadable"),
    secretsMissing: (b) => b.secretHealth.set("provider.anthropic", "missing"),
    secretsConfigUnused: (b) => {
      b.secretHealth.set("provider.anthropic", "found");
      writeConfigKey();
    },
    gatewayLog: (b) => b.logWriteFailures.record(),
    transcript: (b) => b.notices.writeFailures.transcript.record(),
    sessionStore: (b) => b.notices.writeFailures.sessionStore.record(),
    profileStore: (b) => b.notices.writeFailures.profileStore.record(),
    cronLastRun: (b) => b.notices.writeFailures.cronLastRun.record(),
    systemJobState: (b) => b.notices.writeFailures.systemJobState.record(),
    missedInbox: (b) => b.notices.writeFailures.missedInbox.record(),
    userStoreDamage: (b) => b.notices.reportUserStoreDamage(DAMAGE),
    cronStore: (b) => b.notices.reportCronStoreProblem("⚠️ [mail] 예약 파일을 읽을 수 없어"),
  };

  it("SN-A1 등록한 id 마다 그 조건을 일으키면 notices 에 그 id 가 정확히 하나 나온다", async () => {
    for (const id of Object.values(STATUS_NOTICE_ID)) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.mkdirSync(dataDir, { recursive: true });
      const b = build();
      CONDITIONS[id](b);
      const current = await b.notices.board.current();
      expect(current.map((n) => n.id), id).toEqual([id]);
      expect(current[0]!.text.length, id).toBeGreaterThan(0);
    }
  });

  it("T-2430 H10·H11·Q6·Q7 비밀 값 알림 셋은 문구가 다르고 이름만 말하며, 풀리면 사라진다", async () => {
    const b = build();
    const texts = async () => (await b.notices.board.current()).map((n) => n.text);
    b.secretHealth.set("provider.anthropic", "unreadable");
    writeConfigKey();
    // 못 읽어 설정의 옛 값을 쓰는 중이다 — "쓰이지 않는 평문 키"가 아니다.
    const [locked, ...rest] = await texts();
    expect(rest).toEqual([]);
    expect(locked).toMatch(/provider\.anthropic.*sponge secret list/s);
    b.secretHealth.set("provider.anthropic", "missing");
    const [missing] = await texts();
    expect(missing).toMatch(/비어 있는.*provider\.anthropic.*sponge secret set/s);
    b.secretHealth.set("provider.anthropic", "found");
    const [unused] = await texts();
    expect(unused).toContain(layout.configFile);
    expect([locked, missing, unused].join()).not.toContain("FAKE-SECRET-old");
    fs.writeFileSync(layout.configFile, "{}");
    expect(await texts()).toEqual([]);
    b.setSecretListUnreadable();
    expect(await texts()).toEqual([expect.stringContaining(layout.secretListFile)]);
  });

  it("SN-A2 아무 문제 없는 기동에서는 notices 가 없다", async () => {
    expect(await build().notices.board.current()).toEqual([]);
  });

  it("SN-A3 쓰기 실패 일곱 저장소는 각각 첫 실패에 소유자 알림 한 번, 두 번째 실패에는 더 보내지 않는다", () => {
    const b = build();
    const send = vi.fn();
    b.notices.board.connect(send);
    const counters = [b.logWriteFailures, ...Object.values(b.notices.writeFailures)];
    expect(counters).toHaveLength(7);
    for (const counter of counters) {
      counter.record();
      counter.record();
    }
    expect(send).toHaveBeenCalledTimes(7);
    expect(new Set(send.mock.calls.map((c) => c[0])).size).toBe(7);
    for (const [text] of send.mock.calls) expect(text).toContain(layout.gatewayLogFile);
  });

  it("SN-A4 사용자 데이터 손상은 소유자 알림과 같은 문장을 '알린 문제'로 감싸 남긴다", async () => {
    const b = build();
    b.notices.reportUserStoreDamage(DAMAGE);
    const [notice] = await b.notices.board.current();
    expect(notice).toEqual({
      id: STATUS_NOTICE_ID.userStoreDamage,
      text: gatewayText("ko").statusNotices.reported(userStoreDamageLine("ko", DAMAGE)),
    });
  });

  it("SN-A5 T-1910 빌드 식별을 못 읽은 Gateway 는 그 사실과 원인(보호 폴더의 .git)·로그 경로를 한 줄로 알린다", async () => {
    const b = build();
    b.setBuildUnreadable(true);
    const [notice] = await b.notices.board.current();
    expect(notice?.id).toBe(STATUS_NOTICE_ID.buildIdentity);
    expect(notice?.text).toContain(".git");
    expect(notice?.text).toContain(layout.gatewayLogFile);
    expect(notice?.text.trim().split("\n")).toHaveLength(1);
  });

  it("SN-A4b 표시 순서는 멈춘 것(목록·형식) → 쓰기 실패 → 알린 문제다", async () => {
    const b = build(true);
    b.notices.reportCronStoreProblem("예약 문제");
    b.notices.writeFailures.missedInbox.record();
    b.logWriteFailures.record();
    expect((await b.notices.board.current()).map((n) => n.id)).toEqual([
      STATUS_NOTICE_ID.projectRegistry,
      STATUS_NOTICE_ID.gatewayLog,
      STATUS_NOTICE_ID.missedInbox,
      STATUS_NOTICE_ID.cronStore,
    ]);
  });
});

describe("상태 알림 등록 — 조립된 저장소와 status RPC (T-1824)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-status-notices-");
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

  async function assemble(): Promise<{ state: Awaited<ReturnType<typeof assembleState>>; statusNotices: StatusNotices }> {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    const statusNotices = assembleStatusNotices({
      logger: foundation.logger,
      locale: "ko",
      dataLayoutPaths: foundation.dataLayoutPaths,
      configPath: foundation.configPath,
      logWriteFailures: undefined,
    });
    const state = await assembleState(
      {
        dataLayoutPaths: foundation.dataLayoutPaths,
        logger: foundation.logger,
        spongeConfig: foundation.spongeConfig,
        injectionScan: foundation.injectionScan,
        hookRegistry: foundation.hookRegistry,
        credentialMonitor: foundation.credentialMonitor,
        globalToolRules: foundation.globalToolRules,
        locale: "ko",
        profilesAccessor: {} as never,
        installRoot: undefined,
      },
      statusNotices,
    );
    statusNotices.register({ registryUnreadable: () => state.projectStore.registryUnreadable() });
    return { state, statusNotices };
  }

  it("SN-A5 조립된 저장소 넷이 등록판의 카운터로 센다 — 같은 수를 읽는다", async () => {
    const { state, statusNotices } = await assemble();
    statusNotices.writeFailures.transcript.record();
    statusNotices.writeFailures.sessionStore.record();
    statusNotices.writeFailures.profileStore.record();
    statusNotices.writeFailures.missedInbox.record();
    expect(state.transcriptWriter.getWriteErrorCount()).toBe(1);
    expect(state.sessionStore.getWriteErrorCount()).toBe(1);
    expect(state.profileStore.getWriteErrorCount()).toBe(1);
    expect(state.missedInbox.getWriteErrorCount()).toBe(1);
  });

  it("SN-A6 조립된 대화 목록이 깨져 있으면 소유자 알림 경로와 함께 등록판에도 그 문장이 남는다", async () => {
    const { state, statusNotices } = await assemble();
    expect(state.projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    const file = dataLayout(process.env["SPONGE_DATA_DIR"]!).projectState("alpha").conversationListFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    state.sessionStore.getOrCreateSession("project:alpha:cli:main");
    await state.sessionStore.settleAll();
    await vi.waitFor(async () => {
      const current = await statusNotices.board.current();
      expect(current.filter((n) => n.id === STATUS_NOTICE_ID.userStoreDamage)).toHaveLength(1);
    });
    const [damage] = (await statusNotices.board.current()).filter((n) => n.id === STATUS_NOTICE_ID.userStoreDamage);
    expect(damage!.text).toContain(`${file}.corrupt-`);
  });

  it("SN-A7 조립된 gateway-core 의 status 가 등록판의 notices 를 싣고, 옛 칸도 같은 수로 싣는다", async () => {
    const { state, statusNotices } = await assemble();
    statusNotices.writeFailures.sessionStore.record();
    const deps = {
      env: { serviceManaged: false },
      logger: new InMemoryStructuredLogger(),
      configPath: getDefaultConfigPath(),
      dataLayoutPaths: dataLayout(process.env["SPONGE_DATA_DIR"]!),
      gatewayPidPath: "/nonexistent/gateway.pid",
      usageAggregator: {},
      locale: "ko",
      prompts: { projectKickoff: "" },
      runtime: { onEvent: vi.fn(), runStore: { activeRunCount: 0 }, commandLanes: { snapshot: () => [] } },
      sessionStore: state.sessionStore,
      projectStore: { registryUnreadable: () => false },
      missedInbox: {},
      skillDraftService: {},
      skillLoader: {},
      transcriptWriter: state.transcriptWriter,
      profileStore: state.profileStore,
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
      statusNotices,
    };
    const cells = { gateway: { set: vi.fn() }, ownerCommands: { set: vi.fn() }, wsServer: { require: vi.fn() } };
    const core = assembleGatewayCore(deps as never, cells as never);
    const status = core.gateway.methodHandlers.get("status")!;
    const result = (await status({}, { remoteTrusted: true })) as Record<string, unknown>;
    expect(result["sessionStoreWriteErrors"]).toBe(1);
    expect(result["notices"]).toEqual([
      {
        id: STATUS_NOTICE_ID.sessionStore,
        text: gatewayText("ko").statusNotices.writeErrors.sessionStore(1, dataLayout(process.env["SPONGE_DATA_DIR"]!).gatewayLogFile),
      },
    ]);
  });
});
