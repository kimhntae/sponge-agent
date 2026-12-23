/**
 * 시스템 작업 큐 조립 — 등록 순서·모델 없음·포트·진행 중 판정·재판정
 * (run 20261025_system-job-queue §5 R12·R14·R15·D13·I1·I3·I6).
 *
 * 진짜 큐·진짜 ProjectStore·진짜 상태/이력 저장소에 가짜 실행기와 가짜 서비스만 꽂는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DistillOutcome } from "../../../../src/contracts/projects/distill.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { createLateBound } from "../../../../src/entrypoints/gateway/assembly/late-bound.js";
import { assembleSystemJobQueue, registerSystemJobs, type SystemJobsAssembly } from "../../../../src/entrypoints/gateway/assembly/system-jobs.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { skeletonPointFolderName } from "../../../../src/platform/projects/skeleton-restore-point.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { SystemJobRunHistoryStore } from "../../../../src/platform/system-jobs/run-history-store.js";
import { SystemJobStateStore } from "../../../../src/platform/system-jobs/state-store.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const ADVANCED: DistillOutcome = { status: "advanced", distilledUntil: "2026-07-05", logFiles: 1 };

const DAY = 86_400_000;

function writeAged(file: string, content: string, ageDays: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const at = new Date(Date.now() - ageDays * DAY);
  fs.utimesSync(file, at, at);
}

/** Relative path → content of every file under `dir` (empty when it does not exist). */
function listTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, full)] = fs.readFileSync(full, "utf-8");
  }
  return out;
}

function readHistory(file: string): { job: string; summary?: string; outcome?: string }[] {
  return fs.readFileSync(file, "utf-8").trim().split("\n").map((raw) => JSON.parse(raw) as { job: string; summary?: string; outcome?: string });
}

let dataDir: string;
let logger: InMemoryStructuredLogger;
let projectStore: ProjectStore;
let activeKeys: string[];
let activeRunCount: number;
let checkIdle: ReturnType<typeof vi.fn>;
let broadcast: ReturnType<typeof vi.fn>;
let execute: ReturnType<typeof vi.fn>;
let assemblies: SystemJobsAssembly[];

const events = (name: string) => logger.snapshot().filter((entry) => entry.event === name);
const completed = (job: string, projectId?: string) =>
  events("system_jobs.run.completed").filter((e) => e["job"] === job && (projectId === undefined || e["projectId"] === projectId));

/** The live sessions as the assembly reads them; left empty unless a test fills it. */
type ExecutorCell = ReturnType<typeof createLateBound<{ heldSessionKeys(): readonly string[] }>>;

function build(sessionExecutor: ExecutorCell = createLateBound()): SystemJobsAssembly {
  const assembly = assembleSystemJobQueue(
    {
      logger,
      dataLayoutPaths: dataLayout(dataDir),
      runtime: { runStore: { activeSessionKeys: () => activeKeys, get activeRunCount() { return activeRunCount; } } },
      projectStore,
      router: { execute },
    } as never,
    { gateway: { get: () => ({ checkIdle, broadcast }) }, sessionExecutor } as never,
  );
  assemblies.push(assembly);
  return assembly;
}

/** 서비스·점검기는 큐가 준 실행기를 한 번 부르고 결과를 낸다. */
function fakeModelDeps(overrides: { distillProject?: ReturnType<typeof vi.fn>; summarizePending?: ReturnType<typeof vi.fn> } = {}) {
  const distillProject =
    overrides.distillProject ??
    vi.fn(async (_projectId: string, options: { executor: (input: never) => Promise<unknown> }) => {
      await options.executor({} as never);
      return ADVANCED;
    });
  const review = vi.fn(async (_projectId: string, options: { executor: (input: never) => Promise<unknown> }) => {
    await options.executor({} as never);
    return "proposed" as const;
  });
  // Nothing to summarize by default: no model call, outcome `nothing`.
  const summarizePending = overrides.summarizePending ?? vi.fn(async () => ({ written: [], short: [] }));
  return {
    distillProject,
    review,
    summarizePending,
    model: {
      distillation: { distillProject },
      dailySummary: { summarizePending },
      proposer: { review },
      projectStore,
      structureReviewStore: { readState: () => undefined },
    } as never,
  };
}

function register(assembly: SystemJobsAssembly, model: Parameters<typeof registerSystemJobs>[0]["model"]): void {
  registerSystemJobs({
    queue: assembly.systemJobQueue,
    handles: assembly.systemJobHandles,
    model,
    retention: assembly.retentionDeps,
    logger,
  });
}

function makeProjects(...names: string[]): void {
  for (const name of names) expect(projectStore.createProject({ name, tone: "concise and natural." }).ok).toBe(true);
}

beforeEach(() => {
  dataDir = makeTempDir("sponge-system-jobs-assembly-");
  logger = new InMemoryStructuredLogger();
  projectStore = new ProjectStore({ dataDir });
  activeKeys = [];
  activeRunCount = 0;
  checkIdle = vi.fn();
  broadcast = vi.fn();
  execute = vi.fn(async () => ({ assistantText: "" }));
  assemblies = [];
});
afterEach(() => {
  for (const assembly of assemblies) assembly.systemJobQueue.stop();
  cleanupDir(dataDir);
});

describe("실행 시작·끝 방송 (T-174 D5, C-29)", () => {
  it("C-29 작업 1회에 systemJobActivity started·finished 각 1회, cronActivity 는 0회", async () => {
    makeProjects("alpha");
    const assembly = build();
    const { model } = fakeModelDeps();
    register(assembly, model);
    await vi.waitFor(() => expect(completed("distill", "alpha")).toHaveLength(1));
    const sent = broadcast.mock.calls.filter(([, payload]) => (payload as { job: string }).job === "distill");
    expect(sent.map(([event, payload]) => [event, (payload as { status: string }).status])).toEqual([
      ["systemJobActivity", "started"],
      ["systemJobActivity", "finished"],
    ]);
    expect(sent[0]![1]).toEqual({ job: "distill", projectId: "alpha", status: "started" });
    expect(broadcast.mock.calls.some(([event]) => event === "cronActivity")).toBe(false);
  });
});

describe("등록과 시작 순서 (R12)", () => {
  it("R12 놓친 회차가 있는 프로젝트는 등록 직후 첫 판정에서 두 작업이 실행 기록을 남긴다", async () => {
    makeProjects("alpha");
    const assembly = build();
    const { model } = fakeModelDeps();
    register(assembly, model);
    await vi.waitFor(() => expect(completed("structure-review", "alpha")).toHaveLength(1));
    expect(completed("distill", "alpha")).toHaveLength(1);
    const historyFile = dataLayout(dataDir).projectState("alpha").systemJobRunsFile;
    await vi.waitFor(() => expect(completed("daily-summary", "alpha")).toHaveLength(1));
    const lines = fs.readFileSync(historyFile, "utf-8").trim().split("\n").map((line) => JSON.parse(line) as { job: string; llmCalls: number });
    expect(lines.map((line) => line.job).sort()).toEqual(["daily-summary", "distill", "structure-review"]);
    expect(lines.filter((line) => line.job !== "daily-summary").every((line) => line.llmCalls === 1)).toBe(true);
  });

  it("WM-04 (옛 TC-SJOB-01) 꺼져 있던 동안 놓친 회차는 기동 직후 missed 로 한 번 돌고, 증류가 구조 점검보다 먼저이며, 이력과 마지막 실행이 남는다", async () => {
    makeProjects("alpha");
    const states = new SystemJobStateStore({ dataDir });
    const lastRan = (daysAgo: number) => ({ lastRunAt: new Date(Date.now() - daysAgo * DAY).toISOString(), consecutiveFailures: 0 });
    states.write("alpha", { distill: lastRan(3), "structure-review": lastRan(30) });
    execute = vi.fn(async () => ({ assistantText: "", usage: { inputTokens: 10, outputTokens: 5, model: "m-1" } }));
    const before = Date.now();
    register(build(), fakeModelDeps().model);
    await vi.waitFor(() => expect(completed("structure-review", "alpha")).toHaveLength(1));

    const runs = logger.snapshot().filter((e) => String(e.event).startsWith("system_jobs.run.") && (e["job"] === "distill" || e["job"] === "structure-review"));
    expect(runs.map((e) => [e.event, e["job"], e["trigger"]])).toEqual([
      ["system_jobs.run.start", "distill", "missed"],
      ["system_jobs.run.completed", "distill", "missed"],
      ["system_jobs.run.start", "structure-review", "missed"],
      ["system_jobs.run.completed", "structure-review", "missed"],
    ]);
    const lines = fs.readFileSync(dataLayout(dataDir).projectState("alpha").systemJobRunsFile, "utf-8").trim().split("\n").map((raw) => JSON.parse(raw) as { job: string });
    expect(lines.filter((line) => line.job === "distill")).toEqual([
      expect.objectContaining({ trigger: "missed", outcome: "done", llmCalls: 1, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, model: "m-1" }),
    ]);
    expect(Date.parse(states.read("alpha")["distill"]?.lastRunAt ?? "")).toBeGreaterThanOrEqual(before);
  });

  it("R12 start() 는 등록 전에 불리지 않고 두 작업이 등록된 뒤 한 번 불린다", () => {
    makeProjects("alpha");
    const assembly = build();
    const order: string[] = [];
    const queue = assembly.systemJobQueue;
    const realRegister = queue.register.bind(queue);
    vi.spyOn(queue, "register").mockImplementation((job) => {
      order.push(`register:${job.id}`);
      return realRegister(job);
    });
    const realStart = queue.start.bind(queue);
    vi.spyOn(queue, "start").mockImplementation(() => {
      order.push("start");
      realStart();
    });
    expect(order).toEqual([]);
    expect(events("system_jobs.started")).toEqual([]);
    register(assembly, fakeModelDeps().model);
    expect(order).toEqual([
      "register:distill",
      "register:structure-review",
      "register:daily-summary",
      "register:state-retention",
      "start",
    ]);
    expect(events("system_jobs.started")).toEqual([
      expect.objectContaining({ jobs: ["distill", "structure-review", "daily-summary", "state-retention"] }),
    ]);
  });

  it("보존 정리 R1·R2 — 모델 없이도 등록되고, 등록부는 규칙에 걸린 것만 실제로 지운다 (T-170)", async () => {
    makeProjects("alpha");
    const layout = dataLayout(dataDir);
    const snapshots = layout.projectState("alpha").snapshotsDir;
    const oldSnapshot = path.join(snapshots, "pre-write-1-memory.md");
    const freshSnapshot = path.join(snapshots, `pre-write-${Date.now()}-memory.md`);
    writeAged(oldSnapshot, "old", 400);
    writeAged(freshSnapshot, "fresh", 0);
    const at = new Date(Date.now() - 400 * DAY).toISOString();
    new SystemJobRunHistoryStore({ dataDir }).append(undefined, {
      job: "distill",
      trigger: "scheduled",
      startedAt: at,
      endedAt: at,
      outcome: "done",
      llmCalls: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const assembly = build();
    register(assembly, undefined);
    // No record yet → the queue runs it once at start (missed slot), as a global job.
    await vi.waitFor(() => expect(completed("state-retention")).toHaveLength(1));
    expect(completed("state-retention")[0]?.["projectId"]).toBeUndefined();
    expect(fs.existsSync(oldSnapshot)).toBe(false);
    expect(fs.existsSync(freshSnapshot)).toBe(true);
    expect(events("system_jobs.retention.removed")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rule: "snapshots", projectId: "alpha", files: ["projects/alpha/snapshots/pre-write-1-memory.md"] }),
        expect.objectContaining({ lines: 1 }),
      ]),
    );
    // The old history line is really dropped; only this run's own line is left.
    const lines = readHistory(layout.systemJobRunsFile);
    expect(lines).toEqual([expect.objectContaining({ job: "state-retention", summary: "delete: 1 files · 1 history lines" })]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("WM-03 WM-04 등록부가 만든 보존 정리는 집·sessions/·보관본의 오래된 파일을 지우지 않는다", async () => {
    makeProjects("alpha");
    const layout = dataLayout(dataDir);
    const home = layout.projectHome("alpha");
    writeAged(path.join(home, "pre-write-1-memory.md"), "x", 400);
    writeAged(path.join(home, "memory", "logs", "2026-01-01.md"), "log", 300);
    writeAged(path.join(layout.projectState("alpha").transcriptsDir, "s1.jsonl"), "{}", 400);
    const archive = layout.projectArchive("old", "1");
    writeAged(path.join(archive.stateDir, "snapshots", "pre-write-1-memory.md"), "x", 400);
    writeAged(path.join(archive.homeDir, "pre-write-1-memory.md"), "x", 400);
    // One file the rules do take, so the run is known to have deleted something.
    const target = path.join(layout.projectState("alpha").snapshotsDir, "pre-write-1-memory.md");
    writeAged(target, "old", 400);
    const kept = [layout.projectsDir, layout.projectState("alpha").transcriptsDir, layout.archiveDir];
    const before = kept.map(listTree);
    const assembly = build();
    register(assembly, undefined);
    await vi.waitFor(() => expect(completed("state-retention")).toHaveLength(1));
    expect(fs.existsSync(target)).toBe(false);
    expect(kept.map(listTree)).toEqual(before);
  });

  it("보존 정리를 다시 돌리면 지울 것이 없다 (delete 모드의 두 번째 실행)", async () => {
    makeProjects("alpha");
    const layout = dataLayout(dataDir);
    const oldSnapshot = path.join(layout.projectState("alpha").snapshotsDir, "pre-write-1-memory.md");
    writeAged(oldSnapshot, "old", 400);
    const first = build();
    register(first, undefined);
    await vi.waitFor(() => expect(completed("state-retention")).toHaveLength(1));
    first.systemJobQueue.stop();
    // Forget the run record so the next queue sees a missed slot and runs it once more.
    fs.rmSync(layout.systemJobsFile, { force: true });
    register(build(), undefined);
    await vi.waitFor(() => expect(completed("state-retention")).toHaveLength(2));
    const lines = readHistory(layout.systemJobRunsFile);
    expect(lines.map((line) => line.summary)).toEqual(["delete: 1 files · 0 history lines", "delete: 0 files · 0 history lines"]);
    expect(lines[1]).toMatchObject({ outcome: "nothing" });
  });

  it("SKP-29 세션 실행기 셀이 비어 있으면 지점을 지우지 않고 셀 이름과 함께 경고한다 — 다른 규칙은 돈다", async () => {
    makeProjects("alpha");
    const state = dataLayout(dataDir).projectState("alpha");
    const point = path.join(state.skeletonRestoreDir, skeletonPointFolderName("project:alpha:cli"), "memory.md");
    const snapshot = path.join(state.snapshotsDir, "pre-write-1-memory.md");
    writeAged(point, "m", 0);
    writeAged(snapshot, "old", 400);
    register(build(), undefined);
    await vi.waitFor(() => expect(completed("state-retention")).toHaveLength(1));
    expect(fs.existsSync(point)).toBe(true);
    expect(fs.existsSync(snapshot)).toBe(false);
    const failed = events("system_jobs.retention.scope_failed");
    expect(failed).toEqual([expect.objectContaining({ rule: "skeleton-points", projectId: "alpha" })]);
    expect(String(failed[0]?.["error"])).toContain("sessionExecutor");
  });

  it("WM-03 SKP-30 살아 있는 세션은 잡이 돌 때 세션 실행기에서 읽는다 — 도는 run 이 없어도 쉬는 세션의 지점은 남는다", async () => {
    makeProjects("alpha");
    const points = dataLayout(dataDir).projectState("alpha").skeletonRestoreDir;
    const live = path.join(points, skeletonPointFolderName("project:alpha:cli"));
    const ended = path.join(points, skeletonPointFolderName("project:alpha:cron:gone"));
    for (const dir of [live, ended]) writeAged(path.join(dir, "memory.md"), "m", 0);
    const cell: ExecutorCell = createLateBound();
    const held: string[] = [];
    const assembly = build(cell);
    cell.set({ heldSessionKeys: () => held });
    held.push("project:alpha:cli");
    expect(activeKeys).toEqual([]);
    register(assembly, undefined);
    await vi.waitFor(() => expect(completed("state-retention")).toHaveLength(1));
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(ended)).toBe(false);
    expect(events("system_jobs.retention.scope_failed")).toEqual([]);
  });

  it("R12 모델이 없으면 모델 작업은 등록되지 않고 안내 로그는 한 번, 큐는 그래도 시작된다", async () => {
    makeProjects("alpha");
    const assembly = build();
    register(assembly, undefined);
    await Promise.resolve();
    expect(events("system_jobs.model_jobs_unavailable")).toEqual([
      expect.objectContaining({ jobs: ["distill", "structure-review", "daily-summary"], reason: "no_provider" }),
    ]);
    // The retention job needs no model, so it is registered either way.
    expect(events("system_jobs.started")).toEqual([expect.objectContaining({ jobs: ["state-retention"] })]);
    expect(assembly.systemJobHandles.distill).toBeUndefined();
    expect(assembly.systemJobHandles.dailySummary).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
    assembly.systemJobQueue.wake();
    expect(events("system_jobs.model_jobs_unavailable")).toHaveLength(1);
  });
});

describe("project_distill 포트 (I1·R15)", () => {
  it("등록 전에는 unavailable, 등록 뒤에는 작업의 DistillOutcome 그대로다", async () => {
    makeProjects("alpha");
    const assembly = build();
    expect(await assembly.projectDistillPort.distill("alpha")).toEqual({ status: "unavailable" });
    const { model, distillProject } = fakeModelDeps();
    register(assembly, model);
    const outcome = await assembly.projectDistillPort.distill("alpha");
    expect(outcome).toEqual(ADVANCED);
    // 놓친 회차로 이미 도는 실행에 합류했으므로 증류는 한 번이다.
    expect(distillProject).toHaveBeenCalledTimes(1);
  });

  it("작업이 시간 초과 등으로 값 없이 실패하면 도구는 실패 결과와 큐의 사유를 받는다", async () => {
    makeProjects("alpha");
    const assembly = build();
    const { model } = fakeModelDeps({
      distillProject: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    register(assembly, model);
    expect(await assembly.projectDistillPort.distill("alpha")).toEqual({ status: "failed", reason: "boom" });
  });
});

describe("놓친 회차는 프로젝트당 한 번 (R14)", () => {
  it("틱을 여러 번 돌려도 프로젝트당 증류 실행기 호출은 1회다", async () => {
    makeProjects("alpha", "beta");
    const assembly = build();
    const { model, distillProject } = fakeModelDeps();
    register(assembly, model);
    await vi.waitFor(() => expect(completed("structure-review")).toHaveLength(2));
    for (let i = 0; i < 5; i += 1) {
      assembly.systemJobQueue.wake();
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(distillProject.mock.calls.map((call) => call[0]).sort()).toEqual(["alpha", "beta"]);
    expect(execute).toHaveBeenCalledTimes(4);
  });
});

describe("진행 중 판정 (I3)", () => {
  it("I3 프로젝트 세션이 진행 중인 프로젝트만 모델 작업을 미루고, 요청은 막히지 않는다", async () => {
    makeProjects("alpha", "beta", "gamma");
    activeKeys = ["project:alpha:cli:main", "project:alpha:tg:1", "project:beta:cli:main", "tg:42"];
    const assembly = build();
    const { model, distillProject } = fakeModelDeps();
    register(assembly, model);
    await vi.waitFor(() => expect(completed("structure-review", "gamma")).toHaveLength(1));
    // 진행 중인 alpha·beta 는 미뤄졌고, 아무 프로젝트도 아닌 gamma 만 돌았다.
    expect(distillProject.mock.calls.map((call) => call[0])).toEqual(["gamma"]);

    // 요청(도구 호출)은 같은 프로젝트의 실행 안에서 불리므로 미뤄지지 않는다.
    expect(await assembly.projectDistillPort.distill("alpha")).toEqual(ADVANCED);
    expect(distillProject.mock.calls.map((call) => call[0])).toEqual(["gamma", "alpha"]);

    // 세션이 끝나고 깨우면 미뤄진 나머지가 돈다.
    activeKeys = [];
    assembly.systemJobQueue.wake();
    await vi.waitFor(() => expect(completed("distill", "beta")).toHaveLength(1));
  });

  it("전역 실행 수만 있고 프로젝트 세션이 없으면 프로젝트 작업은 미뤄지지 않는다", async () => {
    makeProjects("alpha");
    activeRunCount = 3;
    const assembly = build();
    register(assembly, fakeModelDeps().model);
    await vi.waitFor(() => expect(completed("distill", "alpha")).toHaveLength(1));
  });
});

describe("삭제 (D13 — 큐 쪽)", () => {
  it("실행 중에는 hasRunningProjectJob 이 참이고, drop 뒤에는 그 프로젝트 작업이 돌지 않는다", async () => {
    makeProjects("alpha");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const distillProject = vi.fn(async () => {
      await gate;
      return ADVANCED;
    });
    const assembly = build();
    register(assembly, fakeModelDeps({ distillProject }).model);
    const queue = assembly.systemJobQueue;
    expect(queue.hasRunningProjectJob("alpha")).toBe(true);
    release();
    await vi.waitFor(() => expect(completed("structure-review", "alpha")).toHaveLength(1));
    expect(queue.hasRunningProjectJob("alpha")).toBe(false);
    expect(queue.dropProjectJobs("alpha")).toBe(3);
    queue.wake();
    await new Promise((resolve) => setImmediate(resolve));
    expect(distillProject).toHaveBeenCalledTimes(1);
  });
});

describe("실행이 끝나면 상주 재판정 (I6)", () => {
  it("작업 하나가 끝날 때마다 gateway 의 checkIdle(\"maintenance-ended\") 를 부른다", async () => {
    makeProjects("alpha");
    const assembly = build();
    register(assembly, fakeModelDeps().model);
    await vi.waitFor(() => expect(completed("structure-review", "alpha")).toHaveLength(1));
    await vi.waitFor(() => expect(checkIdle).toHaveBeenCalledWith("maintenance-ended"));
    // 증류 1 + 구조 점검 1 + 일일 요약 1 + 보존 정리 1 — 재판정은 작업 수만큼.
    await vi.waitFor(() => expect(checkIdle.mock.calls.filter((call) => call[0] === "maintenance-ended")).toHaveLength(4));
    expect(assembly.systemJobQueue.inFlightCount).toBe(0);
  });
});

describe("일일 요약 준비 포트 (T-173 D6 · R-7)", () => {
  it("R-7a·R-7b 등록 전(모델 없음 포함)의 prepare 는 아무것도 하지 않고 던지지 않는다", async () => {
    makeProjects("alpha");
    const assembly = build();
    expect(() => assembly.dailySummaryPreparer.prepare("alpha")).not.toThrow();
    register(assembly, undefined);
    expect(() => assembly.dailySummaryPreparer.prepare("alpha")).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(execute).not.toHaveBeenCalled();
    // Only the model-free retention job may start here; no daily summary run.
    expect(events("system_jobs.run.start").filter((e) => e["job"] === "daily-summary")).toEqual([]);
  });

  it("R-7b 등록 뒤의 prepare 는 큐의 prepare 를 한 번 부르고 기다리지 않는다", async () => {
    makeProjects("alpha");
    const assembly = build();
    register(assembly, fakeModelDeps().model);
    await vi.waitFor(() => expect(completed("daily-summary", "alpha")).toHaveLength(1));
    const prepare = vi.spyOn(assembly.systemJobQueue, "prepare").mockReturnValue(new Promise<never>(() => undefined));
    const returned: unknown = assembly.dailySummaryPreparer.prepare("alpha");
    expect(returned).toBeUndefined();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(assembly.systemJobHandles.dailySummary, "alpha");
  });

  it("R-7c 큐의 prepare 가 거부되면 경고 로그 한 건만 남고 거부가 새지 않는다", async () => {
    makeProjects("alpha");
    const assembly = build();
    register(assembly, fakeModelDeps().model);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      vi.spyOn(assembly.systemJobQueue, "prepare").mockRejectedValue(new Error("state write failed"));
      assembly.dailySummaryPreparer.prepare("alpha");
      await vi.waitFor(() => expect(events("system_jobs.prepare_failed")).toHaveLength(1));
      await new Promise((resolve) => setImmediate(resolve));
      expect(events("system_jobs.prepare_failed")[0]).toEqual(expect.objectContaining({ projectId: "alpha", job: "daily-summary" }));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("준비 요청은 그 프로젝트 실행이 끝난 뒤 작업을 돌린다 (trigger prepare)", async () => {
    makeProjects("alpha");
    const assembly = build();
    const summarizePending = vi.fn(async () => ({ written: [], short: [] }));
    register(assembly, fakeModelDeps({ summarizePending }).model);
    await vi.waitFor(() => expect(completed("daily-summary", "alpha")).toHaveLength(1));
    activeKeys = ["project:alpha:cli:main"];
    assembly.dailySummaryPreparer.prepare("alpha");
    await new Promise((resolve) => setImmediate(resolve));
    expect(summarizePending).toHaveBeenCalledTimes(1);
    activeKeys = [];
    assembly.systemJobQueue.wake();
    await vi.waitFor(() => expect(summarizePending).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(events("system_jobs.run.start").filter((e) => e["job"] === "daily-summary").map((e) => e["trigger"])).toEqual(["missed", "prepare"]),
    );
  });
});

describe("T-1617 프로젝트 목록을 못 읽을 때 (D2 — 지금과 같다)", () => {
  it("T-1617 B9-G1 못 읽는 레지스트리면 보존 정리의 대상이 0개이고 던지지 않는다", () => {
    makeProjects("alpha");
    fs.writeFileSync(dataLayout(dataDir).projectRegistryFile, "{ broken", "utf-8");
    const assembly = build();
    expect(() => assembly.retentionDeps.listProjects()).not.toThrow();
    expect(assembly.retentionDeps.listProjects()).toEqual([]);
  });
});

