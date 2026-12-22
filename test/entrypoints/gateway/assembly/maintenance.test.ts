/**
 * 유지보수 조립 — 증류와 구조 점검이 시스템 작업 큐의 두 작업으로 등록되고, 알림과 따라잡기가 부팅·작업을 막지 않는다
 * (명세 WM-04, run 20261014_project-structure-review §5 Q1·Q2·Q3·Q6 → 2026-10-25 시스템 작업 큐 T-172).
 * T-1227: 소유자 알림은 배달 함수의 `owner` 주소 한 번이다. 여기서는 실제 배달(`createOutOfBandDelivery`)에 가짜 표면 —
 * 열린 CLI 창 수(`pushToProject`)와 Telegram 소유자 채팅(`notifyOwnerInConversation`) — 과 실제 보관함을 붙여 본다.
 */
import { SkeletonNames } from "../../../../src/app/projects/skeleton-names.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { SystemJobQueue, type SystemJobFailureAlert } from "../../../../src/app/system-jobs/queue.js";
import { assembleMaintenance } from "../../../../src/entrypoints/gateway/assembly/maintenance.js";
import { assembleSystemJobQueue, type SystemJobsAssembly } from "../../../../src/entrypoints/gateway/assembly/system-jobs.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { createOutOfBandDelivery } from "../../../../src/entrypoints/gateway/assembly/out-of-band.js";
import type { DeliveryOutcome, NoticeDelivery } from "../../../../src/contracts/cron/delivery.js";
import type { ChannelAdapter } from "../../../../src/contracts/channels/adapter.js";
import { MissedInbox } from "../../../../src/platform/projects/missed-inbox.js";
import { PersonalLayerWriter } from "../../../../src/platform/projects/personal-layer-writer.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { loadPromptTemplates } from "../../../../src/platform/prompts/loader.js";
import { StructureReviewStore } from "../../../../src/platform/projects/structure-review-store.js";
import { snapshotTree } from "../../../helpers/home-tree.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { structureMdWith } from "../../../helpers/structure-table.js";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";

const PROMPTS = fileURLToPath(new URL("../../../../prompts", import.meta.url));
const OLD = (Date.now() - 200 * 24 * 60 * 60 * 1000) / 1000;
const PLAN = JSON.stringify({ ops: [{ kind: "archive", path: "docs/old.md", reason: "오래됨" }] });

let dataDir: string;
let logger: InMemoryStructuredLogger;
let projectStore: ProjectStore;
let reviewStore: StructureReviewStore;
let queues: SystemJobsAssembly[];

function seed(): string {
  expect(projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
  const home = projectStore.projectDir("alpha");
  fs.mkdirSync(path.join(home, "docs"), { recursive: true });
  fs.writeFileSync(path.join(home, "STRUCTURE.md"), structureMdWith(["docs"]));
  fs.writeFileSync(path.join(home, "docs", "old.md"), "OLD");
  fs.utimesSync(path.join(home, "docs", "old.md"), OLD, OLD);
  return home;
}

/** The real queue, with no run in progress and no gateway to recheck. */
function makeSystemJobs(execute: unknown): SystemJobsAssembly {
  const assembly = assembleSystemJobQueue(
    {
      logger,
      dataLayoutPaths: dataLayout(dataDir),
      runtime: { runStore: { activeSessionKeys: () => [], activeRunCount: 0 } },
      projectStore,
      router: { execute },
    } as never,
    { gateway: { get: () => undefined } } as never,
  );
  queues.push(assembly);
  return assembly;
}

type OwnerChat = (text: string, projectId?: string) => Promise<string | undefined>;
type PushToProject = (projectId: string, event: string, payload: { sessionKey: string; text: string }) => number;

/**
 * The owner surfaces of the real notice delivery (T-1227): `ownerChat` is Telegram's owner chat (default: no owner
 * set, so it takes nothing), `cliWindows` how many CLI windows of the project are open (default none).
 */
function makeDelivery(opts: { ownerChat?: OwnerChat; cliWindows?: number; pushToProject?: PushToProject }) {
  const missedInbox = new MissedInbox({
    projectDir: (id) => projectStore.projectDir(id),
    inboxFile: (id) => projectStore.missedInboxFile(id),
    takenFile: (id) => projectStore.missedInboxTakenFile(id),
    logger,
  });
  const ownerChat = vi.fn<OwnerChat>(opts.ownerChat ?? (async () => undefined));
  const pushToProject = vi.fn<PushToProject>(opts.pushToProject ?? (() => opts.cliWindows ?? 0));
  const telegram: ChannelAdapter = {
    start: async () => undefined,
    stop: async () => undefined,
    sendText: async () => undefined,
    sendTyping: async () => undefined,
    notifyOwnerInConversation: ownerChat,
  };
  const delivery = createOutOfBandDelivery(
    { logger, locale: "ko", projectStore, missedInbox, channels: new Map([["telegram", telegram]]) },
    { gateway: { get: () => ({ pushToProject }) } } as unknown as Parameters<typeof createOutOfBandDelivery>[1],
  );
  const outcomes: DeliveryOutcome[] = [];
  const deliverNotice = vi.fn<NoticeDelivery>(async (notice) => {
    const outcome = await delivery(notice);
    outcomes.push(outcome);
    return outcome;
  });
  return { missedInbox, ownerChat, pushToProject, deliverNotice, outcomes };
}

function assemble(overrides: Record<string, unknown> & { ownerChat?: OwnerChat; cliWindows?: number; pushToProject?: PushToProject } = {}) {
  const execute = (overrides["execute"] as undefined | ReturnType<typeof vi.fn>) ?? vi.fn(async () => ({ assistantText: PLAN }));
  const systemJobs = makeSystemJobs(execute);
  const { ownerChat: ownerChatOpt, cliWindows, pushToProject: pushOpt, ...rest } = overrides;
  const surfaces = makeDelivery({
    ...(ownerChatOpt ? { ownerChat: ownerChatOpt } : {}),
    ...(cliWindows !== undefined ? { cliWindows } : {}),
    ...(pushOpt ? { pushToProject: pushOpt } : {}),
  });
  const deps = {
    logger,
    spongeConfig: {},
    locale: "ko" as const,
    projectStore,
    personalLayerWriter: new PersonalLayerWriter(projectStore),
    structureReviewStore: reviewStore,
    skeletonNames: new SkeletonNames({ manifests: projectStore }),
    prompts: loadPromptTemplates(PROMPTS),
    deliverNotice: surfaces.deliverNotice,
    router: { execute } as never,
    systemJobQueue: systemJobs.systemJobQueue,
    systemJobHandles: systemJobs.systemJobHandles,
    retentionDeps: systemJobs.retentionDeps,
    resolveDefaultModel: async () => ({ provider: "anthropic", model: "claude-test" }),
    outputLanguage: { forOwner: vi.fn(() => "OWNER_LANG_MARK") },
    recordOutOfBand: { record: vi.fn(), recordInbox: vi.fn() },
    ...rest,
  };
  assembleMaintenance(deps as unknown as Parameters<typeof assembleMaintenance>[0]);
  return { deps, execute, systemJobs, ...surfaces };
}
const events = (name: string) => logger.snapshot().filter((entry) => entry.event === name);

beforeEach(() => {
  dataDir = makeTempDir("sponge-maint-assembly-");
  logger = new InMemoryStructuredLogger();
  projectStore = new ProjectStore({ dataDir });
  reviewStore = new StructureReviewStore({ layoutOf: (id) => dataLayout(dataDir).projectStructureReview(id) });
  queues = [];
});
afterEach(() => {
  for (const q of queues) q.systemJobQueue.stop();
  cleanupDir(dataDir);
});

describe("assembleMaintenance — 구조 점검 배선", () => {
  it("Q2 / T-1227 MT-3 알림의 두 표면이 모두 던져도 작업은 끝나고 제안은 저장돼 있으며, 알림은 보관함에 1건(notice)", async () => {
    const home = seed();
    const before = snapshotTree(home);
    const h = assemble({
      ownerChat: async () => {
        throw new Error("telegram not configured");
      },
      pushToProject: () => {
        throw new Error("socket closed");
      },
    });
    // 기록이 없는 프로젝트라 시작 즉시 한 번 돈다(놓친 회차) — 구조 점검이 끝날 때까지 기다린다.
    await vi.waitFor(() => expect(events("system_jobs.run.completed").some((e) => e["job"] === "structure-review")).toBe(true));
    await vi.waitFor(() => expect(h.outcomes).toHaveLength(1));
    expect(reviewStore.readProposal("alpha")?.ops).toHaveLength(1);
    expect(h.ownerChat).toHaveBeenCalledTimes(1);
    expect(h.pushToProject).toHaveBeenCalledTimes(1);
    expect(h.outcomes).toEqual([{ status: "held" }]);
    expect(h.missedInbox.take("alpha")?.items).toEqual([
      expect.objectContaining({ kind: "notice", sessionKey: "project:alpha:cli:main", text: "🧹 alpha 구조 정리 제안 1건 — /structure 로 확인하세요" }),
    ]);
    // Kept, not lost: the failure log is only for a line that could be kept nowhere.
    expect(events("project.structure_review.notify_failed")).toEqual([]);
    expect(h.deps.recordOutOfBand.record).not.toHaveBeenCalled();
    expect(snapshotTree(home)).toEqual(before);
  });

  it("AS-1 조립된 구조 점검은 소유자용 결과물 언어(forOwner)로 지시문을 채운다", async () => {
    seed();
    const { deps, execute } = assemble();
    await vi.waitFor(() => expect(events("project.structure_review.proposed").length).toBeGreaterThan(0));
    const messages = execute.mock.calls.map((call) => (call as unknown as [{ turn: string }])[0].turn);
    expect(messages.some((message) => message.includes('Write every "reason" and "purpose" in OWNER_LANG_MARK,'))).toBe(true);
    expect(deps.outputLanguage.forOwner).toHaveBeenCalled();
  });

  it("Q2 / T-235 N7 알림은 소유자 Telegram 과 그 프로젝트의 CLI 세션으로 한 줄씩 간다 — 알림(notice) 종류의 owner 주소 한 번 (T-1227)", async () => {
    seed();
    const line = "🧹 alpha 구조 정리 제안 1건 — /structure 로 확인하세요";
    const h = assemble({ cliWindows: 1 });
    await vi.waitFor(() => expect(h.ownerChat).toHaveBeenCalledTimes(1));
    expect(h.deliverNotice).toHaveBeenCalledExactlyOnceWith({ address: { kind: "owner", projectId: "alpha" }, text: line, kind: "notice" });
    expect(h.ownerChat).toHaveBeenCalledWith(line, "alpha");
    expect(h.pushToProject).toHaveBeenCalledExactlyOnceWith("alpha", "cronResult", { sessionKey: "project:alpha:cli:main", text: line });
  });

  it("Q3 따라잡기 중 모델이 답하지 않아도 조립은 바로 끝나고 두 작업이 큐에 등록돼 있다", () => {
    seed();
    const started = Date.now();
    const { systemJobs } = assemble({ execute: vi.fn(() => new Promise(() => undefined)) });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(events("system_jobs.started")).toEqual([
      expect.objectContaining({ jobs: ["distill", "structure-review", "daily-summary", "state-retention"] }),
    ]);
    expect(systemJobs.systemJobHandles.distill?.job.timeoutMs).toBe(600_000);
  });

  it("Q1' 구조 점검 프롬프트 파일이 없거나 자리표시가 빠지면 로더가 던진다 — Gateway 가 뜨지 않는다 (D6)", () => {
    const dir = makeTempDir("sponge-prompts-");
    try {
      for (const name of fs.readdirSync(PROMPTS)) fs.copyFileSync(path.join(PROMPTS, name), path.join(dir, name));
      fs.rmSync(path.join(dir, "structure-review.md"));
      expect(() => loadPromptTemplates(dir)).toThrow(path.join(dir, "structure-review.md"));
      fs.writeFileSync(path.join(dir, "structure-review.md"), "<!-- c -->\n\nno placeholders here");
      expect(() => loadPromptTemplates(dir)).toThrow(/structure-review\.md — \{\{facts\}\}/);
      expect(() => loadPromptTemplates(PROMPTS)).not.toThrow();
    } finally {
      cleanupDir(dir);
    }
  });

  it("Q6 모델이 없는 Gateway 에서는 점검을 건너뛰고 그 사실을 남긴다 — 큐는 그래도 돈다", () => {
    seed();
    const { systemJobs } = assemble({ resolveDefaultModel: undefined });
    expect(systemJobs.systemJobHandles.distill).toBeUndefined();
    expect(events("project.structure_review.unavailable")).toEqual([
      expect.objectContaining({ reason: "no_provider" }),
    ]);
    expect(events("system_jobs.model_jobs_unavailable")).toEqual([
      expect.objectContaining({ reason: "no_provider", jobs: ["distill", "structure-review", "daily-summary"] }),
    ]);
    expect(events("system_jobs.started")).toHaveLength(1);
  });
});

describe("assembleMaintenance — 깨어 있던 시간 제한 배선 (T-1515)", () => {
  it("W-4 증류·구조 점검·일일 요약의 모델 호출 제한시간이 조립이 넘긴 깨어남 신호로 걸린다", async () => {
    seed();
    const writer = new PersonalLayerWriter(projectStore);
    const yesterday = new Date(Date.now() - 24 * 3600_000);
    for (let i = 0; i < 40; i += 1) writer.appendDailyLog("alpha", yesterday, `- 10:${String(i).padStart(2, "0")} [cli] chat: "${"가".repeat(40)}" → 네`);
    const timeouts: Array<{ ms: number; at: number }> = [];
    const wakeSignal: AwakeTimer = { awakeTimeout: (ms) => (timeouts.push({ ms, at: execute.mock.calls.length }), () => undefined) };
    const execute = vi.fn(async (_input: { sessionKey: string }) => ({ assistantText: PLAN }));
    const { systemJobs } = assemble({ execute, wakeSignal });
    const keyOf = (index: number): string => execute.mock.calls[index]![0].sessionKey;
    // The rewrite calls come one model job at a time; distill is asked for directly so it does not depend on a seed.
    await systemJobs.systemJobQueue.request(systemJobs.systemJobHandles.distill!, "alpha");
    await vi.waitFor(() => {
      const keys = execute.mock.calls.map(([input]) => input.sessionKey);
      expect(keys).toEqual(expect.arrayContaining(["project:alpha:distill", "project:alpha:daily-summary", "project:alpha:structure-review"]));
    });
    const msFor = (key: string): number | undefined => timeouts.find((t) => keyOf(t.at) === key)?.ms;
    expect(msFor("project:alpha:distill")).toBe(240_000);
    expect(msFor("project:alpha:daily-summary")).toBe(120_000);
    expect(msFor("project:alpha:structure-review")).toBe(120_000);
  });
});

describe("assembleMaintenance — 일일 요약 배선 (T-173)", () => {
  it("기본 프로필이 있으면 일일 요약 작업이 등록되고, 요약 호출은 maintenanceModel 로 간다", async () => {
    expect(projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    const writer = new PersonalLayerWriter(projectStore);
    const yesterday = new Date(Date.now() - 24 * 3600_000);
    for (let i = 0; i < 40; i += 1) writer.appendDailyLog("alpha", yesterday, `- 10:${String(i).padStart(2, "0")} [cli] chat: "${"가".repeat(40)}" → 네`);
    const execute = vi.fn(async (_input: { sessionKey: string; model: string }) => ({ assistantText: "- 요약" }));
    const { systemJobs } = assemble({ execute, spongeConfig: { projects: { maintenanceModel: "claude-haiku" } } });
    expect(systemJobs.systemJobHandles.dailySummary?.job.id).toBe("daily-summary");
    const summaryCall = () => execute.mock.calls.find(([input]) => input.sessionKey === "project:alpha:daily-summary");
    await vi.waitFor(() => expect(summaryCall()).toBeDefined());
    expect(summaryCall()![0].model).toBe("claude-haiku");
  });

  it("T555-D7-05 maintenanceModel 이 숫자면 모델 이름으로 흘러가지 않고 기본 모델이 쓰인다", async () => {
    expect(projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    const writer = new PersonalLayerWriter(projectStore);
    const yesterday = new Date(Date.now() - 24 * 3600_000);
    for (let i = 0; i < 40; i += 1) writer.appendDailyLog("alpha", yesterday, `- 10:${String(i).padStart(2, "0")} [cli] chat: "${"가".repeat(40)}" → 네`);
    const execute = vi.fn(async (_input: { sessionKey: string; model: string }) => ({ assistantText: "- 요약" }));
    assemble({ execute, spongeConfig: { projects: { maintenanceModel: 42 } } });
    const summaryCall = () => execute.mock.calls.find(([input]) => input.sessionKey === "project:alpha:daily-summary");
    await vi.waitFor(() => expect(summaryCall()).toBeDefined());
    expect(summaryCall()![0].model).toBe("claude-test");
  });

  it("기본 프로필이 없으면 일일 요약 작업은 등록되지 않는다", () => {
    const { systemJobs } = assemble({ resolveDefaultModel: undefined });
    expect(systemJobs.systemJobHandles.dailySummary).toBeUndefined();
  });
});

describe("assembleMaintenance — 연속 실패 알림 배선 (T-179 D3·D4)", () => {
  /** The listener the assembly bound on the queue, and the order of the queue calls it made. */
  function captureFailureAlert() {
    const bind = vi.spyOn(SystemJobQueue.prototype, "setOnFailureAlert");
    const start = vi.spyOn(SystemJobQueue.prototype, "start");
    return {
      bind,
      start,
      listener: (): ((alert: SystemJobFailureAlert) => void) => {
        expect(bind).toHaveBeenCalledTimes(1);
        return bind.mock.calls[0]![0];
      },
    };
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("C14 실패 알림 listener 는 큐가 시작되기 전에 연결된다", () => {
    const spies = captureFailureAlert();
    assemble({ resolveDefaultModel: undefined });
    expect(spies.bind).toHaveBeenCalledTimes(1);
    expect(spies.start).toHaveBeenCalledTimes(1);
    expect(spies.bind.mock.invocationCallOrder[0]!).toBeLessThan(spies.start.mock.invocationCallOrder[0]!);
  });

  it("C12 / T-235 N8 프로젝트 작업의 알림은 소유자 Telegram 과 그 프로젝트의 CLI main 으로 같은 한 줄씩 간다 — notice 종류의 owner 주소 (T-1227)", async () => {
    const spies = captureFailureAlert();
    const h = assemble({ resolveDefaultModel: undefined, cliWindows: 1 });
    spies.listener()({ job: "distill", projectId: "work", failures: 3, reason: "timeout" });
    await vi.waitFor(() => expect(h.deliverNotice).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.ownerChat).toHaveBeenCalledTimes(1));
    const line = h.ownerChat.mock.calls[0]![0];
    expect(line).toContain('"distill"');
    expect(line).toContain("work");
    expect(h.deliverNotice).toHaveBeenCalledWith({ address: { kind: "owner", projectId: "work" }, text: line, kind: "notice" });
    expect(h.pushToProject).toHaveBeenCalledExactlyOnceWith("work", "cronResult", { sessionKey: "project:work:cli:main", text: line });
  });

  it.each([
    ["CLI 전달", "pushToProject"],
    ["Telegram 전달", "ownerChat"],
  ] as const)("C12b %s 이 실패해도 다른 쪽은 가고, listener 는 던지지 않으며 실패한 표면의 warn 하나가 남는다 (T-1227)", async (_name, broken) => {
    const spies = captureFailureAlert();
    const fail = () => {
      throw new Error("not ready");
    };
    const h = assemble({
      resolveDefaultModel: undefined,
      cliWindows: 1,
      ownerChat: async () => "project:work:tg:6100",
      ...(broken === "pushToProject" ? { pushToProject: fail } : { ownerChat: async () => fail() }),
    });
    expect(() => spies.listener()({ job: "distill", projectId: "work", failures: 3 })).not.toThrow();
    await vi.waitFor(() => expect(h.outcomes).toHaveLength(1));
    expect(h.ownerChat).toHaveBeenCalledTimes(1);
    expect(h.pushToProject).toHaveBeenCalledTimes(1);
    expect(h.outcomes[0]!.status).toBe("delivered");
    expect(events("gateway.notify_owner.failed")).toEqual([
      expect.objectContaining({ channel: broken === "pushToProject" ? "cli" : "telegram", projectId: "work" }),
    ]);
    expect(events("system_jobs.failure_alert.notify_failed")).toEqual([]);
  });

  it("C13 / T-235 N8 전역 작업의 알림은 Telegram 과 기본 프로젝트(daily)의 CLI main 으로 간다 — notice 종류의 owner 주소 (T-1227)", async () => {
    const spies = captureFailureAlert();
    const h = assemble({ resolveDefaultModel: undefined, cliWindows: 1 });
    spies.listener()({ job: "state-retention", failures: 3, reason: "EACCES" });
    await vi.waitFor(() => expect(h.deliverNotice).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.ownerChat).toHaveBeenCalledTimes(1));
    const line = h.ownerChat.mock.calls[0]![0];
    expect(line).toContain("전역 시스템 작업");
    expect(h.deliverNotice).toHaveBeenCalledWith({ address: { kind: "owner", projectId: "daily" }, text: line, kind: "notice" });
    expect(h.pushToProject).toHaveBeenCalledExactlyOnceWith("daily", "cronResult", { sessionKey: "project:daily:cli:main", text: line });
  });

  describe("알림이 놓인 대화마다 한 번 기록 (T-232)", () => {
    const TG = "project:work:tg:6100";
    const CLI = "project:work:cli:main";
    /** Raises a failure alert for the registered project `work` (so its inbox can keep a line) and waits for its delivery. */
    async function alertWith(overrides: { ownerChat?: OwnerChat; cliWindows?: number }) {
      expect(projectStore.createProject({ name: "work", tone: "concise and natural." }).ok).toBe(true);
      const spies = captureFailureAlert();
      const h = assemble({ resolveDefaultModel: undefined, ...overrides });
      spies.listener()({ job: "distill", projectId: "work", failures: 3, reason: "timeout" });
      await vi.waitFor(() => expect(h.outcomes).toHaveLength(1));
      // The records come after the delivery settles.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const line = h.deliverNotice.mock.calls[0]![0].text;
      const record = (h.deps.recordOutOfBand as { record: ReturnType<typeof vi.fn> }).record;
      return { ...h, line, record };
    }

    it("OOB-W-8 Telegram 키와 CLI 키가 다르면 각각 한 번씩 알림으로 기록한다", async () => {
      const { line, record } = await alertWith({ ownerChat: async () => TG, cliWindows: 1 });
      await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(2));
      expect(record.mock.calls).toEqual(expect.arrayContaining([[TG, "notice", line], [CLI, "notice", line]]));
    });

    it("OOB-W-9 두 길이 같은 키면 그 키로 한 번만", async () => {
      const { line, record } = await alertWith({ ownerChat: async () => CLI, cliWindows: 1 });
      await vi.waitFor(() => expect(record).toHaveBeenCalled());
      expect(record.mock.calls).toEqual([[CLI, "notice", line]]);
    });

    it("OOB-W-10 열린 CLI 창이 없으면 Telegram 키만 기록한다 (T-1227: CLI 몫을 보관함에 넣지 않는다)", async () => {
      const { line, record } = await alertWith({ ownerChat: async () => TG, cliWindows: 0 });
      await vi.waitFor(() => expect(record).toHaveBeenCalled());
      expect(record.mock.calls).toEqual([[TG, "notice", line]]);
    });

    it("OOB-W-11 놓인 키를 하나도 모르면 기록하지 않고 실패 로그도 없다 (T-1227: 보관함에 1건)", async () => {
      const { record, missedInbox } = await alertWith({ cliWindows: 0 });
      expect(record).not.toHaveBeenCalled();
      expect(events("system_jobs.failure_alert.notify_failed")).toEqual([]);
      expect(missedInbox.take("work")?.items).toHaveLength(1);
    });

    it("T-1227 MT-1 Telegram 소유자 표면이 닿고 CLI 창이 없으면 보관함 append 0회", async () => {
      const { line, record, missedInbox, outcomes, ownerChat } = await alertWith({ ownerChat: async () => TG, cliWindows: 0 });
      expect(ownerChat).toHaveBeenCalledExactlyOnceWith(line, "work");
      expect(outcomes).toEqual([{ status: "delivered", landedKeys: [TG] }]);
      expect(missedInbox.take("work")).toBeUndefined();
      await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(1));
    });

    it("T-1227 MT-2 열린 CLI 창과 Telegram 이 모두 닿으면 둘 다 1회씩, 보관 0, landedKeys 의 키마다 기록 1회", async () => {
      const { line, record, missedInbox, outcomes, ownerChat, pushToProject } = await alertWith({ ownerChat: async () => TG, cliWindows: 2 });
      expect(ownerChat).toHaveBeenCalledTimes(1);
      expect(pushToProject).toHaveBeenCalledTimes(1);
      expect(missedInbox.take("work")).toBeUndefined();
      expect(outcomes).toHaveLength(1);
      const landed = outcomes[0]!.status === "delivered" ? [...outcomes[0]!.landedKeys].sort() : [];
      expect(landed).toEqual([CLI, TG].sort());
      await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(2));
      expect(record.mock.calls).toEqual(expect.arrayContaining([[TG, "notice", line], [CLI, "notice", line]]));
    });
  });

  it("T-1227 MT-4 구조 점검 제안·작업 경고의 owner 주소에 그 projectId 가 실려 notifyOwnerInConversation(text, projectId) 까지 간다 — 전역 작업은 기본 프로젝트", async () => {
    seed();
    const spies = captureFailureAlert();
    const h = assemble();
    await vi.waitFor(() => expect(h.ownerChat.mock.calls.some(([, projectId]) => projectId === "alpha")).toBe(true));
    spies.listener()({ job: "distill", projectId: "work", failures: 3 });
    spies.listener()({ job: "state-retention", failures: 3 });
    await vi.waitFor(() => expect(h.ownerChat).toHaveBeenCalledTimes(3));
    const byProject = new Map(h.ownerChat.mock.calls.map(([text, projectId]) => [projectId, text]));
    expect(byProject.get("alpha")).toBe("🧹 alpha 구조 정리 제안 1건 — /structure 로 확인하세요");
    expect(byProject.get("work")).toContain('"distill"');
    expect(byProject.get("daily")).toContain("전역 시스템 작업");
  });
});

describe("assembleMaintenance — 업체 둘에서도 대화의 기본 모델로 돈다 (T-2167)", () => {
  const GOOGLE = { provider: "google", model: "gemini-3.8-flash" };
  const JOBS = ["distill", "daily-summary", "structure-review"];
  function home(): void {
    seed();
    const writer = new PersonalLayerWriter(projectStore);
    const yesterday = new Date(Date.now() - 24 * 3600_000);
    for (let i = 0; i < 40; i += 1) writer.appendDailyLog("alpha", yesterday, `- 10:${String(i).padStart(2, "0")} [cli] chat: "${"가".repeat(40)}" → 네`);
  }
  type Call = { sessionKey: string; provider: string; model: string };
  const executor = () => vi.fn(async (_input: Call) => ({ assistantText: PLAN }));

  it.each([
    ["M1 설정이 없으면 기본 모델 그대로", {}, "gemini-3.8-flash"],
    ["M2 maintenanceModel 은 모델 이름만 바꾸고 업체는 그대로", { projects: { maintenanceModel: "m-x" } }, "m-x"],
  ])("%s — 증류·일일 요약·구조 점검 모두", async (_name, spongeConfig, model) => {
    home();
    const execute = executor();
    const { systemJobs } = assemble({ execute, spongeConfig, resolveDefaultModel: async () => GOOGLE });
    await systemJobs.systemJobQueue.request(systemJobs.systemJobHandles.distill!, "alpha");
    const seen = () => execute.mock.calls.map(([c]) => c);
    await vi.waitFor(() =>
      expect(seen().map((c) => c.sessionKey)).toEqual(expect.arrayContaining(JOBS.map((job) => `project:alpha:${job}`))),
    );
    for (const call of seen()) expect(call).toMatchObject({ provider: "google", model });
  });

  it("M3 기본 모델을 풀지 못하면 모델을 부르지 않고 실패한 회차로 남는다", async () => {
    home();
    const before = projectStore.readProjectFile("alpha", "memory.md");
    const execute = executor();
    assemble({ execute, resolveDefaultModel: async () => undefined });
    await vi.waitFor(() =>
      expect(new Set(events("system_jobs.run.failed").map((e) => e["job"]))).toEqual(new Set(JOBS)),
    );
    expect(events("system_jobs.run.failed").every((e) => e["reason"] === "no default model")).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(projectStore.readProjectFile("alpha", "memory.md")).toBe(before);
  });
});
