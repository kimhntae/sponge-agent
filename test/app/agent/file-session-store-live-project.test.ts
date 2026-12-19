import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { SessionStoreFiles, ConversationListFiles } from "../../../src/platform/config/sessions/store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { createProjectLiveness } from "../../../src/app/projects/project-liveness.js";
import { flushTranscriptWriter } from "../../helpers/transcript-writer.js";

describe("FileBackedSessionStore — liveProject (T-1231)", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-store-live-"));
  });
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const stateDir = (projectId: string): string => dataLayout(dataDir).projectState(projectId).dir;
  const goneEvents = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((entry) => entry.event === "session-store.write.project-gone");

  function storeWith(liveProject: ((projectId: string) => boolean) | undefined, logger = new InMemoryStructuredLogger()) {
    const files = new SessionStoreFiles();
    const conversationFiles = new ConversationListFiles();
    const store = new FileBackedSessionStore(
      { dataDir, files, conversationFiles, ...(liveProject ? { liveProject } : {}) },
      logger,
    );
    return { store, logger, settle: () => store.settleAll() };
  }

  it("C5 살아 있는 프로젝트는 그대로 쓰이고 다시 읽힌다", async () => {
    const { store, logger, settle } = storeWith(() => true);
    const created = store.getOrCreateSession("project:work:cli");
    store.patchSessionMeta("project:work:cli", { label: "메모" });
    await settle();
    const layout = dataLayout(dataDir).projectState("work");
    expect(fs.existsSync(layout.sessionStoreFile)).toBe(true);
    expect(fs.existsSync(layout.conversationListFile)).toBe(true);
    const reread = storeWith(() => true).store.getSession("project:work:cli");
    expect(reread?.sessionId).toBe(created.sessionId);
    expect(reread?.label).toBe("메모");
    expect(goneEvents(logger)).toHaveLength(0);
  });

  it("C6 살아 있지 않은 프로젝트에는 어떤 쓰기도 파일·폴더를 만들지 않고, 던지지 않고, 경고를 남긴다", async () => {
    const { store, logger, settle } = storeWith((projectId) => projectId !== "gone");
    const key = "project:gone:cli";
    expect(() => {
      const snap = store.getOrCreateSession(key);
      store.enterSeat(key, { kind: "owner-direct", channel: "cli", pinned: false, follow: true });
      store.markRunAccepted({ sessionKey: key, sessionId: snap.sessionId, runId: "r1", acceptedAt: "2026-11-12T00:00:00.000Z" });
      store.notePreview(key, snap.sessionId, "미리보기");
      store.patchSessionMeta(key, { label: "x" });
    }).not.toThrow();
    await store.resetSession(key);
    await store.resumeSession(key, "other");
    await settle();
    expect(fs.existsSync(stateDir("gone"))).toBe(false);
    const gone = goneEvents(logger);
    expect(gone.length).toBeGreaterThan(0);
    expect(gone.every((entry) => entry["level"] === "warn" && entry["sessionKey"] === key)).toBe(true);
  });

  it("C7 deleteSession 도 살아 있지 않은 프로젝트의 파일을 만들지 않는다", async () => {
    const { store, settle } = storeWith(() => false);
    await store.deleteSession("project:gone:cli");
    await settle();
    expect(fs.existsSync(stateDir("gone"))).toBe(false);
  });

  it("C8 버려진 쓰기는 캐시에도 남지 않는다 — 다시 살아난 이름은 새 대화를 받는다", async () => {
    let live = false;
    const { store, settle } = storeWith(() => live);
    const key = "project:again:cli";
    const dropped = store.getOrCreateSession(key);
    expect(store.getSession(key)).toBeNull();
    live = true;
    const fresh = store.getOrCreateSession(key);
    expect(fresh.sessionId).not.toBe(dropped.sessionId);
    expect(store.hasConversation(key, dropped.sessionId)).toBe(false);
    await settle();
  });

  it("C3(저장소) liveProject 를 주지 않으면 모든 프로젝트에 쓴다", async () => {
    const { store, settle } = storeWith(undefined);
    store.getOrCreateSession("project:anything:cli");
    await settle();
    expect(fs.existsSync(dataLayout(dataDir).projectState("anything").sessionStoreFile)).toBe(true);
  });

  it("C10b 프로젝트를 지운 뒤 세션 키로 오는 쓰기(inject·reset·patch·delete)가 상태 폴더를 되살리지 않아 같은 이름을 다시 만들 수 있다", async () => {
    const projects = new ProjectStore({ dataDir });
    expect(projects.createProject({ name: "work", tone: "t" }).ok).toBe(true);
    const liveProject = createProjectLiveness(projects);
    const { store, settle } = storeWith(liveProject);
    const writer = new JsonlTranscriptWriter({
      dataDir,
      logger: new InMemoryStructuredLogger(),
      debugEnabled: false,
      liveProject,
    });
    const key = "project:work:cli";
    const snap = store.getOrCreateSession(key);
    writer.append(key, snap.sessionId, { role: "user", text: "hi", runId: "r1", at: "2026-11-12T00:00:00.000Z" });
    await settle();
    await flushTranscriptWriter(writer);
    expect(fs.existsSync(stateDir("work"))).toBe(true);

    // The removal order of `project-removal.ts`: settled writes, move, forget.
    expect(projects.deleteProject("work").ok).toBe(true);
    store.forgetProject("work");
    expect(fs.existsSync(stateDir("work"))).toBe(false);

    // What `chat.inject`·`sessions.reset`·`patch`·`delete`·a late run record would write.
    writer.append(key, snap.sessionId, { role: "assistant", text: "late", runId: "r2", at: "2026-11-12T00:00:01.000Z" });
    store.getOrCreateSession(key);
    await store.resetSession(key);
    store.patchSessionMeta(key, { label: "x" });
    await store.deleteSession(key);
    await settle();
    await flushTranscriptWriter(writer);

    expect(fs.existsSync(stateDir("work"))).toBe(false);
    expect(projects.createProject({ name: "work", tone: "t" }).ok).toBe(true);
  });
});
