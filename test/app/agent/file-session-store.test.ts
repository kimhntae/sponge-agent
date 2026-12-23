import { SessionStoreFiles, ConversationListFiles } from "../../../src/platform/config/sessions/store.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey, projectIdOfSessionKey } from "../../../src/core/routing/session-key.js";
import { previewOf } from "../../../src/core/sessions/conversation-list.js";
import { renderProjectKickoff } from "../../../src/core/projects/kickoff.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

describe("FileBackedSessionStore", () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-file-session-"));
    storePath = dataLayout(tempDir).projectState("main").sessionStoreFile;
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("getOrCreateSession이 새 세션을 생성하고 저장", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const snapshot = store.getOrCreateSession("project:main:user-1");

    expect(snapshot.sessionId).toBeTruthy();
    expect(snapshot.key).toBe("project:main:user-1");
    expect(snapshot.lastRunId).toBeNull();
    expect(snapshot.usage.totalRuns).toBe(0);

    // Wait for the fire-and-forget write
    await new Promise((r) => setTimeout(r, 10));

    const raw = new SessionStoreFiles().read(storePath);
    expect(raw["project:main:user-1"]?.sessionId).toBe(snapshot.sessionId);
  });

  it("두 번째 호출 시 getOrCreateSession이 동일한 sessionId 반환", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const first = store.getOrCreateSession("project:main:persistent");

    // Wait for write to flush
    await new Promise((r) => setTimeout(r, 10));

    const second = store.getOrCreateSession("project:main:persistent");
    expect(second.sessionId).toBe(first.sessionId);
  });

  it("markRunAccepted가 totalRuns 증가 및 lastRunId 설정", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession("project:main:runs");
    await new Promise((r) => setTimeout(r, 10));

    const snap = store.markRunAccepted({
      sessionKey: "project:main:runs",
      sessionId: store.getOrCreateSession("project:main:runs").sessionId,
      runId: "run-001",
      acceptedAt: "2026-03-21T10:00:00.000Z",
    });

    expect(snap.lastRunId).toBe("run-001");
    expect(snap.usage.totalRuns).toBe(1);
    expect(snap.usage.completedRuns).toBe(0);
  });

  it("complete 상태 시 markRunFinished가 completedRuns 증가", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.markRunAccepted({
      sessionKey: "project:main:finish",
      sessionId: store.getOrCreateSession("project:main:finish").sessionId,
      runId: "run-001",
      acceptedAt: "2026-03-21T10:00:00.000Z",
    });
    await new Promise((r) => setTimeout(r, 10));

    const snap = store.markRunFinished({
      sessionKey: "project:main:finish",
      sessionId: store.getOrCreateSession("project:main:finish").sessionId,
      runId: "run-001",
      completedAt: "2026-03-21T10:00:01.000Z",
      status: "complete",
      toolCalls: 3,
      assistantMessages: 1,
    });

    expect(snap.usage.completedRuns).toBe(1);
    expect(snap.usage.failedRuns).toBe(0);
    expect(snap.usage.toolCalls).toBe(3);
    expect(snap.usage.assistantMessages).toBe(1);
  });

  it("error 상태 시 markRunFinished가 failedRuns 증가", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.markRunAccepted({
      sessionKey: "project:main:fail",
      sessionId: store.getOrCreateSession("project:main:fail").sessionId,
      runId: "run-001",
      acceptedAt: "2026-03-21T10:00:00.000Z",
    });
    await new Promise((r) => setTimeout(r, 10));

    const snap = store.markRunFinished({
      sessionKey: "project:main:fail",
      sessionId: store.getOrCreateSession("project:main:fail").sessionId,
      runId: "run-001",
      completedAt: "2026-03-21T10:00:01.000Z",
      status: "error",
    });

    expect(snap.usage.failedRuns).toBe(1);
    expect(snap.usage.completedRuns).toBe(0);
  });

  it("store 인스턴스 간 usage 데이터 유지 (재시작 시뮬레이션)", async () => {
    const storeA = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    storeA.markRunAccepted({
      sessionKey: "project:main:restart",
      sessionId: storeA.getOrCreateSession("project:main:restart").sessionId,
      runId: "run-001",
      acceptedAt: "2026-03-21T10:00:00.000Z",
    });
    storeA.markRunFinished({
      sessionKey: "project:main:restart",
      sessionId: storeA.getOrCreateSession("project:main:restart").sessionId,
      runId: "run-001",
      completedAt: "2026-03-21T10:00:01.000Z",
      status: "complete",
      toolCalls: 5,
      assistantMessages: 2,
    });

    // Wait for writes to flush
    await new Promise((r) => setTimeout(r, 20));

    // New instance simulates process restart
    const storeB = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const snap = storeB.getSession("project:main:restart");

    expect(snap).not.toBeNull();
    expect(snap!.usage.totalRuns).toBe(1);
    expect(snap!.usage.completedRuns).toBe(1);
    expect(snap!.usage.toolCalls).toBe(5);
    expect(snap!.usage.assistantMessages).toBe(2);
  });

  it("알 수 없는 키 → getSession이 null 반환", () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    expect(store.getSession("project:main:nope")).toBeNull();
  });

  it("getDiagnostics가 모든 세션 목록 반환", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession("project:main:a");
    store.getOrCreateSession("project:main:b");
    await new Promise((r) => setTimeout(r, 10));

    const diag = store.getDiagnostics();
    const keys = diag.sessions.map((s) => s.key).sort();
    expect(keys).toEqual(["project:main:a", "project:main:b"]);
  });
});

describe("FileBackedSessionStore — 프로젝트별 파일 (WM-02)", () => {
  let tempDir: string;
  const fileOf = (project: string): string => dataLayout(tempDir).projectState(project).sessionStoreFile;
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-file-session-proj-"));
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("K3-1 프로젝트마다 자기 파일에만 쓴다 — 서로의 키가 섞이지 않고 데이터 폴더 바로 아래에는 파일이 없다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession("project:alpha:cli");
    store.getOrCreateSession("project:beta:cli");
    await settle();

    expect(Object.keys(new SessionStoreFiles().read(fileOf("alpha")))).toEqual(["project:alpha:cli"]);
    expect(Object.keys(new SessionStoreFiles().read(fileOf("beta")))).toEqual(["project:beta:cli"]);
    expect(fs.existsSync(path.join(tempDir, "sessions.json"))).toBe(false);
  });

  it("K3-2 필터 없는 조회는 모든 프로젝트를 합친다 — 재시작 뒤에도 빠지지 않는다", async () => {
    const first = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    for (const key of ["project:alpha:a", "project:alpha:b", "project:beta:a", "legacy-key"]) first.getOrCreateSession(key);
    await settle();
    // 세션이 없는 프로젝트의 상태 폴더가 있어도 오류 없이 기여 0이다.
    fs.mkdirSync(dataLayout(tempDir).projectState("empty").dir, { recursive: true });

    const restarted = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const keys = restarted.getDiagnostics().sessions.map((s) => s.key).sort();
    expect(keys).toEqual(["legacy-key", "project:alpha:a", "project:alpha:b", "project:beta:a"]);
    expect(restarted.listSessions().map((s) => s.key).sort()).toEqual(keys);
    expect(restarted.listSessions({ projectId: "alpha" }).map((s) => s.key).sort()).toEqual([
      "project:alpha:a",
      "project:alpha:b",
    ]);
  });

  it("K3-2 아직 파일에 닿지 않은 세션도 전체 조회에 나온다 (쓰기는 비동기다)", () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession("project:alpha:cli");
    expect(store.listSessions().map((s) => s.key)).toEqual(["project:alpha:cli"]);
    expect(store.listSessions({ projectId: "beta" })).toEqual([]);
  });

  it("K3-3 프로젝트를 알 수 없는 키는 기본 프로젝트의 파일로 가고 다시 읽힌다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const created = store.getOrCreateSession("legacy-key");
    await settle();

    const projectId = projectIdOfSessionKey("legacy-key");
    expect(Object.keys(new SessionStoreFiles().read(fileOf(projectId)))).toEqual(["legacy-key"]);
    expect(fs.readdirSync(dataLayout(tempDir).projectStatesDir)).toEqual([projectId]);
    expect(new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }).getSession("legacy-key")?.sessionId).toBe(created.sessionId);
  });

  it("K3-4 한 프로젝트의 파일이 깨져도 다른 프로젝트 조회·저장은 정상이고, 깨진 내용은 보존된다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession("project:alpha:cli");
    store.getOrCreateSession("project:beta:cli");
    await settle();
    fs.writeFileSync(fileOf("beta"), "{ truncated");

    const restarted = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    expect(restarted.listSessions().map((s) => s.key)).toEqual(["project:alpha:cli"]);
    const kept = fs.readdirSync(path.dirname(fileOf("beta"))).filter((f) => f.startsWith("sessions.json.corrupt-"));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(fileOf("beta")), kept[0]!), "utf8")).toBe("{ truncated");
  });

  it("K3-6 없는 프로젝트를 조회해도 상태 폴더가 생기지 않는다 — 읽기는 부작용이 없다", () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    expect(store.listSessions({ projectId: "ghost" })).toEqual([]);
    expect(store.getSession("project:ghost:cli")).toBeNull();
    expect(fs.existsSync(dataLayout(tempDir).stateDir)).toBe(false);
  });

  it("deleteSession은 그 프로젝트의 파일에서만 항목을 지운다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession("project:alpha:cli");
    store.getOrCreateSession("project:beta:cli");
    await settle();
    await store.deleteSession("project:alpha:cli");
    expect(Object.keys(new SessionStoreFiles().read(fileOf("alpha")))).toEqual([]);
    expect(Object.keys(new SessionStoreFiles().read(fileOf("beta")))).toEqual(["project:beta:cli"]);
  });
});

/**
 * compactSession 배선 (WARN-01) — 예전에는 entrypoint에서
 * `sessionStore.compactSession = ...`로 인터페이스 메서드를 런타임 대입했다.
 * 그러면 조립 순서에 암묵 의존하고, 대입을 하지 않는 경로는 타입은 통과한 채
 * 조용히 실패한다. 이제 contracts 인터페이스를 생성자로 주입받는다.
 */
describe("FileBackedSessionStore — compactSession 주입 (WARN-01)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-compactor-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("TC-6.1: 주입된 compactor에 위임한다", async () => {
    const calls: string[] = [];
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }, undefined, () => ({
      compactSession: async (key: string) => {
        calls.push(key);
        return { ok: true, compacted: true, summary: "요약본" } as const;
      },
    }));

    const res = await store.compactSession("project:cli:main");

    expect(res).toEqual({ ok: true, compacted: true, summary: "요약본" });
    expect(calls).toEqual(["project:cli:main"]);
  });

  it("TC-6.2: compactor 미주입이면 ok:false — 크래시 없이 명시적 거부", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    await expect(store.compactSession("project:cli:main")).resolves.toEqual({
      ok: false,
      reason: "Compaction is not configured",
    });
  });

  it("팩토리가 undefined를 돌려줘도(조립 전 호출) 크래시하지 않는다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }, undefined, () => undefined);
    await expect(store.compactSession("project:cli:main")).resolves.toEqual({
      ok: false,
      reason: "Compaction is not configured",
    });
  });

  /** The store normalizes the request key once, at its entry; the compactor gets only canonical keys (T-220 D4). */
  function spyStore(): { store: FileBackedSessionStore; calls: string[] } {
    const calls: string[] = [];
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }, undefined, () => ({
      compactSession: async (key) => {
        calls.push(key);
        return { ok: true, compacted: true, summary: "요약본" } as const;
      },
    }));
    return { store, calls };
  }

  it("T-C1: 비정규 키로 요청하면 compactor 는 정규 키를 한 번 받는다", async () => {
    const raw = "project:Daily:CLI:Main";
    const canon = "project:daily:cli:main";
    expect(normalizeStoreSessionKey(raw)).toBe(canon);
    expect(raw).not.toBe(canon);
    const { store, calls } = spyStore();
    store.getOrCreateSession(canon);
    await store.compactSession(raw);
    expect(calls).toEqual([canon]);
  });

  it("T-C2: 정규 키 요청은 그대로 넘긴다", async () => {
    const canon = "project:daily:cli:main";
    const { store, calls } = spyStore();
    await store.compactSession(canon);
    expect(calls).toEqual([canon]);
  });
});

// ── 세션 편집 메타 (2026-08-29) ──────────────────────────────────────────────

describe("FileBackedSessionStore — patchSessionMeta", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-session-meta-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("TC-3: label·tags를 고치고 파생 필드는 건드리지 않는다", () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const before = store.getOrCreateSession("project:main:cli");
    store.markRunAccepted({
      sessionKey: "project:main:cli",
      sessionId: store.getOrCreateSession("project:main:cli").sessionId,
      runId: "run-1",
      acceptedAt: new Date().toISOString(),
    });

    const patched = store.patchSessionMeta("project:main:cli", {
      label: "리팩토링 작업",
      tags: ["wip", "arch"],
    });

    expect(patched).toMatchObject({ label: "리팩토링 작업", tags: ["wip", "arch"] });
    // 파생값 불변 — 클라이언트가 통계를 덮으면 조용히 거짓이 된다.
    expect(patched?.sessionId).toBe(before.sessionId);
    expect(patched?.createdAt).toBe(before.createdAt);
    expect(patched?.lastRunId).toBe("run-1");
    expect(patched?.usage.totalRuns).toBe(1);
  });

  /** `undefined`를 그대로 대입하면 "안 보냄"이 "지움"이 된다. */
  it("patch에 없는 키는 건드리지 않는다", () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession("project:main:cli");
    store.patchSessionMeta("project:main:cli", { label: "이름", tags: ["a"] });

    const patched = store.patchSessionMeta("project:main:cli", { tags: ["b"] });

    expect(patched?.label).toBe("이름");
    expect(patched?.tags).toEqual(["b"]);
  });

  it("TC-4: 재생성 후에도 남는다 (영속)", async () => {
    const storeA = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    storeA.getOrCreateSession("project:main:cli");
    storeA.patchSessionMeta("project:main:cli", { label: "유지됨", tags: ["keep"] });

    // 디스크 플러시는 비동기다 (write-through 캐시 + async flush).
    await new Promise((r) => setTimeout(r, 20));
    const storeB = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });

    expect(storeB.getSession("project:main:cli")).toMatchObject({
      label: "유지됨",
      tags: ["keep"],
    });
  });

  /** 없는 대상에 성공을 돌려주면 호출자가 "고쳤다"고 믿는데 아무 일도 없었던 상태가 된다. */
  it("없는 세션은 null", () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    expect(store.patchSessionMeta("project:main:ghost", { label: "x" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// resetSession — `/clear`의 백엔드. **새 sessionId 분기이지 wipe가 아니다.**
//
// 이 블록이 `reset`과 `delete`의 의미 차이를 고정한다: 누가 `reset`을 다시 파일 삭제로
// 구현하면 여기서 깨진다.
// ---------------------------------------------------------------------------
describe("FileBackedSessionStore — resetSession (새 sessionId 분기)", () => {
  let tempDir: string;
  let storePath: string;
  const KEY = "project:main:cli:main";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-reset-session-"));
    storePath = dataLayout(tempDir).projectState("main").sessionStoreFile;
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // TC-1-a
  it("sessionId를 새로 발급한다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const before = store.getOrCreateSession(KEY).sessionId;

    await store.resetSession(KEY);

    const after = store.getSession(KEY)?.sessionId;
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
  });

  // TC-1-b — D2의 핵심: 기록을 지우지 않는다.
  it("이전 transcript 파일을 삭제하지 않는다", async () => {
    const transcript = path.join(tempDir, "old-session.jsonl");
    fs.writeFileSync(transcript, '{"role":"user"}\n');
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession(KEY);
    store.patchSessionMeta(KEY, { label: "keep" });
    // sessionFile을 직접 심어 "파일을 가진 세션"을 만든다.
    await updateSessionFileForTest(storePath, KEY, transcript);

    const fresh = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    await fresh.resetSession(KEY);

    expect(fs.existsSync(transcript)).toBe(true);
  });

  // TC-1-c/1-d — 경로 파생은 transcriptFilePath가 sessionId로 한다.
  it("sessionFile을 비워 다음 해석 시 새 경로가 파생되게 한다 (파일에 키가 남지 않음)", async () => {
    const transcript = path.join(tempDir, "old-session.jsonl");
    fs.writeFileSync(transcript, "{}\n");
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession(KEY);
    await updateSessionFileForTest(storePath, KEY, transcript);

    const fresh = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    await fresh.resetSession(KEY);
    await flush();

    const onDisk = new SessionStoreFiles().read(storePath);
    expect("sessionFile" in (onDisk[KEY] ?? {})).toBe(false);
  });

  // TC-1-e
  it("없는 세션에는 아무것도 만들지 않는다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    await store.resetSession("project:main:does-not-exist");
    expect(store.getSession("project:main:does-not-exist")).toBeNull();
  });

  // TC-2 — 세션의 정체성(통계·label·tags·createdAt)은 대화 맥락이 아니다.
  // Stats, label and tags are the conversation's (spec D5 — T-942): `/clear` gives the seat a new conversation
  // that starts from zero, and the conversation it left keeps its own.
  it("누적 통계·label·tags 는 떠난 대화에 남고, 새 대화는 0 에서 시작한다 (스펙 D5)", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const created = store.getOrCreateSession(KEY);
    store.markRunAccepted({ sessionKey: KEY, sessionId: store.getOrCreateSession(KEY).sessionId, runId: "r1", acceptedAt: new Date().toISOString() });
    store.markRunFinished({
      sessionKey: KEY,
      sessionId: store.getOrCreateSession(KEY).sessionId, runId: "r1", completedAt: new Date().toISOString(),
      status: "complete", toolCalls: 2, assistantMessages: 1,
    });
    store.recordRunUsage(KEY, store.getOrCreateSession(KEY).sessionId, { inputTokens: 100, outputTokens: 40 });
    store.patchSessionMeta(KEY, { label: "내 세션", tags: ["a", "b"] });

    await store.resetSession(KEY);

    const after = store.getSession(KEY);
    expect(after?.sessionId).not.toBe(created.sessionId);
    expect(after?.usage.totalRuns).toBe(0);
    expect(after?.label).toBeUndefined();
    await store.settleProject(projectIdOfSessionKey(KEY));
    const file = JSON.parse(
      fs.readFileSync(dataLayout(tempDir).projectState(projectIdOfSessionKey(KEY)).conversationListFile, "utf8"),
    ) as { conversations: Record<string, { usage: Record<string, number>; label?: string; tags?: string[]; createdAt: number }> };
    const left = file.conversations[created.sessionId];
    expect(left?.usage).toMatchObject({ totalRuns: 1, completedRuns: 1, toolCalls: 2, totalInputTokens: 100, totalOutputTokens: 40 });
    expect(left?.label).toBe("내 세션");
    expect(left?.tags).toEqual(["a", "b"]);
    expect(left?.createdAt).toBe(Date.parse(created.createdAt));
  });

  // reset과 delete는 다른 연산이다 — 이 대비가 의미 혼동을 막는다.
  it("deleteSession은 반대로 파일을 지우고 항목을 제거한다", async () => {
    const transcript = path.join(tempDir, "doomed.jsonl");
    fs.writeFileSync(transcript, "{}\n");
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession(KEY);
    await updateSessionFileForTest(storePath, KEY, transcript);

    const fresh = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    await fresh.deleteSession(KEY);

    expect(fs.existsSync(transcript)).toBe(false);
    expect(fresh.getSession(KEY)).toBeNull();
  });
});

describe("FileBackedSessionStore — resetAt (/clear 시각)", () => {
  let tempDir: string;
  const KEY = "project:main:cli:main";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-reset-at-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("reset 전에는 없고, reset 뒤 그 시각이 기록되며 재시작(새 인스턴스)에도 남는다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    store.getOrCreateSession(KEY);
    expect(store.getLogCutAt(KEY)).toBeUndefined();

    const before = Date.now();
    await store.resetSession(KEY);
    const at = store.getLogCutAt(KEY);
    expect(at).toBeGreaterThanOrEqual(before);

    // 기록은 비동기(updateSessionStore)라 파일에 반영될 때까지 기다린다.
    await vi.waitFor(() => {
      expect(new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }).getLogCutAt(KEY)).toBe(at);
    });
  });
});

/** 비동기 flush가 끝날 틈을 준다 (writeEntry는 write-through 캐시 + 지연 파일 쓰기). */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

/** 테스트용: 엔트리에 sessionFile을 심는다 (프로덕션 경로엔 세터가 없다). */
async function updateSessionFileForTest(
  storePath: string,
  sessionKey: string,
  sessionFile: string,
): Promise<void> {
  await flush();
  const raw = JSON.parse(fs.readFileSync(storePath, "utf8")) as Record<string, Record<string, unknown>>;
  raw[sessionKey] = { ...raw[sessionKey], sessionFile };
  fs.writeFileSync(storePath, JSON.stringify(raw, null, 2));
}

describe("FileBackedSessionStore — 프로젝트 삭제 (forgetProject · settleProject)", () => {
  let tempDir: string;
  const stateDirOf = (projectId: string): string => dataLayout(tempDir).projectState(projectId).dir;
  const KEYS = {
    news: "project:news:cli:main",
    news2: "project:news2:cli:main",
    daily: "project:daily:cli:main",
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-file-session-forget-"));
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function seeded(): Promise<FileBackedSessionStore> {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    for (const key of Object.values(KEYS)) {
      store.getOrCreateSession(key);
      store.markRunAccepted({ sessionKey: key, sessionId: store.getOrCreateSession(key).sessionId, runId: `run-${key}`, acceptedAt: "2026-10-13T00:00:00.000Z" });
    }
    for (const projectId of ["news", "news2", "daily"]) await store.settleProject(projectId);
    return store;
  }

  it("FS-1 FS-2 PM-10 forgetProject 는 이름이 접두사로 겹치는 다른 프로젝트를 건드리지 않는다", async () => {
    const store = await seeded();
    const before = { news2: store.getSession(KEYS.news2), daily: store.getSession(KEYS.daily) };

    store.forgetProject("news");

    expect(store.getSession(KEYS.news2)).toEqual(before.news2);
    expect(store.getSession(KEYS.daily)).toEqual(before.daily);
    expect(store.getSession(KEYS.news2)?.usage.totalRuns).toBe(1);
  });

  it("FS-3 폴더가 옮겨진 뒤 forgetProject 하면 같은 세션 키가 새 세션으로 시작한다", async () => {
    const store = await seeded();
    const old = store.getSession(KEYS.news);
    // 삭제가 하는 일: 상태 폴더를 이름 경로 밖으로 옮긴다
    fs.renameSync(stateDirOf("news"), path.join(tempDir, "moved-away"));

    store.forgetProject("news");
    const fresh = store.getOrCreateSession(KEYS.news);

    expect(fresh.sessionId).not.toBe(old?.sessionId);
    expect(fresh.usage.totalRuns).toBe(0);
  });

  it("FS-4 forgetProject 는 캐시만 비운다 — 상태 폴더를 다시 만들지 않고, 보관본의 세션은 목록에 나오지 않는다", async () => {
    const store = await seeded();
    const archive = dataLayout(tempDir).projectArchive("news", "20261013-030405");
    fs.mkdirSync(archive.dir, { recursive: true });
    fs.renameSync(stateDirOf("news"), archive.stateDir);

    store.forgetProject("news");
    await store.settleProject("news");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(fs.existsSync(stateDirOf("news"))).toBe(false);
    const keys = store.getDiagnostics().sessions.map((session) => session.key).sort();
    expect(keys).toEqual([KEYS.daily, KEYS.news2]);
  });

  it("FS-5 settleProject 는 그 프로젝트의 대기 중인 쓰기가 디스크에 닿은 뒤 돌아온다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const created = store.getOrCreateSession(KEYS.news);
    const file = dataLayout(tempDir).projectState("news").sessionStoreFile;
    expect(fs.existsSync(file)).toBe(false);

    await store.settleProject("news");

    const onDisk = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, { sessionId: string }>;
    expect(onDisk[KEYS.news]?.sessionId).toBe(created.sessionId);
    await expect(store.settleProject("news2")).resolves.toBeUndefined();
    expect(fs.existsSync(stateDirOf("news2"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// /resume — conversation list (T-021 → T-942). Both stores implement the same contract, so the shared cases
// run against each (C-10~C-16); file-only cases follow (C-08·C-12 write count·C-17~C-19).
// Since T-942 the list also carries the seat's current conversation (`current: true`) and a conversation
// counts only once it had a run (D25) — so each case gives its conversation a turn, and "closed" below means
// the rows that are not the current one.
// ---------------------------------------------------------------------------

type ResumeStore = FileBackedSessionStore;

/** One accepted run in the seat's current conversation, with the given picker line. */
function addTurn(store: ResumeStore, key: string, preview: string): string {
  const sessionId = store.getOrCreateSession(key).sessionId;
  store.markRunAccepted({ sessionKey: key, sessionId, runId: `run-${preview}`, acceptedAt: new Date().toISOString() });
  store.notePreview(key, sessionId, preview);
  return sessionId;
}

/** What an older build stored as the picker line of a new project's conversation (T-2176). */
const KICKOFF_PREVIEW = previewOf(renderProjectKickoff(realPrompts().projectKickoff, "crawl"));

/** The rows other than the conversation the seat shows. */
function closedRows(store: ResumeStore, key: string) {
  return store.listClosedSessions(key).filter((item) => item.current !== true);
}

describe.each([
  {
    name: "FileBackedSessionStore",
    make: (dir: string) => new FileBackedSessionStore({ dataDir: dir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }),
  },
  {
    name: "InMemorySessionStore",
    make: (_dir: string) => new InMemorySessionStore(),
  },
])("$name — 대화 목록 (/resume)", ({ make }) => {
  const KEY = "project:main:cli";
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-closed-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("C-10 대화가 있던 세션을 reset 하면 옛 id 가 미리보기와 함께 목록에 남는다", async () => {
    const store = make(tempDir);
    const a = addTurn(store, KEY, "p");
    await store.resetSession(KEY);
    const b = store.getSession(KEY)!.sessionId;
    expect(b).not.toBe(a);
    const list = closedRows(store, KEY);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ sessionId: a, preview: "p" });
    expect(Number.isNaN(Date.parse(list[0]!.closedAt))).toBe(false);
  });

  it("C-11 빈 세션(턴 없음)의 reset 은 목록을 늘리지 않는다", async () => {
    const store = make(tempDir);
    store.getOrCreateSession(KEY);
    await store.resetSession(KEY);
    await store.resetSession(KEY);
    expect(closedRows(store, KEY)).toEqual([]);
  });

  it("C-12 resume — 고른 id 가 현재, 현재 id 는 목록으로, 고른 id 는 목록에서 빠진다", async () => {
    const store = make(tempDir);
    const a = addTurn(store, KEY, "A");
    await store.resetSession(KEY);
    const b = addTurn(store, KEY, "B");
    const resumed = await store.resumeSession(KEY, a);
    expect(resumed?.sessionId).toBe(a);
    expect(store.getSession(KEY)!.sessionId).toBe(a);
    expect(closedRows(store, KEY).map((item) => item.sessionId)).toEqual([b]);
  });

  it("C-14 목록에 없는 id · 다른 key 의 id 는 null 이고 아무것도 바뀌지 않는다", async () => {
    const store = make(tempDir);
    const OTHER = "project:main:other";
    const otherOld = addTurn(store, OTHER, "o");
    await store.resetSession(OTHER);
    addTurn(store, KEY, "k");
    await store.resetSession(KEY);
    const current = store.getSession(KEY)!.sessionId;
    const before = store.listClosedSessions(KEY);

    expect(await store.resumeSession(KEY, "no-such-id")).toBeNull();
    expect(await store.resumeSession(KEY, otherOld)).toBeNull();
    expect(await store.resumeSession("project:main:unknown", otherOld)).toBeNull();
    expect(store.getSession(KEY)!.sessionId).toBe(current);
    expect(store.listClosedSessions(KEY)).toEqual(before);
  });

  it("C-15 A→clear→B→clear→C, resume A, 다시 resume C — 현재 C, 목록에 A·B 가 하나씩", async () => {
    const store = make(tempDir);
    const a = addTurn(store, KEY, "A");
    await store.resetSession(KEY);
    const b = addTurn(store, KEY, "B");
    await store.resetSession(KEY);
    const c = addTurn(store, KEY, "C");
    await store.resumeSession(KEY, a);
    await store.resumeSession(KEY, c);
    expect(store.getSession(KEY)!.sessionId).toBe(c);
    const listed = closedRows(store, KEY).map((item) => item.sessionId);
    expect([...listed].sort()).toEqual([a, b].sort());
    expect(new Set(listed).size).toBe(listed.length);
  });

  it("C-16 S-04 reset 21회 — 닫은 대화 21개가 전부 목록에 남는다 (20개 상한 없음)", async () => {
    const store = make(tempDir);
    const seen: string[] = [];
    for (let i = 0; i < 21; i += 1) {
      seen.push(addTurn(store, KEY, `turn ${i}`));
      await store.resetSession(KEY);
    }
    const listed = closedRows(store, KEY).map((item) => item.sessionId);
    expect(listed).toHaveLength(21);
    expect([...listed].sort()).toEqual([...seen].sort());
  });

  it("S-1·S-2 저장된 시작 지시문은 사용자가 친 첫 글로 한 번만 바뀐다 (T-2176)", () => {
    const store = make(tempDir);
    const id = addTurn(store, KEY, KICKOFF_PREVIEW);
    const shown = () => store.listClosedSessions(KEY).find((item) => item.sessionId === id)?.preview;
    store.notePreview(KEY, id, "첫 글");
    expect(shown()).toBe("첫 글");
    store.notePreview(KEY, id, "둘째 글");
    expect(shown()).toBe("첫 글");
  });
});

describe("FileBackedSessionStore — 대화 목록의 영속 (/resume)", () => {
  const KEY = "project:main:cli";
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-closed-file-"));
    storePath = dataLayout(tempDir).projectState("main").sessionStoreFile;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("C-12 resume 한 번은 sessions.json 쓰기 한 번이다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const a = addTurn(store, KEY, "A");
    await store.resetSession(KEY);
    addTurn(store, KEY, "B");
    await store.settleProject("main");
    const rename = vi.spyOn(fs, "renameSync");
    await store.resumeSession(KEY, a);
    await store.settleProject("main");
    expect(rename.mock.calls.filter(([, target]) => target === storePath)).toHaveLength(1);
  });

  it("C-13 resume 은 logCutAt(옛 resetAt) 을 바꾸지 않는다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    addTurn(store, KEY, "A");
    await store.resetSession(KEY);
    const cleared = store.getSession(KEY)!.sessionId;
    const resetAt = store.getLogCutAt(KEY);
    expect(resetAt).toBeDefined();
    store.notePreview(KEY, cleared, "B");
    store.markRunAccepted({ sessionKey: KEY, sessionId: cleared, runId: "run-B", acceptedAt: new Date().toISOString() });
    await store.resetSession(KEY);
    await new Promise((r) => setTimeout(r, 5));
    await store.resumeSession(KEY, cleared);
    expect(store.getLogCutAt(KEY)).toBe(resetAt);
  });

  it("C-18 reset 뒤 파일의 모르는 옛 칸은 키·값 그대로 통과한다 (T-949)", async () => {
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    const before = { sessionId: "old-id", updatedAt: 1, createdAt: 1, label: "이름", tags: ["t"], totalRuns: 3 };
    fs.writeFileSync(storePath, JSON.stringify({ [KEY]: before }));
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    await store.resetSession(KEY);
    await store.settleProject("main");
    const onDisk = JSON.parse(fs.readFileSync(storePath, "utf-8"))[KEY];
    expect(onDisk).toMatchObject({ label: "이름", tags: ["t"], totalRuns: 3, createdAt: 1 });
    expect(onDisk.closedSessions).toBeUndefined();
  });

  it("C-19 resume 뒤 새 스토어 인스턴스가 같은 현재 id·목록을 읽는다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const a = addTurn(store, KEY, "A");
    await store.resetSession(KEY);
    addTurn(store, KEY, "B");
    await store.resumeSession(KEY, a);
    await store.settleProject("main");
    const expectedList = store.listClosedSessions(KEY);
    const reread = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    expect(reread.getSession(KEY)!.sessionId).toBe(a);
    expect(reread.listClosedSessions(KEY)).toEqual(expectedList);
  });

  /** Two conversations on disk, the current one holding the start instruction as its picker line. */
  async function seedKickoffPreview(): Promise<{ file: string; id: string; open: () => ResumeStore }> {
    const open = (): ResumeStore =>
      new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const store = open();
    addTurn(store, KEY, "다른 대화");
    await store.resetSession(KEY);
    const id = addTurn(store, KEY, "나중에 바꿀 값");
    await store.settleProject("main");
    const file = dataLayout(tempDir).projectState("main").conversationListFile;
    const doc = JSON.parse(fs.readFileSync(file, "utf-8"));
    doc.conversations[id].preview = KICKOFF_PREVIEW;
    fs.writeFileSync(file, JSON.stringify(doc));
    return { file, id, open };
  }

  it("S-3 디스크에 남은 시작 지시문만 바뀌고 다른 대화와 나머지 칸은 그대로다 (T-2176)", async () => {
    const { file, id, open } = await seedKickoffPreview();
    const expected = JSON.parse(fs.readFileSync(file, "utf-8"));
    expected.conversations[id].preview = "첫 글";
    const store = open();
    store.notePreview(KEY, id, "첫 글");
    await store.settleProject("main");
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual(expected);
    expect(open().listClosedSessions(KEY).find((item) => item.sessionId === id)?.preview).toBe("첫 글");
  });

  it("S-4 두 스토어가 같은 시작 지시문을 읽어 두었어도 먼저 적은 글이 남는다 (T-2176)", async () => {
    const { file, id } = await seedKickoffPreview();
    // One file object for both, as assembly wires it: the read cache and the write queue are shared.
    const conversationFiles = new ConversationListFiles();
    const [a, b] = [0, 1].map(() => new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles })) as [ResumeStore, ResumeStore];
    for (const store of [a, b]) {
      expect(store.listClosedSessions(KEY).find((item) => item.sessionId === id)?.preview).toBe(KICKOFF_PREVIEW);
    }
    a.notePreview(KEY, id, "첫 글");
    await a.settleProject("main");
    b.notePreview(KEY, id, "둘째 글");
    await b.settleProject("main");
    expect(JSON.parse(fs.readFileSync(file, "utf-8")).conversations[id].preview).toBe("첫 글");
  });
});

describe("FileBackedSessionStore.settleAll — 종료 전 모든 프로젝트의 쓰기 (T-1230)", () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-file-session-settle-all-"));
  });
  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("FS-S1 두 프로젝트의 seat·conversation 쓰기가 돌아온 시점에 모두 디스크에 있다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    const alpha = store.getOrCreateSession("project:alpha:cli:main");
    const beta = store.getOrCreateSession("project:beta:cli:main");

    await store.settleAll();

    for (const [projectId, key, session] of [
      ["alpha", "project:alpha:cli:main", alpha],
      ["beta", "project:beta:cli:main", beta],
    ] as const) {
      const state = dataLayout(tempDir).projectState(projectId);
      expect(new SessionStoreFiles().read(state.sessionStoreFile)[key]?.sessionId).toBe(session.sessionId);
      expect(new ConversationListFiles().read(state.conversationListFile)[session.sessionId]).toBeDefined();
    }
  });

  it("FS-S2 쓰기가 없으면 바로 끝난다", async () => {
    const store = new FileBackedSessionStore({ dataDir: tempDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() });
    await expect(store.settleAll()).resolves.toBeUndefined();
  });
});
