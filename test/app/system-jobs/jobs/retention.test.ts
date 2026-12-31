/**
 * 보존 정리 작업 — 모드·경계·범위 오류 격리. run 20261025_state-retention §5 J·WM-03·WM-04·PM-25.
 *
 * 실제 임시 데이터 폴더 + 실제 파일 포트·이력 저장소(J2·J4·WM)와, 가짜 포트(J1·J5·J6).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SystemJobContext, SystemJobRunLine } from "../../../../src/contracts/system-jobs/job.js";
import { createRetentionJob, type RetentionJobDeps } from "../../../../src/app/system-jobs/jobs/retention.js";
import { dataLayout, type DataLayout } from "../../../../src/core/config/data-layout.js";
import { skeletonRestoreScope } from "../../../../src/core/projects/skeleton-restore.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { SkeletonRestorePoint, skeletonPointFolderName } from "../../../../src/platform/projects/skeleton-restore-point.js";
import { createRetentionFiles } from "../../../../src/platform/system-jobs/retention-files.js";
import { SystemJobRunHistoryStore } from "../../../../src/platform/system-jobs/run-history-store.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const DAY = 86_400_000;

let dataDir: string;
let layout: DataLayout;
let logger: InMemoryStructuredLogger;

const ctx: SystemJobContext = {
  projectId: undefined,
  llm: () => {
    throw new Error("retention must not call the model");
  },
};
const signal = () => new AbortController().signal;
const events = (name: string) => logger.snapshot().filter((e) => e.event === name);

function write(file: string, content: string, ageMs = 0): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const at = new Date(NOW - ageMs);
  fs.utimesSync(file, at, at);
}

function historyLine(startedMs: number, projectId?: string): SystemJobRunLine {
  const at = new Date(startedMs).toISOString();
  return {
    job: "distill",
    ...(projectId === undefined ? {} : { projectId }),
    trigger: "scheduled",
    startedAt: at,
    endedAt: at,
    outcome: "done",
    llmCalls: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

/** Path → sha256 of every file under `dir` (empty when it does not exist). */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, full)] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
  }
  return out;
}

function realJob(projects: string[] = ["alpha"], overrides: Partial<RetentionJobDeps> = {}) {
  return createRetentionJob({
    layout,
    files: createRetentionFiles(),
    history: new SystemJobRunHistoryStore({ dataDir }),
    listProjects: () => projects,
    liveSessionKeys: () => [],
    now: () => NOW,
    logger,
    ...overrides,
  });
}

/** alpha: 25 fresh + 1 old memory.md snapshots, an unknown name, quarantines, history. Global: one quarantine + history. */
function seedState(): { gone: string[] } {
  const alpha = layout.projectState("alpha");
  const gone: string[] = [];
  for (let i = 0; i < 25; i += 1) {
    const file = path.join(alpha.snapshotsDir, `pre-write-${1000 + i}-memory.md`);
    write(file, `m${i}`, (25 - i) * 60_000);
    if (i < 5) gone.push(file);
  }
  const oldTodo = path.join(alpha.snapshotsDir, "pre-write-1-todo.md");
  write(oldTodo, "t", 31 * DAY);
  gone.push(oldTodo);
  write(path.join(alpha.snapshotsDir, "notes.txt"), "?", 400 * DAY);
  // T-1235: the cron file's copies hold the user's schedules — never aged out (was: removed after 30 days).
  write(`${alpha.cronFile}.corrupt-${NOW - 31 * DAY}`, "{");
  write(`${alpha.cronFile}.rejected-${NOW - 31 * DAY}`, "{}");
  write(`${alpha.sessionStoreFile}.corrupt-${NOW - 29 * DAY}`, "{");
  const oldGlobal = `${layout.systemJobsFile}.corrupt-${NOW - 60 * DAY}`;
  write(oldGlobal, "{");
  gone.push(oldGlobal);
  const store = new SystemJobRunHistoryStore({ dataDir });
  store.append("alpha", historyLine(NOW - 100 * DAY, "alpha"));
  store.append("alpha", historyLine(NOW - DAY, "alpha"));
  store.append(undefined, historyLine(NOW - 95 * DAY));
  return { gone };
}

beforeEach(() => {
  dataDir = makeTempDir("retention-job-");
  layout = dataLayout(dataDir);
  logger = new InMemoryStructuredLogger();
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(dataDir);
});

describe("작업 정의", () => {
  it("PM-25 보존 정리는 needs none 순수 코드 작업이다", async () => {
    seedState();
    const job = realJob();
    expect(job).toMatchObject({ id: "state-retention", scope: "global", needs: "none", schedule: { kind: "cron", expr: "30 4 * * *" } });
    const home = layout.projectHome("alpha");
    write(path.join(home, "PROJECT.md"), "p", 400 * DAY);
    write(path.join(home, "skills", "x", "SKILL.md"), "s", 400 * DAY);
    const before = tree(home);
    // ctx.llm throws: finishing proves the model was never called.
    await expect(job.run(ctx, signal())).resolves.toMatchObject({ outcome: "done" });
    expect(tree(home)).toEqual(before);
  });
});

describe("지운 목록 로그", () => {
  it("J3 지운 목록 로그 — 규칙·범위마다 한 줄, 상태 폴더 기준 상대 경로", async () => {
    const { gone } = seedState();
    await realJob().run(ctx, signal());
    const removedLogs = events("system_jobs.retention.removed");
    const files = removedLogs.flatMap((e) => (e["files"] as string[] | undefined) ?? []);
    expect(files.sort()).toEqual(gone.map((g) => path.relative(layout.stateDir, g)).sort());
    expect(files.every((f) => !path.isAbsolute(f) && !f.startsWith(".."))).toBe(true);
    expect(JSON.stringify(removedLogs)).not.toContain(dataDir);
    const snap = removedLogs.find((e) => e["rule"] === "snapshots" && e["projectId"] === "alpha");
    expect(snap).toMatchObject({ count: 6 });
    expect(removedLogs.filter((e) => e["rule"] === "run-history").map((e) => e["lines"])).toEqual([1, 1]);
    expect(events("system_jobs.retention.unknown_snapshots")).toEqual([expect.objectContaining({ projectId: "alpha", count: 1 })]);
  });

  it("지울 것이 없으면 nothing", async () => {
    const result = await realJob().run(ctx, signal());
    expect(result).toMatchObject({ outcome: "nothing", summary: "delete: 0 files · 0 history lines" });
  });
});

describe("삭제", () => {
  it("J4 계획에 오른 파일만 사라지고, 이력은 정리되며, 두 번째 실행은 할 일 없음", async () => {
    const { gone } = seedState();
    const before = tree(layout.stateDir);
    const result = await realJob().run(ctx, signal());
    // T-1235: 8 → 7 — the old `cron.json.corrupt-*` is no longer removed.
    expect(result.summary).toBe("delete: 7 files · 2 history lines");
    const goneRel = new Set(gone.map((g) => path.relative(layout.stateDir, g)));
    const after = tree(layout.stateDir);
    const historyRel = [layout.projectState("alpha").systemJobRunsFile, layout.systemJobRunsFile].map((f) => path.relative(layout.stateDir, f));
    for (const rel of Object.keys(before)) {
      if (goneRel.has(rel)) expect(after[rel]).toBeUndefined();
      else if (!historyRel.includes(rel)) expect(after[rel]).toBe(before[rel]);
    }
    const history = new SystemJobRunHistoryStore({ dataDir });
    expect(history.read("alpha")).toHaveLength(1);
    expect(history.read(undefined)).toHaveLength(0);
    await expect(realJob().run(ctx, signal())).resolves.toMatchObject({ outcome: "nothing" });
  });

  it("WM-03 보존 정리는 집의 파일을 지우지 않는다", async () => {
    seedState();
    const home = layout.projectHome("alpha");
    write(path.join(home, "pre-write-1-PROJECT.md"), "x", 400 * DAY);
    write(path.join(home, `cron.json.corrupt-${NOW - 400 * DAY}`), "x", 400 * DAY);
    write(path.join(home, "memory", "logs", "2026-01-01.md"), "log", 300 * DAY);
    write(path.join(layout.sharedDir, "alpha", "pre-write-1-memory.md"), "x", 400 * DAY);
    write(path.join(layout.configDir, `sponge.config.json.corrupt-${NOW - 400 * DAY}`), "x", 400 * DAY);
    write(path.join(path.dirname(layout.gatewayLogFile), "old.log"), "x", 400 * DAY);
    const outside = [layout.projectsDir, layout.sharedDir, layout.configDir, path.dirname(layout.gatewayLogFile)];
    const before = outside.map(tree);
    await realJob().run(ctx, signal());
    expect(outside.map(tree)).toEqual(before);
  });

  it("WM-04 보존 정리는 state/ 밖·transcript·보관본의 파일을 하나도 지우지 않는다", async () => {
    seedState();
    const alpha = layout.projectState("alpha");
    write(path.join(alpha.transcriptsDir, "s1.jsonl"), "{}", 400 * DAY);
    write(path.join(alpha.transcriptsDir, `pre-write-1-memory.md`), "x", 400 * DAY);
    const archive = layout.projectArchive("old", "1");
    write(path.join(archive.stateDir, "snapshots", "pre-write-1-memory.md"), "x", 400 * DAY);
    write(path.join(archive.stateDir, `cron.json.corrupt-${NOW - 400 * DAY}`), "x", 400 * DAY);
    const kept = [alpha.transcriptsDir, layout.archiveDir];
    const before = kept.map(tree);
    const files = createRetentionFiles();
    const removed: string[] = [];
    const job = realJob(["alpha"], {
      files: { ...files, removeFile: (p) => (removed.push(p), files.removeFile(p)) },
    });
    await job.run(ctx, signal());
    expect(kept.map(tree)).toEqual(before);
    expect(removed.length).toBeGreaterThan(0);
    expect(removed.every((p) => p.startsWith(layout.stateDir + path.sep) && !p.startsWith(layout.archiveDir) && !p.startsWith(alpha.transcriptsDir))).toBe(true);
  });
});

describe("경계와 오류 격리", () => {
  it("J5 한 프로젝트의 목록이 실패해도 나머지는 끝나고 경고 한 줄", async () => {
    seedState();
    const beta = layout.projectState("beta");
    const betaOld = path.join(beta.snapshotsDir, "pre-write-1-memory.md");
    write(betaOld, "b", 40 * DAY);
    const files = createRetentionFiles();
    const job = realJob(["alpha", "beta"], {
      files: {
        ...files,
        listFiles: (dir, root) => {
          if (dir.startsWith(layout.projectState("alpha").dir)) throw new Error("disk says no");
          return files.listFiles(dir, root);
        },
      },
    });
    const result = await job.run(ctx, signal());
    expect(result.outcome).toBe("done");
    expect(fs.existsSync(betaOld)).toBe(false);
    expect(fs.existsSync(`${layout.systemJobsFile}.corrupt-${NOW - 60 * DAY}`)).toBe(false);
    const warns = events("system_jobs.retention.scope_failed");
    expect(warns.length).toBeGreaterThan(0);
    expect(warns.every((w) => w["projectId"] === "alpha")).toBe(true);
  });

  it("J6 계획이 state/ 밖 경로를 내도 지우지 않고 경고", async () => {
    const removeFile = vi.fn();
    // A project name that walks out of the state folder through the layout is refused by the layout itself;
    // here the listing hands back a name that would only be outside if joined wrongly — the guard still holds.
    const job = createRetentionJob({
      layout: { ...layout, projectState: (name: string) => ({ ...layout.projectState(name), snapshotsDir: layout.projectHome(name) }) },
      files: {
        listFiles: () => [{ name: "pre-write-1-memory.md", mtimeMs: NOW - 40 * DAY }],
        listFolders: () => [],
        removeFile,
        removeFolder: vi.fn(),
      },
      history: { prune: () => 0 },
      listProjects: () => ["alpha"],
      liveSessionKeys: () => [],
      now: () => NOW,
      logger,
    });
    await job.run(ctx, signal());
    expect(removeFile).not.toHaveBeenCalled();
    expect(events("system_jobs.retention.outside_state").length).toBeGreaterThan(0);
  });

  it("J7 state/projects/<p> 가 밖 폴더로의 링크면 그 밖 폴더 파일은 남는다", async () => {
    const outside = path.join(dataDir, "elsewhere");
    write(path.join(outside, "snapshots", "pre-write-1-memory.md"), "x", 400 * DAY);
    write(path.join(outside, `cron.json.corrupt-${NOW - 400 * DAY}`), "x");
    fs.mkdirSync(layout.projectStatesDir, { recursive: true });
    fs.symlinkSync(outside, layout.projectState("linked").dir);
    const fine = path.join(layout.projectState("fine").snapshotsDir, "pre-write-1-memory.md");
    write(fine, "x", 400 * DAY);
    const before = tree(outside);
    await realJob(["linked", "fine"]).run(ctx, signal());
    expect(tree(outside)).toEqual(before);
    expect(fs.existsSync(fine)).toBe(false);
    const warns = events("system_jobs.retention.scope_failed");
    expect(warns.length).toBeGreaterThan(0);
    expect(warns.every((w) => w["projectId"] === "linked")).toBe(true);
  });

  it("J10 모르는 스냅샷 이름은 개수만 로그에 남고 delete 모드에서도 남는다", async () => {
    const unknown = path.join(layout.projectState("alpha").snapshotsDir, "notes.txt");
    write(unknown, "?", 400 * DAY);
    await realJob().run(ctx, signal());
    expect(fs.existsSync(unknown)).toBe(true);
    expect(events("system_jobs.retention.unknown_snapshots")).toEqual([expect.objectContaining({ projectId: "alpha", count: 1 })]);
  });

  it("J8 listProjects 에 없는 상태 폴더는 건드리지 않는다", async () => {
    const stray = path.join(layout.projectState("moving").snapshotsDir, "pre-write-1-memory.md");
    write(stray, "x", 400 * DAY);
    await realJob([]).run(ctx, signal());
    expect(fs.existsSync(stray)).toBe(true);
  });

  it("T-1235 RET-Q1 오래된 cron.json.corrupt-·.rejected- 는 계획에 없고 실행 뒤에도 남는다", async () => {
    const alpha = layout.projectState("alpha");
    const copies = [`${alpha.cronFile}.corrupt-${NOW - 400 * DAY}`, `${alpha.cronFile}.rejected-${NOW - 400 * DAY}`];
    for (const file of copies) write(file, "{}", 400 * DAY);
    await realJob().run(ctx, signal());
    for (const file of copies) expect(fs.existsSync(file)).toBe(true);
    const removed = events("system_jobs.retention.removed").flatMap((e) => (e["files"] as string[] | undefined) ?? []);
    expect(removed.some((f) => f.includes("cron.json."))).toBe(false);
  });

  it("T-1235 RET-Q2 세션 저장소·시스템 작업 상태의 오래된 .corrupt- 는 지금처럼 지워진다", async () => {
    const alpha = layout.projectState("alpha");
    const old = [`${alpha.sessionStoreFile}.corrupt-${NOW - 31 * DAY}`, `${alpha.systemJobsFile}.corrupt-${NOW - 31 * DAY}`, `${layout.systemJobsFile}.corrupt-${NOW - 31 * DAY}`];
    for (const file of old) write(file, "{");
    await realJob().run(ctx, signal());
    for (const file of old) expect(fs.existsSync(file)).toBe(false);
  });
});

describe("격리본 이름은 data-layout 목록에서 (T-1229)", () => {
  it("QF-R1 사용자 데이터를 담은 파일의 격리본은 기간이 지나도 남는다", async () => {
    const alpha = layout.projectState("alpha");
    const old = NOW - 60 * DAY;
    const kept = [alpha.cronFile, alpha.missedInboxFile, alpha.rollbackCandidatesFile, alpha.conversationListFile].map(
      (file) => `${file}.corrupt-${old}`,
    );
    for (const file of kept) write(file, "{");
    await realJob().run(ctx, signal());
    for (const file of kept) expect(fs.existsSync(file), file).toBe(true);
  });

  it("QF-R2 다시 만들어지는 상태 파일의 격리본은 기간이 지나면 지우고 기간 안이면 남긴다", async () => {
    const alpha = layout.projectState("alpha");
    const bases = [
      alpha.sessionStoreFile,
      alpha.systemJobsFile,
      alpha.cronLastRunFile,
      alpha.cronWatchFile,
      layout.systemJobsFile,
      layout.profilesFile,
    ];
    const old = bases.map((file) => `${file}.corrupt-${NOW - 60 * DAY}`);
    const fresh = bases.map((file) => `${file}.corrupt-${NOW - DAY}`);
    for (const file of [...old, ...fresh]) write(file, "{");
    await realJob().run(ctx, signal());
    for (const file of old) expect(fs.existsSync(file), file).toBe(false);
    for (const file of fresh) expect(fs.existsSync(file), file).toBe(true);
  });
});

describe("끝난 세션의 복구 지점 (T-1749)", () => {
  const LIVE = "project:alpha:cli";
  const ENDED = "project:alpha:cron:gone";

  const pointDir = (project: string, key: string): string =>
    path.join(layout.projectState(project).skeletonRestoreDir, skeletonPointFolderName(key));

  /** A point folder holding one file, without a project home behind it. */
  function seedPoint(project: string, key: string): string {
    const dir = pointDir(project, key);
    write(path.join(dir, "memory.md"), "m");
    return dir;
  }

  /** A point taken by the real class, so its files are hard links of the home's. */
  function takePoint(project: string, key: string): string {
    const dir = pointDir(project, key);
    new SkeletonRestorePoint({ home: layout.projectHome(project), pointDir: dir }).take(skeletonRestoreScope([]));
    return dir;
  }

  const removedPoints = () => events("system_jobs.retention.removed").filter((e) => e["rule"] === "skeleton-points");

  it("SKP-14 나이와 상관없이 살아 있는 세션의 지점만 남기고, 지점이 아닌 것은 건드리지 않는다", async () => {
    write(path.join(layout.projectHome("alpha"), "memory.md"), "facts");
    const live = takePoint("alpha", LIVE);
    const ended = takePoint("alpha", ENDED);
    const points = layout.projectState("alpha").skeletonRestoreDir;
    const old = new Date(NOW - 400 * DAY);
    fs.utimesSync(live, old, old);
    fs.mkdirSync(path.join(points, "notes"));
    fs.writeFileSync(path.join(points, "file"), "f");
    fs.symlinkSync(live, path.join(points, "0123456789abcdef"));

    const result = await realJob(["alpha"], { liveSessionKeys: () => [LIVE] }).run(ctx, signal());

    expect(result.outcome).toBe("done");
    expect(fs.readdirSync(points).sort()).toEqual(["0123456789abcdef", "file", "notes", path.basename(live)].sort());
    expect(fs.readFileSync(path.join(live, "memory.md"), "utf-8")).toBe("facts");
    expect(removedPoints()).toEqual([
      expect.objectContaining({
        projectId: "alpha",
        count: 1,
        files: [`projects/alpha/skeleton-restore/${path.basename(ended)}`],
      }),
    ]);
    const logged = JSON.stringify(removedPoints());
    expect(logged).not.toContain(ENDED);
    expect(logged).not.toContain(dataDir);
  });

  it("WM-03 WM-04 SKP-16 지점을 지워도 하드 링크된 집의 원본은 내용·inode 가 그대로다", async () => {
    const home = layout.projectHome("alpha");
    const originals = ["memory.md", "todo.md", path.join("memory", "logs", "2026-10-01.md")].map((rel) => path.join(home, rel));
    for (const file of originals) write(file, `content of ${path.basename(file)}`);
    const ended = takePoint("alpha", ENDED);
    expect(fs.statSync(originals[0]!).nlink).toBe(2);
    const before = tree(home);
    const inodes = originals.map((file) => fs.statSync(file).ino);

    await realJob().run(ctx, signal());

    expect(fs.existsSync(ended)).toBe(false);
    expect(tree(home)).toEqual(before);
    expect(originals.map((file) => fs.statSync(file).ino)).toEqual(inodes);
    expect(originals.map((file) => fs.statSync(file).nlink)).toEqual([1, 1, 1]);
  });

  it("SKP-17 살아 있는 키를 못 읽으면 지점은 하나도 지우지 않고 경고하며, 나머지 규칙은 그대로 돈다", async () => {
    const { gone } = seedState();
    const point = seedPoint("alpha", ENDED);
    const result = await realJob(["alpha"], {
      liveSessionKeys: () => {
        throw new Error("no executor");
      },
    }).run(ctx, signal());
    expect(fs.existsSync(path.join(point, "memory.md"))).toBe(true);
    expect(events("system_jobs.retention.scope_failed")).toEqual([
      expect.objectContaining({ rule: "skeleton-points", projectId: "alpha" }),
    ]);
    expect(gone.filter((file) => fs.existsSync(file))).toEqual([]);
    expect(result).toMatchObject({ outcome: "done", summary: "delete: 7 files · 2 history lines" });
  });

  it("SKP-18 한 프로젝트에서 키를 못 읽어도 다음 프로젝트는 처리한다", async () => {
    const alpha = seedPoint("alpha", ENDED);
    const beta = seedPoint("beta", ENDED);
    let calls = 0;
    await realJob(["alpha", "beta"], {
      liveSessionKeys: () => {
        calls += 1;
        if (calls === 1) throw new Error("not yet");
        return [];
      },
    }).run(ctx, signal());
    expect(fs.existsSync(alpha)).toBe(true);
    expect(fs.existsSync(beta)).toBe(false);
    expect(events("system_jobs.retention.scope_failed").map((e) => e["projectId"])).toEqual(["alpha"]);
  });

  it("SKP-19 프로젝트마다 나열 → 키 → 삭제가 한 번에 이어지고, 나열 뒤 생긴 지점은 남는다", async () => {
    seedPoint("alpha", ENDED);
    seedPoint("beta", ENDED);
    const files = createRetentionFiles();
    const steps: string[] = [];
    const projectOf = (target: string): string => path.relative(layout.projectStatesDir, target).split(path.sep)[0]!;
    const late: string[] = [];
    let listing = "";
    await realJob(["alpha", "beta"], {
      files: {
        ...files,
        listFolders: (dir, root) => {
          // Only the restore point listings: the browser step log rule (T-1868) lists its own day folders too.
          if (path.basename(dir) !== path.basename(layout.projectState("alpha").skeletonRestoreDir)) return files.listFolders(dir, root);
          listing = projectOf(dir);
          steps.push(`list ${listing}`);
          return files.listFolders(dir, root);
        },
        removeFolder: (target) => {
          steps.push(`remove ${projectOf(target)}`);
          files.removeFolder(target);
        },
      },
      liveSessionKeys: () => {
        const project = listing;
        steps.push(`keys ${project}`);
        queueMicrotask(() => steps.push(`tick ${project}`));
        late.push(seedPoint(project, "project:late:cli"));
        return [];
      },
    }).run(ctx, signal());

    for (const project of ["alpha", "beta"]) {
      const own = steps.filter((step) => step.endsWith(` ${project}`));
      expect(own).toEqual([`list ${project}`, `keys ${project}`, `remove ${project}`, `tick ${project}`]);
    }
    expect(late).toHaveLength(2);
    expect(late.filter((dir) => !fs.existsSync(dir))).toEqual([]);
  });

  it("SKP-20 지점이 없으면 키를 묻지 않고, 할 일도 로그도 없다", async () => {
    fs.mkdirSync(layout.projectState("empty").skeletonRestoreDir, { recursive: true });
    const liveSessionKeys = vi.fn((): string[] => {
      throw new Error("must not be asked");
    });
    const result = await realJob(["none", "empty"], { liveSessionKeys }).run(ctx, signal());
    expect(liveSessionKeys).not.toHaveBeenCalled();
    expect(events("system_jobs.retention.scope_failed")).toEqual([]);
    expect(removedPoints()).toEqual([]);
    expect(result).toEqual({ outcome: "nothing", summary: "delete: 0 files · 0 history lines" });
  });

  it("SKP-21 요약은 지점을 지웠을 때만 개수를 붙이고 파일 수에는 넣지 않는다", async () => {
    const seedAged = (): void => {
      write(path.join(layout.projectState("alpha").snapshotsDir, "pre-write-1-memory.md"), "x", 40 * DAY);
      new SystemJobRunHistoryStore({ dataDir }).append("alpha", historyLine(NOW - 100 * DAY, "alpha"));
    };
    const seedTwo = (): void => {
      seedPoint("alpha", ENDED);
      seedPoint("alpha", "project:alpha:cli:old");
    };
    const run = () => realJob().run(ctx, signal());

    seedTwo();
    expect(await run()).toEqual({ outcome: "done", summary: "delete: 0 files · 0 history lines · 2 restore points" });
    expect(await run()).toMatchObject({ outcome: "nothing" });

    seedAged();
    seedTwo();
    expect(await run()).toEqual({ outcome: "done", summary: "delete: 1 files · 1 history lines · 2 restore points" });
    expect(await run()).toMatchObject({ outcome: "nothing" });

    seedAged();
    expect(await run()).toEqual({ outcome: "done", summary: "delete: 1 files · 1 history lines" });
  });

  it("WM-04 SKP-22 보관본과 목록에 없는 상태 폴더의 지점은 건드리지 않는다", async () => {
    const name = skeletonPointFolderName(ENDED);
    const archive = layout.projectArchive("old", "1");
    write(path.join(archive.stateDir, "skeleton-restore", name, "memory.md"), "a");
    seedPoint("stray", ENDED);
    const current = seedPoint("alpha", ENDED);
    const kept = [layout.archiveDir, layout.projectState("stray").dir];
    const before = kept.map(tree);
    expect(before.every((files) => Object.keys(files).length === 1)).toBe(true);
    await realJob(["alpha"]).run(ctx, signal());
    expect(fs.existsSync(current)).toBe(false);
    expect(kept.map(tree)).toEqual(before);
  });

  it("SKP-23 지점 하나를 못 지워도 나머지는 지우고, 지운 것만 센다", async () => {
    const dirs = [seedPoint("alpha", ENDED), seedPoint("alpha", "project:alpha:cli:old")].sort();
    const files = createRetentionFiles();
    const result = await realJob(["alpha"], {
      files: {
        ...files,
        removeFolder: (target) => {
          if (target === dirs[0]) throw new Error("busy");
          files.removeFolder(target);
        },
      },
    }).run(ctx, signal());
    expect(dirs.map((dir) => fs.existsSync(dir))).toEqual([true, false]);
    expect(events("system_jobs.retention.remove_failed")).toEqual([
      expect.objectContaining({ rule: "skeleton-points", projectId: "alpha" }),
    ]);
    expect(removedPoints()).toEqual([expect.objectContaining({ count: 1 })]);
    expect(result.summary).toBe("delete: 0 files · 0 history lines · 1 restore points");
  });

  it("SKP-12 지점 폴더나 프로젝트 상태 폴더가 밖으로 가는 링크면 밖은 그대로, 정상 프로젝트는 처리한다", async () => {
    const name = skeletonPointFolderName(ENDED);
    const outside = path.join(dataDir, "elsewhere");
    write(path.join(outside, "points", name, "memory.md"), "x");
    write(path.join(outside, "state", "skeleton-restore", name, "memory.md"), "x");
    fs.mkdirSync(layout.projectState("pointlink").dir, { recursive: true });
    fs.symlinkSync(path.join(outside, "points"), layout.projectState("pointlink").skeletonRestoreDir);
    fs.symlinkSync(path.join(outside, "state"), layout.projectState("statelink").dir);
    const fine = seedPoint("fine", ENDED);
    const before = tree(outside);
    await realJob(["pointlink", "statelink", "fine"]).run(ctx, signal());
    expect(tree(outside)).toEqual(before);
    expect(fs.existsSync(fine)).toBe(false);
    const failed = events("system_jobs.retention.scope_failed");
    expect(failed.filter((e) => e["rule"] === "skeleton-points").map((e) => e["projectId"])).toEqual(["pointlink", "statelink"]);
    expect(failed.some((e) => e["projectId"] === "fine")).toBe(false);
  });

  it("SKP-13 레이아웃이 집을 가리켜도 지우지 않고 경고한다", async () => {
    const removeFolder = vi.fn();
    await realJob(["alpha"], {
      layout: { ...layout, projectState: (name: string) => ({ ...layout.projectState(name), skeletonRestoreDir: layout.projectHome(name) }) },
      files: { listFiles: () => [], listFolders: () => [skeletonPointFolderName(ENDED)], removeFile: vi.fn(), removeFolder },
    }).run(ctx, signal());
    expect(removeFolder).not.toHaveBeenCalled();
    expect(events("system_jobs.retention.outside_state").length).toBeGreaterThan(0);
  });

  it("SKP-31 살아 있는 세션 목록 없이는 잡의 재료가 되지 않는다(타입 검사)", () => {
    const { liveSessionKeys: _omitted, ...rest }: RetentionJobDeps = {
      layout,
      files: createRetentionFiles(),
      history: { prune: () => 0 },
      listProjects: () => [],
      liveSessionKeys: () => [],
    };
    // @ts-expect-error liveSessionKeys is required
    const deps: RetentionJobDeps = rest;
    expect("liveSessionKeys" in deps).toBe(false);
  });
});

describe("브라우저 단계 로그 날짜 폴더 (T-1868)", () => {
  const STEP_NOW = Date.parse("2026-12-12T00:00:00.000Z");
  const stepJob = (projects: string[] = ["alpha"], overrides: Partial<RetentionJobDeps> = {}) =>
    realJob(projects, { now: () => STEP_NOW, ...overrides });
  const day = (project: string, name: string) => path.join(layout.projectState(project).browserStepsDir, name);

  it("A1 A6 7일 지난 날짜 폴더째 지우고, 나머지·날짜 아닌 폴더는 남긴다 — 요약과 지운 목록 로그", async () => {
    write(path.join(day("alpha", "2026-11-20"), "10-00-00-000.jpg"), "a");
    write(path.join(day("alpha", "2026-11-20"), "10-00-01-000.jpg"), "b");
    write(path.join(day("alpha", "2026-12-10"), "10-00-00-000.jpg"), "c");
    write(path.join(day("alpha", "keep-me"), "x.jpg"), "d");
    const result = await stepJob().run(ctx, signal());
    expect(fs.existsSync(day("alpha", "2026-11-20"))).toBe(false);
    expect(fs.existsSync(path.join(day("alpha", "2026-12-10"), "10-00-00-000.jpg"))).toBe(true);
    expect(fs.existsSync(path.join(day("alpha", "keep-me"), "x.jpg"))).toBe(true);
    expect(result).toMatchObject({ outcome: "done" });
    expect(String((result as { summary?: string }).summary)).toContain(" · 1 browser step days");
    const removed = events("system_jobs.retention.removed").filter((e) => e["rule"] === "browser-steps");
    expect(removed).toEqual([
      expect.objectContaining({ projectId: "alpha", count: 1, files: [path.join("projects", "alpha", "browser-steps", "2026-11-20")] }),
    ]);
  });

  it("A2 단계 로그가 없거나 지울 날짜가 없으면 경고 없이, 요약에 꼬리가 없다", async () => {
    const none = await stepJob().run(ctx, signal());
    expect(none).toMatchObject({ outcome: "nothing", summary: "delete: 0 files · 0 history lines" });
    write(path.join(day("alpha", "2026-12-11"), "a.jpg"), "a");
    const fresh = await stepJob().run(ctx, signal());
    expect(String((fresh as { summary?: string }).summary)).not.toContain("browser step");
    expect(logger.snapshot().filter((e) => e.level === "warn")).toEqual([]);
  });

  it("WM-02 WM-03 A3 집의 화면 파일·집 아래 같은 이름 폴더는 지우지 않는다", async () => {
    const home = layout.projectHome("alpha");
    write(path.join(home, "browser", "screenshots", "old.png"), "p", 400 * DAY);
    write(path.join(home, "browser-steps", "2020-01-01", "x.jpg"), "x", 400 * DAY);
    const before = tree(home);
    await stepJob().run(ctx, signal());
    expect(tree(home)).toEqual(before);
  });

  it("WM-04 A4 보관본과 listProjects 에 없는 상태 폴더의 단계 로그는 그대로", async () => {
    const archived = path.join(layout.archiveDir, "gone-1", "state", "browser-steps", "2020-01-01", "x.jpg");
    write(archived, "x");
    const stray = path.join(day("moving", "2020-01-01"), "x.jpg");
    write(stray, "x");
    await stepJob(["alpha"]).run(ctx, signal());
    expect(fs.existsSync(archived)).toBe(true);
    expect(fs.existsSync(stray)).toBe(true);
  });

  it("A5 단계 로그 폴더가 state 밖으로의 링크면 밖 파일은 남고, 다른 프로젝트는 처리된다", async () => {
    const outside = path.join(dataDir, "elsewhere");
    write(path.join(outside, "2020-01-01", "x.jpg"), "x");
    fs.mkdirSync(layout.projectState("linked").dir, { recursive: true });
    fs.symlinkSync(outside, layout.projectState("linked").browserStepsDir);
    write(path.join(day("fine", "2020-01-01"), "x.jpg"), "x");
    const before = tree(outside);
    await stepJob(["linked", "fine"]).run(ctx, signal());
    expect(tree(outside)).toEqual(before);
    expect(fs.existsSync(day("fine", "2020-01-01"))).toBe(false);
    const warns = logger.snapshot().filter((e) => e.level === "warn" && e["rule"] === "browser-steps");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ projectId: "linked" });
  });

  it("A7 한 폴더 삭제가 실패해도 나머지는 지우고, 개수는 실제로 지운 것만", async () => {
    write(path.join(day("alpha", "2020-01-01"), "x.jpg"), "x");
    write(path.join(day("alpha", "2020-01-02"), "x.jpg"), "x");
    const real = createRetentionFiles();
    const files = {
      ...real,
      removeFolder: (folder: string) => {
        if (folder.endsWith("2020-01-01")) throw new Error("busy");
        real.removeFolder(folder);
      },
    };
    const result = await stepJob(["alpha"], { files }).run(ctx, signal());
    expect(fs.existsSync(day("alpha", "2020-01-01"))).toBe(true);
    expect(fs.existsSync(day("alpha", "2020-01-02"))).toBe(false);
    expect(String((result as { summary?: string }).summary)).toContain(" · 1 browser step days");
    expect(events("system_jobs.retention.remove_failed")).toEqual([expect.objectContaining({ rule: "browser-steps", projectId: "alpha" })]);
  });

  it("A8 두 번째 실행은 할 일 없음", async () => {
    write(path.join(day("alpha", "2026-11-20"), "x.jpg"), "x");
    await stepJob().run(ctx, signal());
    await expect(stepJob().run(ctx, signal())).resolves.toMatchObject({ outcome: "nothing" });
  });

  // T-2231 — 사용자가 보낸 사진의 날짜 폴더.
  const shots = (project: string, name: string) => path.join(layout.projectState(project).turnPicturesDir, name);

  it("RJ1·RJ6 7일 지난 사진 폴더만 지우고, 두 번째 실행은 할 일이 없다 (T-2231)", async () => {
    write(path.join(shots("alpha", "2026-11-20"), "10-00-00-000-00000000.jpg"), "a");
    write(path.join(shots("alpha", "2026-11-20"), "10-00-01-000-00000000.png"), "b");
    write(path.join(shots("alpha", "2026-12-10"), "10-00-00-000-00000000.jpg"), "c");
    write(path.join(shots("alpha", "keep-me"), "x.jpg"), "d");
    const result = await stepJob().run(ctx, signal());
    expect(fs.readdirSync(layout.projectState("alpha").turnPicturesDir).sort()).toEqual(["2026-12-10", "keep-me"]);
    expect(result).toMatchObject({ outcome: "done", summary: "delete: 0 files · 0 history lines · 1 picture days" });
    expect(events("system_jobs.retention.removed")).toEqual([
      expect.objectContaining({ rule: "turn-pictures", projectId: "alpha", count: 1, files: [path.join("projects", "alpha", "turn-pictures", "2026-11-20")] }),
    ]);
    await expect(stepJob().run(ctx, signal())).resolves.toMatchObject({ outcome: "nothing", summary: "delete: 0 files · 0 history lines" });
    expect(logger.snapshot().filter((e) => e.level === "warn")).toEqual([]);
  });

  it("RJ3 화면 기록과 사진의 수가 섞이지 않는다 (T-2231)", async () => {
    write(path.join(day("alpha", "2026-11-20"), "x.jpg"), "x");
    for (const name of ["2026-11-20", "2026-11-21"]) write(path.join(shots("alpha", name), "x.jpg"), "x");
    const result = await stepJob().run(ctx, signal());
    expect(String((result as { summary?: string }).summary)).toContain(" · 1 browser step days · 2 picture days");
  });

  it("WM-03 WM-04 RJ4 집·보관본·목록에 없는 상태 폴더의 사진은 그대로 (T-2231)", async () => {
    const kept = [
      path.join(layout.projectHome("alpha"), "turn-pictures", "2020-01-01", "x.jpg"),
      path.join(layout.archiveDir, "gone-1", "state", "turn-pictures", "2020-01-01", "x.jpg"),
      path.join(shots("moving", "2020-01-01"), "x.jpg"),
    ];
    for (const file of kept) write(file, "x", 400 * DAY);
    await stepJob(["alpha"]).run(ctx, signal());
    for (const file of kept) expect(fs.existsSync(file), file).toBe(true);
  });

  it("RJ5·RJ6 state 밖으로 가는 링크는 따라가지 않고, 한 폴더의 실패가 나머지를 막지 않는다 (T-2231)", async () => {
    const outside = path.join(dataDir, "elsewhere-pictures");
    write(path.join(outside, "2020-01-01", "x.jpg"), "x");
    fs.mkdirSync(layout.projectState("linked").dir, { recursive: true });
    fs.symlinkSync(outside, layout.projectState("linked").turnPicturesDir);
    for (const name of ["2020-01-01", "2020-01-02"]) write(path.join(shots("fine", name), "x.jpg"), "x");
    const real = createRetentionFiles();
    const files = {
      ...real,
      removeFolder: (folder: string) => {
        if (folder.endsWith("2020-01-01")) throw new Error("busy");
        real.removeFolder(folder);
      },
    };
    const result = await stepJob(["linked", "fine"], { files }).run(ctx, signal());
    expect(fs.existsSync(path.join(outside, "2020-01-01", "x.jpg"))).toBe(true);
    expect(fs.readdirSync(layout.projectState("fine").turnPicturesDir)).toEqual(["2020-01-01"]);
    expect(String((result as { summary?: string }).summary)).toContain(" · 1 picture days");
  });

  // T-2398 — 사용자가 보낸 파일의 날짜 폴더.
  const received = (project: string, name: string) => path.join(layout.projectState(project).receivedFilesDir, name);

  it("T3 받은 파일과 사진의 지난 폴더만 지우고 요약에 따로 센다 (T-2398)", async () => {
    for (const name of ["2026-11-20", "2026-11-21", "2026-12-10", "keep-me"]) write(path.join(received("alpha", name), "report.pdf"), "x");
    write(path.join(shots("alpha", "2026-11-20"), "x.jpg"), "x");
    const result = await stepJob().run(ctx, signal());
    expect(result).toMatchObject({ outcome: "done", summary: "delete: 0 files · 0 history lines · 1 picture days · 2 received file days" });
    expect(fs.readdirSync(layout.projectState("alpha").receivedFilesDir).sort()).toEqual(["2026-12-10", "keep-me"]);
    expect(fs.readdirSync(layout.projectState("alpha").turnPicturesDir)).toEqual([]);
  });

  it("T4 WM-03 정리는 집의 같은 이름 폴더를 건드리지 않고, 링크를 따라가지 않는다 (T-2398)", async () => {
    const inHome = path.join(layout.projectHome("alpha"), "received-files", "2020-01-01", "a.txt");
    write(inHome, "x", 400 * DAY);
    const outside = path.join(dataDir, "elsewhere-files");
    write(path.join(outside, "2020-01-01", "x.pdf"), "x");
    fs.mkdirSync(layout.projectState("linked").dir, { recursive: true });
    fs.symlinkSync(outside, layout.projectState("linked").receivedFilesDir);
    await stepJob(["alpha", "linked"]).run(ctx, signal());
    expect(fs.existsSync(inHome)).toBe(true);
    expect(fs.existsSync(path.join(outside, "2020-01-01", "x.pdf"))).toBe(true);
  });
});
