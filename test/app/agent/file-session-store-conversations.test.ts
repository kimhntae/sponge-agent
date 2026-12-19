/**
 * T-942 — 자리(세션 키)와 대화(sessionId) 를 나눈 store 의 동작: 옮기기(M), 붙기(C), 닫힘(X), 통계(S).
 * 실제 임시 폴더에 두 파일(`sessions.json`·`conversations.json`)을 쓰고 공개 API 와 파일 형식으로만 확인한다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { ConversationListFiles, SessionStoreFiles, type MapFiles } from "../../../src/platform/config/sessions/store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import type { SeatClass } from "../../../src/core/sessions/conversation-list.js";
import type { SeatEnterOptions } from "../../../src/contracts/sessions/store.js";
import type { SessionEntry } from "../../../src/contracts/sessions/session-store-file.js";
import type { ConversationItem } from "../../../src/contracts/sessions/conversation-list-file.js";

const CLI = "project:main:cli:main";
const TG = "project:main:tg:42";
const TOPIC = "project:main:tg:42:topic:377";
const GROUP = "project:main:tg:-100123";
const CRON = "project:main:cron:job-1";

const OWNER_CLI: SeatEnterOptions = { kind: "owner-direct", channel: "cli", pinned: false, follow: true };
const OWNER_TG: SeatEnterOptions = { kind: "owner-direct", channel: "telegram", pinned: false, follow: true };

/** Like assembly's classifier (owner id 42). */
function classify(key: string): SeatClass {
  if (key.endsWith(":cli:main")) return { kind: "owner-direct", pinned: false, channel: "cli" };
  const tg = /:tg:(-?\d+)(?::topic:\d+)?$/.exec(key);
  if (tg) return { kind: tg[1] === "42" ? "owner-direct" : "third-party", pinned: key.includes(":topic:"), channel: "telegram" };
  if (key.includes(":cron:")) return { kind: "cron", pinned: false, channel: "system" };
  if (key.includes(":subagent:")) return { kind: "subagent", pinned: false, channel: "system" };
  return { kind: "third-party", pinned: false, channel: "system" };
}

let tempDir: string;
const stateOf = (projectId = "main") => dataLayout(tempDir).projectState(projectId);
const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, "utf-8"));
const conversationsOnDisk = (projectId = "main"): Record<string, ConversationItem> =>
  readJson(stateOf(projectId).conversationListFile).conversations;

function makeStore(logger?: InMemoryStructuredLogger, files?: { seats?: MapFiles<SessionEntry>; conversations?: MapFiles<ConversationItem> }) {
  return new FileBackedSessionStore(
    {
      dataDir: tempDir,
      files: files?.seats ?? new SessionStoreFiles(),
      conversationFiles: files?.conversations ?? new ConversationListFiles(),
      classifySeat: classify,
    },
    logger,
  );
}

/** One accepted run in the conversation the seat shows. */
function turn(store: FileBackedSessionStore, key: string, runId: string, atMs = Date.now()): string {
  const sessionId = store.getSession(key)!.sessionId;
  store.markRunAccepted({ sessionKey: key, sessionId, runId, acceptedAt: new Date(atMs).toISOString() });
  return sessionId;
}

function writeLegacySeats(seats: Record<string, unknown>, projectId = "main"): string {
  const file = stateOf(projectId).sessionStoreFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(seats, null, 2));
  return file;
}

const events = (logger: InMemoryStructuredLogger, name: string) => logger.snapshot().filter((e) => e.event === name);

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-conversations-"));
});
afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 모르는 칸 통과
// ---------------------------------------------------------------------------

/** 옛 빌드의 자리 항목 — 13칸 통계·label·tags·resetAt·closedSessions 를 모두 담은 고정 픽스처. */
const LEGACY_ENTRY = {
  sessionId: "cur-1",
  updatedAt: 1_700_000_000_000,
  createdAt: 1_690_000_000_000,
  label: "옛 이름",
  tags: ["wip"],
  inputTokens: 100,
  outputTokens: 40,
  cacheReadTokens: 5,
  cacheWriteTokens: 6,
  lastRunId: "run-old",
  totalRuns: 3,
  completedRuns: 2,
  failedRuns: 1,
  toolCallCount: 7,
  assistantMessageCount: 3,
  model: "anthropic/claude",
  resetAt: 1_695_000_000_000,
  closedSessions: [{ sessionId: "closed-1", closedAt: 1_694_000_000_000, preview: "닫은 대화" }],
};

describe("sessions.json 의 모르는 칸 통과 (T-949)", () => {
  it("옛 빌드가 남긴 칸(usage·label·tags·resetAt·closedSessions)은 읽지도 지우지도 않고 그대로 통과한다", async () => {
    const file = writeLegacySeats({ [CLI]: LEGACY_ENTRY });
    const store = makeStore();
    turn(store, CLI, "run-new");
    store.patchSessionMeta(CLI, { label: "새 이름" });
    await store.resetSession(CLI);
    await store.settleProject("main");
    const onDisk = readJson(file)[CLI];
    const { sessionId: _s, updatedAt: _u, ...legacyFields } = LEGACY_ENTRY;
    expect(onDisk).toMatchObject(legacyFields);
    // The new label lives on the conversation, not in the seat's legacy field.
    expect(onDisk.label).toBe("옛 이름");
  });

  it("conversations.json 이 없으면 옮기지 않고 빈 목록이다 — 옛 자리가 있어도 대화로 만들지 않고 보관 파일도 없다", () => {
    const logger = new InMemoryStructuredLogger();
    const file = writeLegacySeats({ [CLI]: { sessionId: "now", updatedAt: 1, totalRuns: 3 } });
    const store = makeStore(logger);
    expect(store.listClosedSessions(CLI)).toEqual([]);
    expect(fs.existsSync(stateOf().conversationListFile)).toBe(false);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["sessions.json"]);
    expect(logger.snapshot().filter((e) => e.level === "error")).toHaveLength(0);
  });

  it("M-07 sessions.json 이 없는 새 프로젝트 → 빈 목록, 에러 없음", () => {
    const logger = new InMemoryStructuredLogger();
    const store = makeStore(logger);
    expect(store.getSession(CLI)).toBeNull();
    expect(store.listClosedSessions(CLI)).toEqual([]);
    expect(fs.existsSync(stateOf().conversationListFile)).toBe(false);
    expect(logger.snapshot().filter((e) => e.level === "error")).toHaveLength(0);
  });
});

describe("붙기 (C — store enterSeat)", () => {
  it("C-01 새 CLI 자리는 Telegram 이 쌓은 본인 최근 대화에 붙는다", () => {
    const store = makeStore();
    store.enterSeat(TG, OWNER_TG);
    const c = turn(store, TG, "r1");
    expect(store.enterSeat(CLI, OWNER_CLI).session.sessionId).toBe(c);
  });

  it("C-05 토픽 자리는 후보가 있어도 새 대화", () => {
    const store = makeStore();
    store.enterSeat(CLI, OWNER_CLI);
    const c = turn(store, CLI, "r1");
    const topic = store.enterSeat(TOPIC, { kind: "owner-direct", channel: "telegram", pinned: true, follow: true });
    expect(topic.session.sessionId).not.toBe(c);
  });

  it("C-07 다른 자리가 새 대화에 쓰면 follow 자리는 옮기고 session.seat.followed 1회", () => {
    const logger = new InMemoryStructuredLogger();
    const store = makeStore(logger);
    store.enterSeat(TG, OWNER_TG);
    // Turns a second apart: the follow rule compares the newer turn with the time the seat last looked (ms).
    const t0 = Date.now() + 1_000;
    const first = turn(store, TG, "r1", t0);
    store.enterSeat(CLI, OWNER_CLI);
    // CLI starts over; its new conversation gets a turn.
    return store.resetSession(CLI).then(() => {
      const fresh = turn(store, CLI, "r2", t0 + 1_000);
      expect(fresh).not.toBe(first);
      const result = store.enterSeat(TG, OWNER_TG);
      expect(result.session.sessionId).toBe(fresh);
      expect(result.movedFrom).toBe(first);
      const followed = events(logger, "session.seat.followed");
      expect(followed).toHaveLength(1);
      expect(followed[0]).toMatchObject({ level: "info", sessionKey: TG, from: first, to: fresh });
    });
  });

  it("C-08 /resume 으로 고른 옛 대화 뒤 다른 자리가 쓰지 않으면 follow 해도 그대로 · 로그 0회", async () => {
    const logger = new InMemoryStructuredLogger();
    const store = makeStore(logger);
    store.enterSeat(CLI, OWNER_CLI);
    const a = turn(store, CLI, "r1");
    await store.resetSession(CLI);
    turn(store, CLI, "r2");
    await store.resumeSession(CLI, a);
    expect(store.enterSeat(CLI, OWNER_CLI).session.sessionId).toBe(a);
    expect(events(logger, "session.seat.followed")).toHaveLength(0);
  });

  it("C-09 follow: false (CLI 재연결) 는 포인터 불변 · 로그 0회", async () => {
    const logger = new InMemoryStructuredLogger();
    const store = makeStore(logger);
    store.enterSeat(CLI, OWNER_CLI);
    const mine = turn(store, CLI, "r1");
    store.enterSeat(TG, OWNER_TG);
    await store.resetSession(TG);
    turn(store, TG, "r2");
    expect(store.enterSeat(CLI, { ...OWNER_CLI, follow: false }).session.sessionId).toBe(mine);
    expect(events(logger, "session.seat.followed")).toHaveLength(0);
  });

  it("C-10 PM-15 cron·제3자 자리는 본인 대화에 붙지 않는다", async () => {
    const store = makeStore();
    store.enterSeat(CLI, OWNER_CLI);
    const own = turn(store, CLI, "r1");
    const cron = store.getOrCreateSession(CRON);
    const group = store.enterSeat(GROUP, { kind: "third-party", channel: "telegram", pinned: false, follow: true }).session;
    expect(cron.sessionId).not.toBe(own);
    expect(group.sessionId).not.toBe(own);
    await store.settleProject("main");
    expect(conversationsOnDisk()[cron.sessionId]?.kind).toBe("cron");
    expect(conversationsOnDisk()[group.sessionId]?.kind).toBe("third-party");
  });

  it("C-11 같은 입력으로 enterSeat 두 번 → 같은 sessionId", () => {
    const store = makeStore();
    const first = store.enterSeat(CLI, OWNER_CLI).session.sessionId;
    expect(store.enterSeat(CLI, OWNER_CLI).session.sessionId).toBe(first);
  });
});

// ---------------------------------------------------------------------------
// 닫힘 (D22·D23)
// ---------------------------------------------------------------------------

describe("닫힘 (X)", () => {
  async function shared(): Promise<{ store: FileBackedSessionStore; c: string }> {
    const store = makeStore();
    store.enterSeat(CLI, OWNER_CLI);
    const c = turn(store, CLI, "r1");
    store.enterSeat(TG, OWNER_TG);
    expect(store.getSession(TG)!.sessionId).toBe(c);
    return { store, c };
  }
  const itemOf = (store: FileBackedSessionStore, key: string, id: string) =>
    store.listClosedSessions(key).find((row) => row.sessionId === id);

  it("X-01 두 자리가 보는 대화 c — A /clear 뒤에도 c 는 열려 있고 B 포인터 c, c 는 후보에 남는다", async () => {
    const { store, c } = await shared();
    await store.resetSession(CLI);
    expect(store.getSession(TG)!.sessionId).toBe(c);
    expect(itemOf(store, TG, c)?.closed).toBe(false);
    const third = store.enterSeat("project:main:tg:42:x", OWNER_TG).session.sessionId;
    expect(third).toBe(c);
  });

  it("X-02 혼자 보던 대화(턴 있음)를 /clear → closedAt 이 생긴다", async () => {
    const store = makeStore();
    store.enterSeat(CLI, OWNER_CLI);
    const c = turn(store, CLI, "r1");
    await store.resetSession(CLI);
    expect(itemOf(store, CLI, c)?.closed).toBe(true);
    await store.settleProject("main");
    expect(typeof conversationsOnDisk()[c]?.closedAt).toBe("number");
  });

  it("X-03 턴 없는 대화는 /clear·delete 로 떠나면 항목이 없어진다", async () => {
    const store = makeStore();
    const a = store.enterSeat(CLI, OWNER_CLI).session.sessionId;
    await store.resetSession(CLI);
    const b = store.getSession(CLI)!.sessionId;
    await store.deleteSession(CLI);
    await store.settleProject("main");
    expect(conversationsOnDisk()[a]).toBeUndefined();
    expect(conversationsOnDisk()[b]).toBeUndefined();
  });

  it("X-04 닫힌 대화를 /resume 하거나 거기에 턴이 쌓이면 closedAt 이 지워진다", async () => {
    const store = makeStore();
    store.enterSeat(CLI, OWNER_CLI);
    const a = turn(store, CLI, "r1");
    await store.resetSession(CLI);
    turn(store, CLI, "r2");
    await store.resumeSession(CLI, a);
    expect(itemOf(store, CLI, a)?.closed).toBe(false);

    // A late turn of a closed conversation (a run accepted before the clear) reopens it too.
    await store.resetSession(CLI);
    expect(itemOf(store, CLI, a)?.closed).toBe(true);
    store.markRunAccepted({ sessionKey: CLI, sessionId: a, runId: "late", acceptedAt: new Date().toISOString() });
    expect(itemOf(store, CLI, a)?.closed).toBe(false);
  });

  it("X-05 sessions.delete 는 대화 항목을 지우지 않는다 — A 자리만 없어지고 B 가 보는 c 는 열려 있다", async () => {
    const { store, c } = await shared();
    await store.deleteSession(CLI);
    expect(store.getSession(CLI)).toBeNull();
    expect(store.getSession(TG)!.sessionId).toBe(c);
    expect(store.hasConversation(TG, c)).toBe(true);
    await store.settleProject("main");
    expect(conversationsOnDisk()[c]?.closedAt).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 통계·명령 (D19·D20)
// ---------------------------------------------------------------------------

describe("통계·명령 (S)", () => {
  it("S-01 두 자리가 한 대화로 run 각 1회 → 대화 실행 수 2, 자리 항목에는 통계를 쓰지 않는다", async () => {
    const store = makeStore();
    store.enterSeat(CLI, OWNER_CLI);
    const c = turn(store, CLI, "r1");
    store.enterSeat(TG, OWNER_TG);
    turn(store, TG, "r2");
    expect(store.getSession(CLI)!.usage.totalRuns).toBe(2);
    expect(store.getSession(TG)!.usage.totalRuns).toBe(2);
    await store.settleProject("main");
    expect(conversationsOnDisk()[c]?.usage.totalRuns).toBe(2);
    const seats = readJson(stateOf().sessionStoreFile);
    for (const key of [CLI, TG]) {
      expect(seats[key].totalRuns).toBeUndefined();
      expect(seats[key].lastRunId).toBeUndefined();
    }
  });

  it("S-02 recordRunUsage 를 없는 대화 id 로 → 아무 항목도 생기지 않고 경고 1회 (WARN-01)", async () => {
    const logger = new InMemoryStructuredLogger();
    const store = makeStore(logger);
    store.enterSeat(CLI, OWNER_CLI);
    store.recordRunUsage(CLI, "no-such-conversation", { inputTokens: 1, outputTokens: 1 });
    const warned = events(logger, "session-store.usage.unknown-conversation");
    expect(warned).toHaveLength(1);
    expect(warned[0]!.level).toBe("warn");
    await store.settleProject("main");
    expect(Object.values(readJson(stateOf().sessionStoreFile)).some((s: any) => s.sessionId === "")).toBe(false);
    expect(conversationsOnDisk()["no-such-conversation"]).toBeUndefined();
  });

  it("S-03 label 은 대화 항목에 저장되고, 같은 대화를 보는 다른 자리 list 에도 보인다", async () => {
    const store = makeStore();
    store.enterSeat(CLI, OWNER_CLI);
    const c = turn(store, CLI, "r1");
    store.enterSeat(TG, OWNER_TG);
    expect(store.patchSessionMeta(CLI, { label: "작업", tags: ["a"] })).toMatchObject({ label: "작업", tags: ["a"] });
    expect(store.listSessions({ projectId: "main" }).find((s) => s.key === TG)).toMatchObject({ label: "작업", tags: ["a"] });
    await store.settleProject("main");
    expect(conversationsOnDisk()[c]).toMatchObject({ label: "작업", tags: ["a"] });
  });

  it("쓰기 실패는 session-store.write-failed 경고로 남고 처리 안 된 rejection 이 없다 (D20)", async () => {
    const failing = new ConversationListFiles();
    failing.update = () => Promise.reject(new Error("disk full"));
    const logger = new InMemoryStructuredLogger();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const store = makeStore(logger, { conversations: failing });
      store.enterSeat(CLI, OWNER_CLI);
      await new Promise((r) => setTimeout(r, 20));
      const failed = events(logger, "session-store.write-failed");
      expect(failed.length).toBeGreaterThan(0);
      expect(failed[0]).toMatchObject({ level: "warn", reason: "disk full" });
      expect(String((failed[0] as Record<string, unknown>)["file"])).toContain("conversations.json");
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("PM-10 대화 목록은 프로젝트를 넘지 않는다", async () => {
    const store = makeStore();
    const NEWS = "project:news:cli:main";
    const DAILY = "project:daily:cli:main";
    store.enterSeat(NEWS, OWNER_CLI);
    const newsConv = turn(store, NEWS, "r1");
    const daily = store.enterSeat(DAILY, OWNER_CLI).session.sessionId;
    expect(daily).not.toBe(newsConv);
    turn(store, DAILY, "r2");
    expect(store.listClosedSessions(DAILY).map((r) => r.sessionId)).not.toContain(newsConv);
    expect(await store.resumeSession(DAILY, newsConv)).toBeNull();
    await store.settleProject("news");
    await store.settleProject("daily");
    expect(fs.existsSync(stateOf("news").conversationListFile)).toBe(true);
    expect(fs.existsSync(stateOf("daily").conversationListFile)).toBe(true);
    expect(Object.keys(conversationsOnDisk("daily"))).not.toContain(newsConv);
    expect(fs.existsSync(path.join(tempDir, "conversations.json"))).toBe(false);
  });

  it("PM-16 제3자 자리는 본인 대화 목록·되돌아가기를 받지 않는다 (store)", async () => {
    const store = makeStore();
    store.enterSeat(CLI, OWNER_CLI);
    const own = turn(store, CLI, "r1");
    const group = store.enterSeat(GROUP, { kind: "third-party", channel: "telegram", pinned: false, follow: true }).session.sessionId;
    expect(store.listClosedSessions(GROUP).map((r) => r.sessionId)).toEqual([group]);
    expect(await store.resumeSession(GROUP, own)).toBeNull();
    expect(store.getSession(GROUP)!.sessionId).toBe(group);
  });

  it("R-02 토픽 자리에서 되돌아가기는 거부, 포인터 불변", async () => {
    const store = makeStore();
    store.enterSeat(CLI, OWNER_CLI);
    const own = turn(store, CLI, "r1");
    const topic = store.enterSeat(TOPIC, { kind: "owner-direct", channel: "telegram", pinned: true, follow: true }).session.sessionId;
    expect(await store.resumeSession(TOPIC, own)).toBeNull();
    expect(store.getSession(TOPIC)!.sessionId).toBe(topic);
  });

  it("R-03 자리 A /clear 는 A 만 새 대화(logCutAt 있음), B 포인터 불변", async () => {
    const store = makeStore();
    store.enterSeat(CLI, OWNER_CLI);
    const c = turn(store, CLI, "r1");
    store.enterSeat(TG, OWNER_TG);
    await store.resetSession(CLI);
    expect(store.getSession(CLI)!.sessionId).not.toBe(c);
    expect(store.getLogCutAt(CLI)).toBeDefined();
    expect(store.getSession(TG)!.sessionId).toBe(c);
    expect(store.getLogCutAt(TG)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// T-1107 — 토픽 대화는 다른 자리의 후보, 토픽 자리는 고정, seenAt 이 빈 옛 자리는 처음 한 번 지킨다
// ---------------------------------------------------------------------------

const OWNER_TOPIC: SeatEnterOptions = { kind: "owner-direct", channel: "telegram", pinned: true, follow: true };

function clockedStore(clock: { now: number }, logger?: InMemoryStructuredLogger) {
  return new FileBackedSessionStore(
    {
      dataDir: tempDir,
      files: new SessionStoreFiles(),
      conversationFiles: new ConversationListFiles(),
      classifySeat: classify,
      now: () => clock.now,
    },
    logger,
  );
}

describe("토픽 대화에 붙기 (T-1107)", () => {
  it("C-12 CLI 창 열기는 Telegram 토픽이 쌓은 본인 대화에 붙고, 토픽 자리 포인터는 그대로다", () => {
    const store = makeStore();
    const topicConversation = store.enterSeat(TOPIC, OWNER_TOPIC).session.sessionId;
    turn(store, TOPIC, "r1");
    expect(store.enterSeat(CLI, OWNER_CLI).session.sessionId).toBe(topicConversation);
    expect(store.enterSeat(TOPIC, OWNER_TOPIC).session.sessionId).toBe(topicConversation);
    expect(store.getSession(TOPIC)!.sessionId).toBe(topicConversation);
  });

  it("R-04 토픽 대화에 붙은 CLI 자리의 /resume 은 거부되지 않는다", async () => {
    const clock = { now: 1_000 };
    const store = clockedStore(clock);
    store.enterSeat(CLI, OWNER_CLI);
    const own = turn(store, CLI, "r0", clock.now);
    clock.now = 2_000;
    const topicConversation = store.enterSeat(TOPIC, OWNER_TOPIC).session.sessionId;
    turn(store, TOPIC, "r1", clock.now);
    clock.now = 3_000;
    expect(store.enterSeat(CLI, OWNER_CLI).session.sessionId).toBe(topicConversation);
    const resumed = await store.resumeSession(CLI, own);
    expect(resumed?.sessionId).toBe(own);
    expect(store.getSession(TOPIC)!.sessionId).toBe(topicConversation);
  });

  it("C-15 seenAt 이 빈 옛 자리는 처음엔 지금 대화를 지키고 seenAt 을 적으며, 그 뒤 새 쓰기에는 따라간다", async () => {
    const clock = { now: 1_000 };
    const before = clockedStore(clock);
    before.enterSeat(TG, OWNER_TG);
    const mine = turn(before, TG, "r1", clock.now);
    before.enterSeat(CLI, OWNER_CLI);
    clock.now = 2_000;
    await before.resetSession(CLI);
    const newer = turn(before, CLI, "r2", clock.now);
    expect(newer).not.toBe(mine);
    await before.settleProject("main");
    // Remove `seenAt` from the Telegram seat, as a build from before `seenAt` left it.
    const seatFile = stateOf().sessionStoreFile;
    const seats = readJson(seatFile);
    delete seats[TG].seenAt;
    fs.writeFileSync(seatFile, JSON.stringify(seats, null, 2));

    const logger = new InMemoryStructuredLogger();
    const store = clockedStore(clock, logger);
    clock.now = 3_000;
    expect(store.enterSeat(TG, OWNER_TG).session.sessionId).toBe(mine);
    expect(events(logger, "session.seat.followed")).toHaveLength(0);
    await store.settleProject("main");
    expect(readJson(seatFile)[TG].seenAt).toBe(3_000);

    clock.now = 4_000;
    turn(store, CLI, "r3", clock.now);
    const moved = store.enterSeat(TG, OWNER_TG);
    expect(moved.session.sessionId).toBe(newer);
    expect(moved.movedFrom).toBe(mine);
    expect(events(logger, "session.seat.followed")).toHaveLength(1);
  });
});
