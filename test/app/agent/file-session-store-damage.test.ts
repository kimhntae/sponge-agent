/**
 * T-1318 — 대화 목록(`conversations.json`)이 깨지거나 못 읽히면 그 프로젝트 이름을 붙여 보고한다.
 * 좌석 파일(`sessions.json`)은 다시 만들어지는 상태라 보고하지 않는다. 동작(빈 목록·읽기 불가 throw)은 그대로다.
 * T-1344 — 깨졌는데 옮기지 못하면 두 파일 모두 원본을 두고 던진다. 보고는 대화 목록만(quarantine_failed).
 * T-1345 — 대화 목록에서 스키마에 안 맞아 빠진 대화는 원본을 복사한 그 한 번 rejected(빠진 수 포함)로 보고한다. 좌석 파일은 보고하지 않는다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { ConversationListFiles, SessionStoreFiles } from "../../../src/platform/config/sessions/store.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import type { UserStoreProblem } from "../../../src/contracts/projects/user-store-problem.js";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

let tempDir: string;
let problems: UserStoreProblem[];
let clock: number;
const stateOf = (projectId: string) => dataLayout(tempDir).projectState(projectId);
const keyOf = (projectId: string) => `project:${projectId}:cli:main`;

function makeStore(): FileBackedSessionStore {
  return new FileBackedSessionStore({
    dataDir: tempDir,
    files: new SessionStoreFiles(() => clock),
    conversationFiles: new ConversationListFiles(() => clock),
    onConversationListProblem: (p) => problems.push(p),
  });
}

function put(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-conv-damage-"));
  problems = [];
  clock = 1_000_000;
});
afterEach(() => {
  for (const id of ["p", "a", "b"]) {
    const f = stateOf(id).conversationListFile;
    if (fs.existsSync(f)) fs.chmodSync(f, 0o600);
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("FileBackedSessionStore 대화 목록 손상 보고 (T-1318)", () => {
  it("USD-FS-1 깨진 대화 목록은 첫 조회에서 그 프로젝트·옮긴 경로로 corrupt 1회", async () => {
    const file = stateOf("p").conversationListFile;
    put(file, "{not json");
    const store = makeStore();
    store.getOrCreateSession(keyOf("p"));
    await store.settleAll();
    expect(problems).toEqual([
      { store: "conversationList", kind: "corrupt", projectId: "p", path: `${file}.corrupt-${clock}` },
    ]);
    expect(fs.readFileSync(problems[0]!.path, "utf-8")).toBe("{not json");
  });

  it("USD-FS-2 좌석 파일만 깨지면 보고하지 않는다", async () => {
    put(stateOf("p").sessionStoreFile, "{not json");
    const store = makeStore();
    store.getOrCreateSession(keyOf("p"));
    await store.settleAll();
    expect(problems).toEqual([]);
  });

  it("USD-FS-3 두 프로젝트 중 깨진 쪽 이름으로만 보고한다", async () => {
    put(stateOf("b").conversationListFile, "{not json");
    const store = makeStore();
    store.getOrCreateSession(keyOf("a"));
    store.getOrCreateSession(keyOf("b"));
    await store.settleAll();
    expect(problems.map((p) => [p.projectId, p.kind])).toEqual([["b", "corrupt"]]);
  });

  it("USD-FS-4 목록을 들고 있는 동안 파일이 깨지면 다음 쓰기에서 그 프로젝트로 corrupt 1회", async () => {
    const store = makeStore();
    store.getOrCreateSession(keyOf("p"));
    await store.settleAll();
    expect(problems).toEqual([]);
    const file = stateOf("p").conversationListFile;
    put(file, "{not json");
    clock += 60_000; // past the file read cache, so the queued write reads the file again
    await store.resetSession(keyOf("p"));
    await store.settleAll();
    expect(problems).toEqual([
      { store: "conversationList", kind: "corrupt", projectId: "p", path: `${file}.corrupt-${clock}` },
    ]);
  });

  it.skipIf(isRoot)("USD-FS-5 읽을 수 없는 대화 목록은 원래 경로로 unreadable 을 알리고 전처럼 던진다", () => {
    const file = stateOf("p").conversationListFile;
    put(file, JSON.stringify({ version: 1, conversations: {} }));
    fs.chmodSync(file, 0o000);
    const store = makeStore();
    expect(() => store.getOrCreateSession(keyOf("p"))).toThrow();
    expect(problems).toEqual([{ store: "conversationList", kind: "unreadable", projectId: "p", path: file }]);
  });

  it("USD-FS-6 옮기지 못하는 깨진 대화 목록 — 원본 그대로, 그 프로젝트·원래 경로로 quarantine_failed, 조회는 던진다 (T-1344)", async () => {
    const file = stateOf("p").conversationListFile;
    put(file, "{not json");
    put(`${file}.corrupt-${clock}`, "OLD COPY");
    const store = makeStore();
    expect(() => store.getOrCreateSession(keyOf("p"))).toThrow();
    await store.settleAll();
    expect(problems).toEqual([{ store: "conversationList", kind: "quarantine_failed", projectId: "p", path: file }]);
    expect(fs.readFileSync(file, "utf-8")).toBe("{not json");
    expect(fs.readFileSync(`${file}.corrupt-${clock}`, "utf-8")).toBe("OLD COPY");
  });

  it("USD-FS-7 옮기지 못하는 깨진 좌석 파일 — 원본 그대로, 보고 0회 (T-1344)", async () => {
    const file = stateOf("p").sessionStoreFile;
    put(file, "{not json");
    put(`${file}.corrupt-${clock}`, "OLD COPY");
    const store = makeStore();
    expect(() => store.getOrCreateSession(keyOf("p"))).toThrow();
    await store.settleAll();
    expect(problems).toEqual([]);
    expect(fs.readFileSync(file, "utf-8")).toBe("{not json");
    expect(fs.readFileSync(`${file}.corrupt-${clock}`, "utf-8")).toBe("OLD COPY");
  });
});

const conversation = (sessionId: string, at: number) => ({
  sessionId,
  createdAt: at,
  updatedAt: at,
  origin: { channel: "cli", seat: "project:p:cli:main" },
  kind: "owner-direct",
  preview: "",
  usage: {
    totalRuns: 0,
    completedRuns: 0,
    failedRuns: 0,
    toolCalls: 0,
    assistantMessages: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
  },
});
const listWith = (good: string[], rejected: number) =>
  JSON.stringify({
    version: 1,
    conversations: {
      ...Object.fromEntries(good.map((id, i) => [id, conversation(id, i + 1)])),
      ...Object.fromEntries(Array.from({ length: rejected }, (_, i) => [`bad${i}`, { foo: i }])),
    },
  });

describe("FileBackedSessionStore 대화 목록 거부 항목 보고 (T-1345)", () => {
  it("USD-FS-8 대화 목록 거부 항목 → 그 프로젝트·파일 경로·빠진 수로 한 번, 맞는 대화는 남는다 (T-1627: 사본 없음)", async () => {
    const file = stateOf("p").conversationListFile;
    put(file, listWith(["keep"], 2));
    const store = makeStore();
    store.getOrCreateSession(keyOf("p"));
    store.getOrCreateSession(keyOf("p"));
    expect(store.hasConversation(keyOf("p"), "keep")).toBe(true);
    await store.settleAll();
    expect(problems).toEqual([
      { store: "conversationList", kind: "rejected", projectId: "p", path: file, count: 2 },
    ]);
  });

  it("USD-FS-9 좌석 파일 거부 항목은 보고하지 않는다 — 맞는 좌석은 읽힌다", async () => {
    put(
      stateOf("p").sessionStoreFile,
      JSON.stringify({ [keyOf("p")]: { sessionId: "seat-a", updatedAt: 1 }, "project:p:cli:other": { sessionId: 5 } }),
    );
    const store = makeStore();
    expect(store.getOrCreateSession(keyOf("p")).sessionId).toBe("seat-a");
    await store.settleAll();
    expect(problems).toEqual([]);
  });

  it("USD-FS-10 목록을 들고 있는 동안 거부 항목이 생기면 다음 쓰기에서 같은 모양으로 한 번, 쓰기는 성공하고 거부 항목은 남는다 (T-1627)", async () => {
    const store = makeStore();
    store.getOrCreateSession(keyOf("p"));
    await store.settleAll();
    expect(problems).toEqual([]);
    const file = stateOf("p").conversationListFile;
    put(file, listWith(["keep"], 3));
    clock += 60_000; // past the file read cache, so the queued write reads the file again
    await store.resetSession(keyOf("p"));
    await store.settleAll();
    expect(problems).toEqual([
      { store: "conversationList", kind: "rejected", projectId: "p", path: file, count: 3 },
    ]);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf-8")) as { conversations: Record<string, unknown> };
    expect(Object.keys(onDisk.conversations).filter((k) => k.startsWith("bad"))).toHaveLength(3);
  });
});
