import { SessionStoreFiles, ConversationListFiles } from "../../../src/platform/config/sessions/store.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeProject, type ProjectRemovalDeps } from "../../../src/app/projects/project-removal.js";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";

const KEYS = ["project:news:cli:main", "project:news:cron:j1"];

/** 호출 순서를 적는 대역. IO 없음. */
function makeDeps(over: Partial<ProjectRemovalDeps> = {}) {
  const calls: string[] = [];
  const logger = new InMemoryStructuredLogger();
  const deps: ProjectRemovalDeps = {
    store: {
      deleteProject: (name) => {
        calls.push(`deleteProject:${name}`);
        return { ok: true, archivedTo: `/d/state/archive/${name}-x`, unboundKeys: [] };
      },
    },
    settleWrites: async (projectId) => {
      calls.push(`settleWrites:${projectId}`);
    },
    listSessionKeys: (projectId) => {
      calls.push(`listSessionKeys:${projectId}`);
      return [...KEYS];
    },
    hasActiveRun: (key) => {
      calls.push(`hasActiveRun:${key}`);
      return false;
    },
    hasRunningJob: (projectId) => {
      calls.push(`hasRunningJob:${projectId}`);
      return false;
    },
    clearTranscript: (key) => void calls.push(`clearTranscript:${key}`),
    endSession: async (key) => {
      calls.push(`endSession:${key}`);
    },
    forgetSessions: (projectId) => void calls.push(`forgetSessions:${projectId}`),
    forgetStructureReverted: (projectId) => void calls.push(`forgetStructureReverted:${projectId}`),
    dropJobs: (projectId) => {
      calls.push(`dropJobs:${projectId}`);
      return 0;
    },
    logger,
    ...over,
  };
  const CLEANUP = ["clearTranscript", "endSession", "forgetSessions", "forgetStructureReverted", "dropJobs"];
  const cleanupCalls = (): string[] => calls.filter((call) => CLEANUP.includes(call.split(":")[0]!));
  return { deps, calls, logger, cleanupCalls };
}

describe("removeProject — 삭제 조율 (대역)", () => {
  it("RM-1 순서: 쓰기 대기 → 세션 키 수집 → 실행 중 검사 → 이동 → 정리, 결과는 저장소의 값 그대로", async () => {
    const { deps, calls } = makeDeps();

    const result = await removeProject(deps, "news");

    expect(result).toEqual({ ok: true, archivedTo: "/d/state/archive/news-x", unboundKeys: [] });
    const first = (prefix: string): number => calls.findIndex((call) => call.startsWith(prefix));
    expect(first("settleWrites")).toBe(0);
    expect(first("listSessionKeys")).toBeGreaterThan(first("settleWrites"));
    expect(first("hasActiveRun")).toBeGreaterThan(first("listSessionKeys"));
    expect(first("deleteProject")).toBeGreaterThan(first("hasRunningJob"));
    for (const step of ["clearTranscript", "endSession", "forgetSessions", "forgetStructureReverted", "dropJobs"]) {
      expect(first(step)).toBeGreaterThan(first("deleteProject"));
    }
  });

  it("RM-2 세션 키마다 대화 기록 비우기·세션 종료(셸 포함, T-1214)가 1회씩, 프로젝트 단위 정리는 1회씩", async () => {
    const { deps, cleanupCalls } = makeDeps();
    await removeProject(deps, "news");

    expect(cleanupCalls().sort()).toEqual(
      [
        ...KEYS.flatMap((key) => [`clearTranscript:${key}`, `endSession:${key}`]),
        "forgetSessions:news",
        "forgetStructureReverted:news",
        "dropJobs:news",
      ].sort(),
    );
  });

  it("RM-14 T-1214 세션 종료가 끝나야 삭제가 끝난다 — 세션 종료는 키마다 한 번 기다린다", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const ended: string[] = [];
    const { deps } = makeDeps({
      endSession: (key) => {
        ended.push(key);
        return gate;
      },
    });
    let done = false;
    const pending = removeProject(deps, "news").then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ended).toEqual(KEYS);
    expect(done).toBe(false);
    release();
    await pending;
    expect(done).toBe(true);
  });

  it("RM-15 T-1214 구조 되돌림 표시는 그 프로젝트 id 로만, 삭제가 성공했을 때만 지운다", async () => {
    const ok = makeDeps();
    await removeProject(ok.deps, "news");
    expect(ok.calls.filter((call) => call.startsWith("forgetStructureReverted"))).toEqual(["forgetStructureReverted:news"]);

    const failed = makeDeps({ store: { deleteProject: () => ({ ok: false, reason: "could not move: boom" }) } });
    await removeProject(failed.deps, "news");
    expect(failed.calls.some((call) => call.startsWith("forgetStructureReverted"))).toBe(false);
  });

  it("RM-3 이동이 실패하면 정리는 하나도 실행되지 않고, 사유는 저장소의 것이다 (R-8)", async () => {
    const { deps, cleanupCalls } = makeDeps({
      store: { deleteProject: () => ({ ok: false, reason: "could not move: boom" }) },
    });

    const result = await removeProject(deps, "news");

    expect(result).toEqual({ ok: false, kind: "failed", reason: "could not move: boom" });
    expect(cleanupCalls()).toEqual([]);
  });

  it("RM-4 끝나지 않은 run 이 있으면 거부하고 아무것도 옮기지 않는다 (R-9)", async () => {
    const { deps, calls, cleanupCalls } = makeDeps({ hasActiveRun: (key) => key === KEYS[1] });

    const result = await removeProject(deps, "news");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("refused");
      expect(result.reason.trim()).not.toBe("");
    }
    expect(calls.some((call) => call.startsWith("deleteProject"))).toBe(false);
    expect(cleanupCalls()).toEqual([]);
  });

  it("RM-5 run 은 없어도 그 프로젝트의 잡이 실행 중이면 거부한다", async () => {
    const { deps, calls, cleanupCalls } = makeDeps({ hasRunningJob: () => true });

    const result = await removeProject(deps, "news");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe("refused");
    expect(calls.some((call) => call.startsWith("deleteProject"))).toBe(false);
    expect(cleanupCalls()).toEqual([]);
  });

  it("R1·R2 T-425 거부는 무엇이 도는지 busy 로 알린다 — 영어 reason 은 그대로", async () => {
    const run = await removeProject(makeDeps({ hasActiveRun: (key) => key === KEYS[1] }).deps, "news");
    expect(run).toEqual({ ok: false, kind: "refused", busy: "run", reason: "project is busy (a run is in progress): news — try again when it ends" });
    const job = await removeProject(makeDeps({ hasRunningJob: () => true }).deps, "news");
    expect(job).toEqual({ ok: false, kind: "refused", busy: "job", reason: "project is busy (a scheduled job is running): news — try again when it ends" });
  });

  it("RM-6 쓰기 대기가 끝나기 전에는 수집·검사·이동이 일어나지 않는다 (D12)", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { deps, calls } = makeDeps({ settleWrites: () => gate });

    const pending = removeProject(deps, "news");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toEqual([]);

    release();
    await pending;
    expect(calls.some((call) => call.startsWith("deleteProject"))).toBe(true);
  });

  it("RM-7 실행 중 검사와 이동 사이에 await 가 없다 — 그 사이에 run 이 시작되지 못한다 (D12)", async () => {
    let runStarted = false;
    let seenAtMove: boolean | undefined;
    const { deps } = makeDeps({
      hasActiveRun: () => {
        queueMicrotask(() => {
          runStarted = true;
        });
        return false;
      },
      store: {
        deleteProject: () => {
          seenAtMove = runStarted;
          return { ok: true, unboundKeys: [] };
        },
      },
    });

    await removeProject(deps, "news");

    expect(seenAtMove).toBe(false);
  });

  it("RM-8 PM-10 정리 포트에는 그 프로젝트의 세션 키만 넘어간다", async () => {
    const all = [...KEYS, "project:news2:cli:main"];
    const { deps, cleanupCalls } = makeDeps({
      listSessionKeys: (projectId) => all.filter((key) => key.startsWith(`project:${projectId}:`)),
    });

    await removeProject(deps, "news");

    expect(cleanupCalls().some((call) => call.includes("news2"))).toBe(false);
  });

  it("RM-9 정리는 이동 전에 모은 세션 키로 돈다 — 이동 뒤에는 수집이 빈 목록이어도", async () => {
    let moved = false;
    const { deps, cleanupCalls } = makeDeps({
      listSessionKeys: () => (moved ? [] : [...KEYS]),
      store: {
        deleteProject: () => {
          moved = true;
          return { ok: true, unboundKeys: [] };
        },
      },
    });

    await removeProject(deps, "news");

    expect(cleanupCalls().filter((call) => call.startsWith("clearTranscript"))).toHaveLength(KEYS.length);
  });

  it("RM-10 정리 한 단계가 던져도 나머지는 실행되고 삭제는 성공으로 보고된다 — 실패는 로그에 남는다 (D13)", async () => {
    for (const mode of ["sync", "async"] as const) {
      // endSession 대역을 바꿔 끼우므로 그 호출은 기록에 남지 않는다 — 아래는 나머지 단계가 전부 돌았는지를 본다.
      const { deps, cleanupCalls, logger } = makeDeps({
        endSession: (key) => {
          if (key !== KEYS[1]) return Promise.resolve();
          if (mode === "sync") throw new Error("shell boom");
          return Promise.reject(new Error("shell boom"));
        },
      });

      const result = await removeProject(deps, "news");

      expect(result.ok).toBe(true);
      expect(cleanupCalls().sort()).toEqual(
        [...KEYS.map((key) => `clearTranscript:${key}`), "forgetSessions:news", "forgetStructureReverted:news", "dropJobs:news"].sort(),
      );
      const warns = logger.snapshot().filter((entry) => entry.event === "projects.removal.cleanup_failed");
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({ level: "warn", step: "endSession", error: "shell boom" });
      // T-370: logs carry no project names (A-06).
      expect(warns[0]).not.toHaveProperty("name");
    }
  });

  it("RM-13 등록되지 않은 이름은 실패하고 정리하지 않는다", async () => {
    const { deps, cleanupCalls } = makeDeps({
      listSessionKeys: () => [],
      store: { deleteProject: (name) => ({ ok: false, reason: `project not found: ${name}` }) },
    });

    const result = await removeProject(deps, "ghost");

    expect(result).toEqual({ ok: false, kind: "failed", reason: "project not found: ghost" });
    expect(cleanupCalls()).toEqual([]);
  });
});

describe("removeProject — 실제 저장소와 함께", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-removal-"));
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("RM-11 삭제 직전에 기다리지 않고 넣은 쓰기는 보관본에 들어가고, 이름 경로에 상태 폴더가 되살아나지 않는다 (R-13)", async () => {
    const layout = dataLayout(dataDir);
    const projects = new ProjectStore({ dataDir, now: () => new Date("2026-10-13T03:04:05Z") });
    expect(projects.createProject({ name: "news", tone: "concise and natural." }).ok).toBe(true);
    const sessions = new FileBackedSessionStore({ dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const writer = new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    const key = "project:news:cli:main";
    const { deps } = makeDeps({
      store: projects,
      settleWrites: async (projectId) => {
        await sessions.settleProject(projectId);
        await writer.settle();
      },
      listSessionKeys: (projectId) => sessions.listSessions({ projectId }).map((session) => session.key),
      forgetSessions: (projectId) => sessions.forgetProject(projectId),
    });

    // 기다리지 않는 쓰기 둘 — 세션 갱신, 대화 기록 한 줄
    const session = sessions.getOrCreateSession(key);
    sessions.markRunAccepted({ sessionKey: key, sessionId: session.sessionId, runId: "run-last", acceptedAt: "2026-10-13T03:04:00.000Z" });
    writer.append(key, session.sessionId, { role: "user", text: "last line", runId: "run-last", at: "2026-10-13T03:04:00.000Z" });
    const result = await removeProject(deps, "news");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(result.ok).toBe(true);
    expect(fs.existsSync(layout.projectState("news").dir)).toBe(false);
    const archive = layout.projectArchive("news", "20261013-030405");
    // The run's record is the conversation's (T-942 D19): conversations.json holds `lastRunId`, and the seat
    // pointer in sessions.json is archived with it.
    const archivedSeats = JSON.parse(fs.readFileSync(path.join(archive.stateDir, "sessions.json"), "utf-8")) as Record<
      string,
      { sessionId?: string }
    >;
    expect(archivedSeats[key]?.sessionId).toBe(session.sessionId);
    const archivedConversations = JSON.parse(fs.readFileSync(path.join(archive.stateDir, "conversations.json"), "utf-8")) as {
      conversations: Record<string, { lastRunId?: string }>;
    };
    expect(archivedConversations.conversations[session.sessionId]?.lastRunId).toBe("run-last");
    const transcript = fs.readFileSync(path.join(archive.stateDir, "sessions", `${session.sessionId}.jsonl`), "utf-8");
    expect(transcript).toContain("last line");
    // 이름이 풀렸다 — 같은 이름으로 다시 만들 수 있고, 같은 세션 키가 새 세션으로 시작한다
    expect(projects.createProject({ name: "news", tone: "concise and natural." }).ok).toBe(true);
    expect(sessions.getOrCreateSession(key).sessionId).not.toBe(session.sessionId);
  });

  it("RM-12 삭제 뒤 다른 프로젝트에 잡을 추가해도 보관된 cron.json 은 그대로이고 상태 폴더가 되살아나지 않는다 (R-5)", async () => {
    const layout = dataLayout(dataDir);
    const projects = new ProjectStore({ dataDir, now: () => new Date("2026-10-13T03:04:05Z") });
    expect(projects.createProject({ name: "news", tone: "concise and natural." }).ok).toBe(true);
    expect(projects.createProject({ name: "daily", tone: "concise and natural." }).ok).toBe(true);
    const scheduler = new CronScheduler({
      pipeline: { submit: vi.fn() } as never,
      logger: new InMemoryStructuredLogger(),
      jobStore: new FileCronJobStore({ dataDir }),
      locale: "ko",
    });
    const job = (id: string, projectId: string): CronJob =>
      ({
        id,
        name: id,
        enabled: true,
        schedule: { kind: "cron", expr: "0 8 * * *" },
        message: "M",
        origin: { channelType: "cli", sessionKey: `project:${projectId}:cli:main` },
      }) as CronJob;
    scheduler.start([]);
    scheduler.addJob(job("cron:n", "news"));
    const before = fs.readFileSync(layout.projectState("news").cronFile);
    expect(before.toString("utf-8")).toContain("cron:n");
    const { deps } = makeDeps({
      store: projects,
      listSessionKeys: () => [],
      dropJobs: (projectId) => scheduler.dropProjectJobs(projectId),
    });

    const result = await removeProject(deps, "news");
    scheduler.addJob(job("cron:d", "daily"));
    scheduler.stop();

    expect(result.ok).toBe(true);
    const archive = layout.projectArchive("news", "20261013-030405");
    expect(fs.readFileSync(path.join(archive.stateDir, "cron.json")).equals(before)).toBe(true);
    expect(fs.existsSync(layout.projectState("news").dir)).toBe(false);
    expect(fs.readFileSync(layout.projectState("daily").cronFile, "utf-8")).toContain("cron:d");
  });
});

describe("removeProject — 프로젝트 브라우저 (T-1471 D9, R-15·R-16)", () => {
  /** 순서를 한 줄로 적는 브라우저 대역 — 저장소 이동과 같은 기록에 섞는다. */
  function withBrowser(over: Partial<NonNullable<ProjectRemovalDeps["browser"]>> = {}, deleteOver: Partial<ProjectRemovalDeps> = {}) {
    const made = makeDeps(deleteOver);
    const browser: NonNullable<ProjectRemovalDeps["browser"]> = {
      close: async (projectId) => {
        made.calls.push(`browser.close:${projectId}`);
      },
      isRunning: (projectId) => {
        made.calls.push(`browser.isRunning:${projectId}`);
        return false;
      },
      removeProfile: (projectId) => {
        made.calls.push(`browser.removeProfile:${projectId}`);
        return { ok: true };
      },
      ...over,
    };
    return { ...made, deps: { ...made.deps, browser } };
  }
  const count = (calls: string[], prefix: string): number => calls.filter((call) => call.startsWith(prefix)).length;

  it("성공: 브라우저 닫기 1회, 프로필 지우기 1회가 이동보다 먼저다", async () => {
    const { deps, calls } = withBrowser();
    const result = await removeProject(deps, "news");
    expect(result.ok).toBe(true);
    expect(count(calls, "browser.close")).toBe(1);
    expect(count(calls, "browser.removeProfile")).toBe(1);
    const at = (prefix: string): number => calls.findIndex((call) => call.startsWith(prefix));
    expect(at("browser.close")).toBeLessThan(at("listSessionKeys"));
    expect(at("browser.isRunning")).toBeLessThan(at("browser.removeProfile"));
    expect(at("browser.removeProfile")).toBeLessThan(at("deleteProject"));
  });

  it("프로필 지우기가 실패하면 failed, 이동은 없고 정리도 없고 warn 로그가 남는다", async () => {
    const { deps, calls, cleanupCalls, logger } = withBrowser({ removeProfile: () => ({ ok: false, detail: "EBUSY" }) });
    const result = await removeProject(deps, "news");
    expect(result).toMatchObject({ ok: false, kind: "failed" });
    expect(!result.ok && result.reason).toContain("EBUSY");
    expect(count(calls, "deleteProject")).toBe(0);
    expect(cleanupCalls()).toEqual([]);
    const warns = logger.snapshot().filter((entry) => entry.event === "projects.removal.browser_profile_failed");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ level: "warn", error: "EBUSY" });
  });

  it("검사 구간에서 브라우저가 다시 떠 있으면 busy run 으로 거부하고 프로필은 건드리지 않는다", async () => {
    const removeProfile = vi.fn(() => ({ ok: true }) as const);
    const { deps, calls } = withBrowser({ isRunning: () => true, removeProfile });
    const result = await removeProject(deps, "news");
    expect(result).toMatchObject({ ok: false, kind: "refused", busy: "run" });
    expect(removeProfile).not.toHaveBeenCalled();
    expect(count(calls, "deleteProject")).toBe(0);
  });

  it("R-16 다른 이유로 거부된 삭제(실행 중 run·잡)는 프로필을 지우지 않는다", async () => {
    const run = withBrowser({}, { hasActiveRun: (key) => key === KEYS[1] });
    expect(await removeProject(run.deps, "news")).toMatchObject({ ok: false, kind: "refused", busy: "run" });
    expect(count(run.calls, "browser.removeProfile")).toBe(0);
    const job = withBrowser({}, { hasRunningJob: () => true });
    expect(await removeProject(job.deps, "news")).toMatchObject({ ok: false, kind: "refused", busy: "job" });
    expect(count(job.calls, "browser.removeProfile")).toBe(0);
  });

  it("browser 의존성이 없어도 지워진다", async () => {
    const { deps, calls } = makeDeps();
    expect(deps.browser).toBeUndefined();
    expect((await removeProject(deps, "news")).ok).toBe(true);
    expect(count(calls, "deleteProject")).toBe(1);
  });

  it("PM-27 프로젝트 삭제 뒤 보관 폴더에 브라우저 프로필이 없다", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-removal-browser-"));
    try {
      const layout = dataLayout(dataDir);
      const projects = new ProjectStore({ dataDir, now: () => new Date("2026-10-13T03:04:05Z") });
      expect(projects.createProject({ name: "news", tone: "concise and natural." }).ok).toBe(true);
      const profileDir = layout.projectState("news").browserProfileDir;
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, "Cookies"), "login");
      const { deps } = withBrowser(
        {
          removeProfile: () => {
            fs.rmSync(profileDir, { recursive: true, force: true });
            return { ok: true };
          },
        },
        { store: projects, listSessionKeys: () => [] },
      );

      const result = await removeProject(deps, "news");

      expect(result.ok).toBe(true);
      const archive = layout.projectArchive("news", "20261013-030405");
      expect(fs.existsSync(archive.stateDir)).toBe(true);
      expect(fs.existsSync(path.join(archive.stateDir, "browser", "profile"))).toBe(false);
      expect(fs.existsSync(layout.projectState("news").dir)).toBe(false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
