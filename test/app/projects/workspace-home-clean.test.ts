import { SessionStoreFiles, ConversationListFiles } from "../../../src/platform/config/sessions/store.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { PathGrantStore } from "../../../src/app/security/path-grant-store.js";
import type { PersistedCronJob } from "../../../src/contracts/cron/persisted.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { MissedInbox } from "../../../src/platform/projects/missed-inbox.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { PersonalLayerWriter } from "../../../src/platform/projects/personal-layer-writer.js";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

/**
 * 명세 WM-02 — 집에는 에이전트가 읽어도 되는 것만 둔다.
 * 판정 시나리오 그대로: 프로젝트를 만들고 대화·예약·영구 승인을 한 뒤 집의 파일 목록을 본다.
 * 저장소는 전부 실물이고(임시 데이터 폴더), 흉내 내는 것은 "누가 부르는가"뿐이다.
 */

let dataDir: string;
let store: ProjectStore;
let personalWriter: PersonalLayerWriter;

/** 폴더 아래 모든 파일의 상대 경로(이름순). */
function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full));
    }
  };
  walk(root);
  return out.sort();
}

const readAll = (root: string): string => listFiles(root).map((f) => fs.readFileSync(path.join(root, f), "utf-8")).join("\n");

const cronJob = (project: string, marker: string): PersistedCronJob => ({
  id: `cron:${project}`,
  name: "아침 브리핑",
  schedule: { kind: "cron", expr: "0 8 * * *" },
  message: marker,
  sessionKey: `project:${project}:cli:main`,
});

/** 한 프로젝트에서 sponge가 상태를 쓰는 모든 경로를 한 번씩 밟는다. */
async function exercise(project: string, canary: string): Promise<void> {
  const sessionKey = `project:${project}:cli:main`;
  const logger = new InMemoryStructuredLogger();

  const sessions = new FileBackedSessionStore({ dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
  const { sessionId } = sessions.getOrCreateSession(sessionKey);

  const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
  writer.append(sessionKey, sessionId, { role: "user", text: `대화-${canary}`, runId: "r1", at: "2026-01-01T00:00:00.000Z" });

  new MissedInbox({
    projectDir: (id) => store.projectDir(id),
    inboxFile: (id) => store.missedInboxFile(id),
    takenFile: (id) => store.missedInboxTakenFile(id),
    logger,
  }).append(project, { kind: "cronResult", sessionKey, text: `알림-${canary}`, ts: 1 });

  const grants = new PathGrantStore({ notApplied: () => [], manifests: store, logger });
  expect(grants.add(normalizeStoreSessionKey(sessionKey), [{ path: `/outside/승인-${canary}`, mode: "read" }], "persistent", "cli")).toEqual({ ok: true });

  // 관리 파일을 덮어쓰기 전에 뜨는 사본 — 쓰기 감시와 증류가 같은 함수를 쓴다.
  personalWriter.replaceFile(project, "memory.md", `# memory\n\n- 사용자가 적게 한 내용 ${project}\n`, "distillation");
  expect(store.snapshotFile(project, "memory.md", "pre-write-1")).toBeDefined();

  // 세션 파일과 대화 기록은 비동기로 쓴다 — 고정 시간이 아니라 두 저장소의 "다 썼다" 신호를 기다린다.
  await Promise.all([writer.settle(), sessions.settleProject(project)]);
}

beforeEach(() => {
  dataDir = makeTempDir("sponge-wm02-");
  store = new ProjectStore({ dataDir });
  personalWriter = new PersonalLayerWriter(store);
});
afterEach(() => {
  cleanupDir(dataDir);
});

describe("WM-02 집에는 에이전트가 읽어도 되는 것만 둔다", () => {
  it("WM-02 새 프로젝트 폴더는 사용자 파일만 담는다", () => {
    expect(store.createProject({ name: "p1", tone: "concise and natural." }).ok).toBe(true);
    expect(listFiles(store.projectDir("p1"))).toEqual(["PROJECT.md", "STRUCTURE.md", "memory.md", "todo.md"]);
    expect(fs.existsSync(store.manifestPath("p1"))).toBe(true);
  });

  it("WM-02 프로젝트 생성·대화·예약·영구 승인 뒤 집 안에는 sponge 상태 파일이 없다", async () => {
    store.createProject({ name: "p1", tone: "concise and natural." });
    await exercise("p1", "CANARY-P1");
    new FileCronJobStore({ dataDir }).save([cronJob("p1", "예약-CANARY-P1")]);

    const home = listFiles(store.projectDir("p1"));
    expect(home).toEqual(["PROJECT.md", "STRUCTURE.md", "memory.md", "todo.md"]);
    for (const banned of ["project.json", "sessions.json", "cron.json", "missed-notifications.json"]) {
      expect(home.some((f) => path.basename(f) === banned)).toBe(false);
    }
    expect(home.some((f) => f.endsWith(".jsonl") || path.basename(f).startsWith("pre-write-"))).toBe(false);

    // 상태는 전부 상태 폴더에 있다 — 사라진 것이 아니라 옮겨진 것이다.
    const state = listFiles(path.join(dataDir, "state", "projects", "p1"));
    expect(state).toEqual(
      expect.arrayContaining(["cron.json", "missed-notifications.json", "project.json", "sessions.json", "snapshots/pre-write-1-memory.md"]),
    );
    expect(state.some((f) => f.startsWith("sessions/") && f.endsWith(".jsonl"))).toBe(true);
  });

  it("WM-02 집 안 모든 파일을 읽어도 승인 기록이나 대화·예약·알림이 나오지 않는다 — 자기 것도 다른 프로젝트 것도", async () => {
    store.createProject({ name: "p1", tone: "concise and natural." });
    store.createProject({ name: "p2", tone: "concise and natural." });
    await exercise("p1", "CANARY-P1");
    await exercise("p2", "CANARY-P2");
    new FileCronJobStore({ dataDir }).save([cronJob("p1", "예약-CANARY-P1"), cronJob("p2", "예약-CANARY-P2")]);

    const p1Home = readAll(store.projectDir("p1"));
    expect(p1Home).not.toContain("CANARY-P1");
    expect(p1Home).not.toContain("CANARY-P2");
    expect(p1Home).toContain("사용자가 적게 한 내용 p1");

    // 대조: 표식은 실제로 기록됐다(검사가 헛돌지 않았다) — 각자의 상태 폴더에만 있다.
    const p1State = readAll(path.join(dataDir, "state", "projects", "p1"));
    for (const marker of ["대화-CANARY-P1", "알림-CANARY-P1", "승인-CANARY-P1", "예약-CANARY-P1"]) {
      expect(p1State).toContain(marker);
    }
    expect(p1State).not.toContain("CANARY-P2");
  });

  it("WM-02 데이터 폴더 바로 아래에는 종류별 폴더만 생긴다 — 옛 위치에 파일이 생기지 않는다", async () => {
    store.createProject({ name: "p1", tone: "concise and natural." });
    await exercise("p1", "CANARY-P1");
    new FileCronJobStore({ dataDir }).save([cronJob("p1", "x")]);
    expect(fs.readdirSync(dataDir).sort()).toEqual(["projects", "state"]);
  });
});
