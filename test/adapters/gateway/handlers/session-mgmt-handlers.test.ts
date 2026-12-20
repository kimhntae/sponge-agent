import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSessionMgmtHandlers } from "../../../../src/adapters/gateway/handlers/session-mgmt-handlers.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";
import type { SessionStore } from "../../../../src/contracts/sessions/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { AgentServiceLike } from "../../../../src/contracts/runtime.js";
import { SpongeAgentRuntime } from "../../../../src/app/agent/runtime.js";
import { AgentService } from "../../../../src/app/agent/agent-service.js";
import { PathGrantStore } from "../../../../src/app/security/path-grant-store.js";
import { SessionBypassStore } from "../../../../src/app/security/session-bypass-store.js";
import { createSessionEnd } from "../../../../src/app/agent/session-end.js";
import { JsonlTranscriptWriter } from "../../../../src/platform/transcript/writer.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

const logger = new InMemoryStructuredLogger();

function makeAgentService(chatHistory: unknown[] = []): AgentServiceLike {
  return {
    runAgent: () => { throw new Error("not implemented"); },
    startAgentRequest: () => { throw new Error("not implemented"); },
    waitForRun: () => Promise.reject(new Error("not implemented")),
    abortRun: () => { throw new Error("not implemented"); },
    getSession: () => null,
    getChatHistory: (_key: string, _opts?: { includeTools?: boolean; limit?: number }) => ({
      status: "ok",
      sessionKey: _key,
      messages: chatHistory as never,
      newerLines: 0,
    }),
    clearSessionTranscript: () => {},
    appendAssistantMessage: async () => {},
    appendUserMessage: async () => {},
    abortSession: () => ({ aborted: false, runId: null }),
    hasActiveRun: () => false,
    listConversations: () => [],
    resumeConversation: async () => ({ ok: false, reason: "not_found" }),
  };
}

function makeSessionStore(extra?: Partial<SessionStore>): SessionStore {
  const base = new InMemorySessionStore();
  return Object.assign(base, extra);
}

describe("session-mgmt-handlers — sessions.list", () => {
  it("세션이 없으면 빈 배열 반환", async () => {
    const store = makeSessionStore();
    const agentService = makeAgentService();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    const result = await handlers["sessions.list"]!(undefined) as Record<string, unknown>;
    expect(result["sessions"]).toEqual([]);
  });

  it("projectId 필터 전달", async () => {
    const sessions: unknown[] = [];
    const store = makeSessionStore({
      listSessions: (filter) => {
        if (filter?.projectId === "bot") return [{ key: "project:bot:chat", sessionId: "s1" } as never];
        return [];
      },
    });
    const agentService = makeAgentService();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    const result = await handlers["sessions.list"]!({ projectId: "bot" }) as Record<string, unknown>;
    expect((result["sessions"] as unknown[]).length).toBe(1);
    void sessions;
  });

  it("잘못된 params → INVALID_REQUEST", async () => {
    const store = makeSessionStore();
    const agentService = makeAgentService();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    await expect(handlers["sessions.list"]!("not-an-object")).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });
});

describe("session-mgmt-handlers — sessions.preview", () => {
  it("최근 메시지 반환", async () => {
    // A stored line copies to the wire line unchanged (T-1305: only declared fields leave the gateway).
    const msgs = [{ role: "user", text: "hello", runId: "run-1" }];
    const agentService = makeAgentService(msgs);
    const store = makeSessionStore();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    const result = await handlers["sessions.preview"]!({ sessionKey: "project:main:chat" }) as Record<string, unknown>;
    expect(result["messages"]).toEqual(msgs);
  });

  it("sessionKey 없으면 INVALID_REQUEST", async () => {
    const store = makeSessionStore();
    const agentService = makeAgentService();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    await expect(handlers["sessions.preview"]!({})).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });
  it("T-1305 sessions.preview 는 저장 줄의 선언 밖 필드를 내보내지 않는다", async () => {
    const stored = [
      { role: "user", text: "hi", runId: "run-1", extraLegacyField: 1 },
      { role: "assistant", text: "yo", runId: "run-1", model: "m", extraLegacyField: "x" },
    ];
    const handlers = buildSessionMgmtHandlers({ sessionStore: makeSessionStore(), agentService: makeAgentService(stored), logger });
    const result = await handlers["sessions.preview"]!({ sessionKey: "project:main:chat" }) as Record<string, unknown>;
    expect(Object.keys(result)).toEqual(["messages"]);
    expect(result["messages"]).toEqual([
      { role: "user", text: "hi", runId: "run-1" },
      { role: "assistant", text: "yo", runId: "run-1", model: "m" },
    ]);
  });

  it("T-1305 sessions.preview 는 limit 없이 부르면 20 을, 지정하면 그 값을 넘긴다", async () => {
    const limits: unknown[] = [];
    const agentService: AgentServiceLike = {
      ...makeAgentService(),
      getChatHistory: (key: string, opts?: { limit?: number }) => {
        limits.push(opts?.limit);
        return { status: "ok", sessionKey: key, messages: [], newerLines: 0 };
      },
    };
    const handlers = buildSessionMgmtHandlers({ sessionStore: makeSessionStore(), agentService, logger });
    const empty = await handlers["sessions.preview"]!({ sessionKey: "project:main:chat" }) as Record<string, unknown>;
    await handlers["sessions.preview"]!({ sessionKey: "project:main:chat", limit: 5 });
    expect(limits).toEqual([20, 5]);
    expect(empty["messages"]).toEqual([]);
  });
});

describe("session-mgmt-handlers — sessions.reset", () => {
  it("ok: true 반환", async () => {
    let called = false;
    const store = makeSessionStore({
      resetSession: async (_key) => { called = true; },
    });
    const agentService = makeAgentService();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    const result = await handlers["sessions.reset"]!({ sessionKey: "project:main:chat" }) as Record<string, unknown>;
    expect(result["ok"]).toBe(true);
    expect(called).toBe(true);
  });

  it("sessionKey 없으면 INVALID_REQUEST", async () => {
    const store = makeSessionStore();
    const agentService = makeAgentService();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    await expect(handlers["sessions.reset"]!({})).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  // TC-3-b
  it("정확한 sessionKey로 1회 위임한다", async () => {
    const keys: string[] = [];
    const store = makeSessionStore({ resetSession: async (key) => { keys.push(key); } });
    const agentService = makeAgentService();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    await handlers["sessions.reset"]!({ sessionKey: "project:daily:cli:main" });
    expect(keys).toEqual(["project:daily:cli:main"]);
  });
});

// 2026-09-28 F-5 — `/clear` 뒤에도 이전 대화를 회상했다. 스토어는 새 sessionId를 발급했지만
// 런타임 메모리의 transcript(sessionKey 기준)가 남아 다음 run의 history로 실렸다. 가짜 서비스로는
// 이 배선을 볼 수 없어 실제 런타임·AgentService로 고정한다.
describe("session-mgmt-handlers — reset·delete가 런타임 메모리 transcript를 비운다", () => {
  /** The handlers and the runtime share one store: memory is per conversation, so the seat pointer decides (T-942). */
  function realService() {
    const sessionStore = new InMemorySessionStore();
    const runtime = new SpongeAgentRuntime({ sessionStore, locale: "ko", logger });
    const agentService = new AgentService({ runtime, logger });
    return { runtime, agentService, sessionStore };
  }
  const KEY = "project:daily:cli:main";
  const OTHER = "project:news:cli:main";

  it("sessions.reset 후 그 세션의 메모리 transcript가 비고, 다른 세션은 그대로다", async () => {
    const { runtime, agentService, sessionStore } = realService();
    agentService.appendUserMessage(KEY, "내 이름은 토끼야");
    agentService.appendUserMessage(OTHER, "다른 세션");
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger });

    await handlers["sessions.reset"]!({ sessionKey: KEY });

    expect(runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual([]);
    expect(runtime.getSessionTranscript(normalizeStoreSessionKey(OTHER))).toHaveLength(1);
  });

  it("sessions.delete 후에도 메모리 transcript가 빈다", async () => {
    const { runtime, agentService, sessionStore } = realService();
    agentService.appendUserMessage(KEY, "지워질 대화");
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger });

    await handlers["sessions.delete"]!({ sessionKey: KEY });

    expect(runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual([]);
  });
});

describe("session-mgmt-handlers — sessions.delete", () => {
  it("ok: true 반환 및 deleteSession 호출", async () => {
    let deleted = false;
    const store = makeSessionStore({
      deleteSession: async (_key) => { deleted = true; },
    });
    const agentService = makeAgentService();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    const result = await handlers["sessions.delete"]!({ sessionKey: "project:main:chat" }) as Record<string, unknown>;
    expect(result["ok"]).toBe(true);
    expect(deleted).toBe(true);
  });
});

describe("session-mgmt-handlers — sessions.compact", () => {
  it("스토어에 압축기가 없으면 ok: false 반환", async () => {
    const store = makeSessionStore();
    const agentService = makeAgentService();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    const result = await handlers["sessions.compact"]!({ sessionKey: "project:main:chat" }) as Record<string, unknown>;
    expect(result["ok"]).toBe(false);
  });

  it("compactSession 구현 시 반환값 전달", async () => {
    const store = makeSessionStore({
      compactSession: async (_key) => ({ ok: true, compacted: true, summary: "요약본" }),
    });
    const agentService = makeAgentService();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    const result = await handlers["sessions.compact"]!({ sessionKey: "project:main:chat" }) as Record<string, unknown>;
    expect(result["ok"]).toBe(true);
  });
});

// T-006 — 세션이 끝날 때(`/clear`·삭제) 진행 중 run 을 먼저 중단한다. 부분 결과는 버린다.
describe("session-mgmt-handlers — T-006 세션 종료 때 run 중단", () => {
  const KEY = "project:daily:cli:main";

  function setup(options: { abortSession?: AgentServiceLike["abortSession"] } = {}) {
    const order: string[] = [];
    const log = new InMemoryStructuredLogger();
    const store = makeSessionStore({
      resetSession: async () => { order.push("resetSession"); },
      deleteSession: async () => { order.push("deleteSession"); },
    });
    const agentService = makeAgentService();
    agentService.abortSession = options.abortSession ?? ((key, opts) => {
      order.push(`abortSession:${key}:${opts?.reason}`);
      return { aborted: true, runId: "run-9" };
    });
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger: log });
    return { handlers, order, log };
  }
  const events = (log: InMemoryStructuredLogger, name: string) => log.snapshot().filter((e) => e.event === name);

  it("T-006 sessions.reset 은 resetSession 전에 abortSession 을 부른다", async () => {
    const { handlers, order } = setup();
    await handlers["sessions.reset"]!({ sessionKey: KEY });
    expect(order).toEqual([`abortSession:${KEY}:session-reset`, "resetSession"]);
  });

  it("T-006 sessions.delete 는 deleteSession 전에 abortSession 을 부른다", async () => {
    const { handlers, order } = setup();
    await handlers["sessions.delete"]!({ sessionKey: KEY });
    expect(order).toEqual([`abortSession:${KEY}:session-delete`, "deleteSession"]);
  });

  it("T-006 중단했으면 gateway.sessions.run_aborted 로그 1건, 중단할 run 이 없으면 0건", async () => {
    const aborted = setup();
    await aborted.handlers["sessions.reset"]!({ sessionKey: KEY });
    expect(events(aborted.log, "gateway.sessions.run_aborted")).toHaveLength(1);
    const idle = setup({ abortSession: () => ({ aborted: false, runId: null }) });
    await idle.handlers["sessions.reset"]!({ sessionKey: KEY });
    expect(events(idle.log, "gateway.sessions.run_aborted")).toHaveLength(0);
  });

  it("T-006 abortSession 이 던져도 reset 은 진행하고 오류를 로그로 남긴다", async () => {
    const { handlers, order, log } = setup({ abortSession: () => { throw new Error("boom"); } });
    expect(await handlers["sessions.reset"]!({ sessionKey: KEY })).toEqual({ ok: true });
    expect(order).toEqual(["resetSession"]);
    expect(events(log, "gateway.sessions.abort_failed")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// /resume — sessions.history · sessions.resume (T-021)
// ---------------------------------------------------------------------------

describe("session-mgmt-handlers — /resume (T-021)", () => {
  const KEY = "project:daily:cli:main";
  const userLine = (text: string, runId = "r1") => ({ role: "user", text, runId });

  const setups: Array<{ dataDir: string; writer: JsonlTranscriptWriter }> = [];
  // A finished run's last line may still be queued: a write landing while the folder is removed makes `rmdir`
  // fail with ENOTEMPTY (T-2116), so the writer's queue is emptied first.
  afterEach(async () => {
    for (const { dataDir, writer } of setups.splice(0)) {
      await writer.settle();
      cleanupDir(dataDir);
    }
  });

  /** A real runtime sharing the handlers' store, writing jsonl so a resumed id has a record to reload. */
  function realSetup() {
    const dataDir = makeTempDir("sponge-resume-handlers-");
    const sessionStore = new InMemorySessionStore();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
    setups.push({ dataDir, writer });
    const runtime = new SpongeAgentRuntime({ locale: "ko", logger, sessionStore, transcriptWriter: writer });
    const agentService = new AgentService({ runtime, logger });
    return { runtime, sessionStore, agentService, writer };
  }

  /** Same wiring as the gateway: one `SessionEnd` clears that key's grants and bypass (executor and shell are fakes here). */
  function permissionWiring() {
    const grants = new PathGrantStore({ notApplied: () => [], manifests: { loadManifest: () => ({ ok: false }) } as never });
    const bypass = new SessionBypassStore();
    const onSessionEnded = createSessionEnd({
      grants,
      bypass,
      forgetExecutorSession: () => undefined,
      closeShell: async () => undefined,
      closeBrowserWindow: async () => undefined,
      endProviderSessions: async () => undefined,
    });
    return { grants, bypass, onSessionEnded };
  }

  /** One finished run in the seat's conversation — a conversation has a turn only once a run ran (T-942 D25). */
  async function talk(agentService: AgentServiceLike, key: string, text: string): Promise<void> {
    // The service hands the params to the runtime, which also takes a test attempt.
    const params = {
      sessionKey: key,
      message: text,
      models: ["m"],
      runAttempt: async () => ({ assistantText: `답: ${text}` }),
    };
    const accepted = agentService.runAgent(params);
    await agentService.waitForRun(accepted.runId, { timeoutMs: 2_000 });
  }

  /** A conversation with one turn, then `/clear` through the handler. Returns the closed id. */
  async function talkThenClear(
    handlers: Record<string, (params: unknown) => Promise<unknown>>,
    store: SessionStore,
    agentService: AgentServiceLike,
    key: string,
    text: string,
  ): Promise<string> {
    const id = store.getOrCreateSession(key).sessionId;
    await talk(agentService, key, text);
    await handlers["sessions.reset"]!({ sessionKey: key });
    return id;
  }

  it("C-30 sessions.history — 최신순, closedAt 은 ISO 문자열, 지금 대화는 current 로 표시 (T-942 R-01)", async () => {
    const { sessionStore, agentService } = realSetup();
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger });
    const a = await talkThenClear(handlers, sessionStore, agentService, KEY, "첫 대화");
    // Ordered by the last turn in ms: a gap keeps two conversations from tying.
    await new Promise((r) => setTimeout(r, 3));
    const b = await talkThenClear(handlers, sessionStore, agentService, KEY, "둘째 대화");
    const now = sessionStore.getSession(KEY)!.sessionId;
    const result = (await handlers["sessions.history"]!({ sessionKey: KEY })) as { sessions: Array<Record<string, unknown>> };
    const past = result.sessions.filter((s) => s["current"] !== true);
    expect(past.map((s) => s["sessionId"])).toEqual([b, a]);
    expect(result.sessions.filter((s) => s["current"] === true).map((s) => s["sessionId"])).toEqual([now]);
    expect(past[0]).toMatchObject({ preview: "둘째 대화", channel: "system" });
    expect(new Date(past[0]!["closedAt"] as string).toISOString()).toBe(past[0]!["closedAt"]);
  });

  it("C-31 활성 run 이 있으면 busy, resumeSession 은 부르지 않는다", async () => {
    let resumeCalls = 0;
    const store = makeSessionStore({ resumeSession: async () => { resumeCalls += 1; return null; } });
    // The busy verdict is the runtime's (T-942 D15); the handler passes it on and never reaches the store.
    const agentService: AgentServiceLike = {
      ...makeAgentService(),
      hasActiveRun: () => true,
      resumeConversation: async () => ({ ok: false, reason: "busy" }),
    };
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService, logger });
    expect(await handlers["sessions.resume"]!({ sessionKey: KEY, sessionId: "x" })).toEqual({ ok: false, reason: "busy" });
    expect(resumeCalls).toBe(0);
  });

  it("C-32 지금 보는 대화에 안 끝난 run — busy, run 이 끝난 뒤에는 ok (T-942 D12)", async () => {
    const { runtime, sessionStore, agentService } = realSetup();
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger });
    const a = await talkThenClear(handlers, sessionStore, agentService, KEY, "A 의 질문");
    const b = sessionStore.getSession(KEY)!.sessionId;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // The run in the conversation the seat shows now has not finished.
    const run = runtime.run({ sessionKey: KEY, message: "B 의 질문", models: ["m"], async runAttempt() { await held; return { assistantText: "늦은 답" }; } });
    await new Promise((r) => setTimeout(r, 5));

    expect(await handlers["sessions.resume"]!({ sessionKey: KEY, sessionId: a })).toEqual({ ok: false, reason: "busy" });
    expect(sessionStore.getSession(KEY)!.sessionId).toBe(b);

    release();
    await runtime.wait(run.runId);
    expect(await handlers["sessions.resume"]!({ sessionKey: KEY, sessionId: a })).toMatchObject({ ok: true });
  });

  it("T-006·D11 sessions.reset 은 이 자리가 시작한 run 을 줄 선 것까지 멈추고, 다른 자리 run 은 그대로 둔다", async () => {
    const { runtime, sessionStore, agentService } = realSetup();
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger });
    const OTHER_SEAT = "project:daily:tg:42";
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const queued = vi.fn(async () => ({ assistantText: "줄 선 답" }));
    const first = runtime.run({ sessionKey: KEY, message: "A", models: ["m"], async runAttempt() { await held; return { assistantText: "A" }; } });
    const second = runtime.run({ sessionKey: KEY, message: "B", models: ["m"], runAttempt: queued });
    const other = runtime.run({ sessionKey: OTHER_SEAT, message: "T", models: ["m"], async runAttempt() { await held; return { assistantText: "T" }; } });
    await new Promise((r) => setTimeout(r, 5));

    await handlers["sessions.reset"]!({ sessionKey: KEY });
    release();

    expect(((await runtime.wait(first.runId)) as Record<string, unknown>)["status"]).toBe("aborted");
    expect(((await runtime.wait(second.runId)) as Record<string, unknown>)["status"]).toBe("aborted");
    expect(queued).not.toHaveBeenCalled();
    expect(((await runtime.wait(other.runId)) as Record<string, unknown>)["status"]).toBe("complete");
  });

  it("C-33 목록에 없는 id 는 not_found", async () => {
    const { sessionStore, agentService } = realSetup();
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger });
    await talkThenClear(handlers, sessionStore, agentService, KEY, "대화");
    expect(await handlers["sessions.resume"]!({ sessionKey: KEY, sessionId: "nope" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("C-34 성공 — 최근 10턴 이하의 messages, 세션 종료·기록 비우기·중단은 0회", async () => {
    const { sessionStore, agentService, writer } = realSetup();
    const calls: string[] = [];
    const watched: AgentServiceLike = Object.assign(Object.create(agentService) as AgentServiceLike, {
      abortSession: (key: string) => { calls.push("abortSession"); return agentService.abortSession(key); },
      clearSessionTranscript: (key: string) => { calls.push("clearSessionTranscript"); agentService.clearSessionTranscript(key); },
    });
    const log = new InMemoryStructuredLogger();
    const handlers = buildSessionMgmtHandlers({
      sessionStore,
      agentService: watched,
      logger: log,
      onSessionEnded: () => void calls.push("onSessionEnded"),
    });
    const a = sessionStore.getOrCreateSession(KEY).sessionId;
    await talk(agentService, KEY, "시작");
    for (let i = 0; i < 12; i += 1) {
      agentService.appendUserMessage(KEY, `q${i}`);
      agentService.appendAssistantMessage(KEY, `a${i}`);
    }
    await handlers["sessions.reset"]!({ sessionKey: KEY });
    agentService.appendUserMessage(KEY, "B 의 대화");
    await writer.settle();
    calls.length = 0;

    const result = (await handlers["sessions.resume"]!({ sessionKey: KEY, sessionId: a })) as { ok: boolean; messages: Array<{ role: string; text?: string }> };
    expect(result.ok).toBe(true);
    expect(result.messages.filter((m) => m.role === "user")).toHaveLength(10);
    expect(result.messages[0]).toMatchObject({ role: "user", text: "q2" });
    expect(result.messages.some((m) => m.text === "B 의 대화")).toBe(false);
    expect(calls).toEqual([]);
    expect(log.snapshot().filter((e) => e.event === "gateway.sessions.run_aborted")).toHaveLength(0);
  });

  it("C-35 sessions.reset — 이 자리 run 중단 → 자리에 새 대화 → 세션 끝, 기록 비우기·preview 읽기 없음 (T-942 D10·D25)", async () => {
    const order: string[] = [];
    const store = makeSessionStore({
      resetSession: async () => { order.push("resetSession"); },
    });
    const agentService = makeAgentService([userLine("첫 줄\n둘째 줄"), userLine("나중 질문", "r2")]);
    agentService.abortSession = () => { order.push("abortSession"); return { aborted: false, runId: null }; };
    agentService.clearSessionTranscript = () => { order.push("clearSessionTranscript"); };
    const handlers = buildSessionMgmtHandlers({
      sessionStore: store,
      agentService,
      logger,
      onSessionEnded: () => void order.push("onSessionEnded"),
    });
    await handlers["sessions.reset"]!({ sessionKey: KEY });
    expect(order).toEqual(["abortSession", "resetSession", "onSessionEnded"]);
  });

  it("T-1214 sessions.reset·delete 는 세션 종료(이유 reset·delete)를 기다린 뒤 답한다 — 응답 뒤 요청이 옛 셸을 만나지 않게", async () => {
    for (const method of ["sessions.reset", "sessions.delete"] as const) {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const ended: Array<[string, string]> = [];
      const handlers = buildSessionMgmtHandlers({
        sessionStore: makeSessionStore(),
        agentService: makeAgentService(),
        logger,
        onSessionEnded: (key, reason) => {
          ended.push([key, reason]);
          return gate;
        },
      });
      let answered = false;
      const pending = handlers[method]!({ sessionKey: KEY }).then((result) => {
        answered = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(ended).toEqual([[normalizeStoreSessionKey(KEY), method === "sessions.reset" ? "reset" : "delete"]]);
      expect(answered).toBe(false);
      release();
      expect(await pending).toEqual({ ok: true });
    }
  });

  it("C-36 params — sessionKey·sessionId 가 없거나 문자열이 아니면 INVALID_REQUEST, 스토어 호출 0회", async () => {
    let storeCalls = 0;
    const store = makeSessionStore({
      resumeSession: async () => { storeCalls += 1; return null; },
      listClosedSessions: () => { storeCalls += 1; return []; },
    });
    const handlers = buildSessionMgmtHandlers({ sessionStore: store, agentService: makeAgentService(), logger });
    for (const params of [{}, { sessionKey: "" }, { sessionKey: 3 }, { sessionKey: KEY }, { sessionKey: KEY, sessionId: 5 }, { sessionKey: KEY, sessionId: " " }]) {
      await expect(handlers["sessions.resume"]!(params)).rejects.toMatchObject({ gatewayError: { code: "INVALID_REQUEST" } });
    }
    for (const params of [{}, { sessionKey: "" }, { sessionKey: 3 }, "x"]) {
      await expect(handlers["sessions.history"]!(params)).rejects.toMatchObject({ gatewayError: { code: "INVALID_REQUEST" } });
    }
    expect(storeCalls).toBe(0);
  });

  it("PM-08-a 지금 세션에 받은 \"세션\" 승인은 resume 뒤에도 남는다", async () => {
    const { sessionStore, agentService } = realSetup();
    const { grants, onSessionEnded } = permissionWiring();
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger, onSessionEnded });
    const a = await talkThenClear(handlers, sessionStore, agentService, KEY, "A 대화");
    grants.add(normalizeStoreSessionKey(KEY), [{ path: "/tmp/outside-b", mode: "read" }], "session", "cli");
    agentService.appendUserMessage(KEY, "B 대화");
    expect(await handlers["sessions.resume"]!({ sessionKey: KEY, sessionId: a })).toMatchObject({ ok: true });
    expect(grants.sessionGrants(normalizeStoreSessionKey(KEY))).toHaveLength(1);
  });

  it("PM-08-b /clear 로 지워진 승인은 resume 으로 되살아나지 않는다", async () => {
    const { sessionStore, agentService } = realSetup();
    const { grants, onSessionEnded } = permissionWiring();
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger, onSessionEnded });
    sessionStore.getOrCreateSession(KEY);
    grants.add(normalizeStoreSessionKey(KEY), [{ path: "/tmp/outside-a", mode: "read" }], "session", "cli");
    const a = await talkThenClear(handlers, sessionStore, agentService, KEY, "A 대화");
    expect(grants.sessionGrants(normalizeStoreSessionKey(KEY))).toHaveLength(0);
    expect(await handlers["sessions.resume"]!({ sessionKey: KEY, sessionId: a })).toMatchObject({ ok: true });
    expect(grants.sessionGrants(normalizeStoreSessionKey(KEY))).toHaveLength(0);
  });

  it("PM-14-a 지금 켠 bypass 는 resume 뒤에도 켜져 있다", async () => {
    const { sessionStore, agentService } = realSetup();
    const { bypass, onSessionEnded } = permissionWiring();
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger, onSessionEnded });
    const a = await talkThenClear(handlers, sessionStore, agentService, KEY, "A 대화");
    bypass.set(normalizeStoreSessionKey(KEY), true);
    agentService.appendUserMessage(KEY, "B 대화");
    await handlers["sessions.resume"]!({ sessionKey: KEY, sessionId: a });
    expect(bypass.isOn(normalizeStoreSessionKey(KEY))).toBe(true);
  });

  it("PM-14-b /clear 로 꺼진 bypass 는 resume 으로 다시 켜지지 않는다", async () => {
    const { sessionStore, agentService } = realSetup();
    const { bypass, onSessionEnded } = permissionWiring();
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger, onSessionEnded });
    sessionStore.getOrCreateSession(KEY);
    bypass.set(normalizeStoreSessionKey(KEY), true);
    const a = await talkThenClear(handlers, sessionStore, agentService, KEY, "A 대화");
    expect(bypass.isOn(normalizeStoreSessionKey(KEY))).toBe(false);
    await handlers["sessions.resume"]!({ sessionKey: KEY, sessionId: a });
    expect(bypass.isOn(normalizeStoreSessionKey(KEY))).toBe(false);
  });

  it("PM-10-a sessions.history 는 그 key 의 프로젝트 기록만 — 다른 프로젝트 id 0개", async () => {
    const { sessionStore, agentService } = realSetup();
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger });
    const P = "project:p:cli:main";
    const Q = "project:q:cli:main";
    await talkThenClear(handlers, sessionStore, agentService, P, "P 대화");
    const q = await talkThenClear(handlers, sessionStore, agentService, Q, "Q 대화");
    const result = (await handlers["sessions.history"]!({ sessionKey: P })) as { sessions: Array<{ sessionId: string; current?: boolean }> };
    // P's closed conversation, plus the one P shows now (marked current, T-942 R-01) — nothing of Q.
    expect(result.sessions.filter((s) => s.current !== true)).toHaveLength(1);
    expect(result.sessions.map((s) => s.sessionId)).not.toContain(q);
  });

  it("PM-10-b 다른 프로젝트의 id · 경로 모양 문자열은 not_found, 현재 id 그대로", async () => {
    const { runtime, sessionStore, agentService } = realSetup();
    const handlers = buildSessionMgmtHandlers({ sessionStore, agentService, logger });
    const P = "project:p:cli:main";
    const Q = "project:q:cli:main";
    await talkThenClear(handlers, sessionStore, agentService, P, "P 대화");
    const q = await talkThenClear(handlers, sessionStore, agentService, Q, "Q 대화");
    const current = sessionStore.getSession(P)!.sessionId;
    for (const sessionId of [q, "../q/xxx", "/etc/passwd"]) {
      expect(await handlers["sessions.resume"]!({ sessionKey: P, sessionId })).toEqual({ ok: false, reason: "not_found" });
    }
    expect(sessionStore.getSession(P)!.sessionId).toBe(current);
    expect(runtime.getSessionTranscript(normalizeStoreSessionKey(P))).toEqual([]);
  });
});

describe("session-mgmt-handlers — 비정규 키로 끝낸 세션도 grant·bypass 가 지워진다 (T-220 D3)", () => {
  /** Same session as CANON, spelled the way a client may send it. */
  const RAW = "project:Daily:CLI:Main";
  const CANON = "project:daily:cli:main";
  const OTHER = "project:daily:tg:1";

  /** Same wiring as `method-handlers.ts`: the callback passes the key on as is. */
  function setup() {
    const grants = new PathGrantStore({ notApplied: () => [], manifests: { loadManifest: () => ({ ok: false }) } as never });
    const bypass = new SessionBypassStore();
    const ended: string[] = [];
    const sessionStore = makeSessionStore();
    sessionStore.getOrCreateSession(CANON);
    const handlers = buildSessionMgmtHandlers({
      sessionStore,
      agentService: makeAgentService(),
      logger,
      onSessionEnded: (key) => {
        ended.push(key);
        grants.clearSession(key);
        bypass.clearSession(key);
      },
    });
    const canon = normalizeStoreSessionKey(CANON);
    const other = normalizeStoreSessionKey(OTHER);
    grants.add(canon, [{ path: "/tmp/outside-c", mode: "read" }], "session", "cli");
    grants.add(other, [{ path: "/tmp/outside-d", mode: "read" }], "session", "cli");
    bypass.set(canon, true);
    bypass.set(other, true);
    return { grants, bypass, ended, handlers, canon, other };
  }

  it("픽스처 전제 — RAW 는 CANON 과 같은 세션이지만 표기가 다르다", () => {
    expect(normalizeStoreSessionKey(RAW)).toBe(CANON);
    expect(RAW).not.toBe(CANON);
    expect(normalizeStoreSessionKey(OTHER)).toBe(OTHER);
  });

  it("T-R1 PM-08 PM-13 비정규 키로 sessions.reset 하면 정규 키 세션의 세션 grant 가 사라진다", async () => {
    const { grants, handlers, canon } = setup();
    expect(await handlers["sessions.reset"]!({ sessionKey: RAW })).toEqual({ ok: true });
    expect(grants.sessionGrants(canon)).toHaveLength(0);
  });

  it("T-R2 PM-14 비정규 키로 sessions.reset 하면 정규 키 세션의 bypass 가 꺼진다", async () => {
    const { bypass, handlers, canon } = setup();
    await handlers["sessions.reset"]!({ sessionKey: RAW });
    expect(bypass.isOn(canon)).toBe(false);
  });

  it("T-R3 PM-08 PM-14 비정규 키로 sessions.delete 해도 grant·bypass 가 사라진다", async () => {
    const { grants, bypass, handlers, canon } = setup();
    expect(await handlers["sessions.delete"]!({ sessionKey: RAW })).toEqual({ ok: true });
    expect(grants.sessionGrants(canon)).toHaveLength(0);
    expect(bypass.isOn(canon)).toBe(false);
  });

  it("T-R4 onSessionEnded 는 reset·delete 마다 정규 키를 정확히 한 번 받는다", async () => {
    const reset = setup();
    await reset.handlers["sessions.reset"]!({ sessionKey: RAW });
    expect(reset.ended).toEqual([CANON]);
    const del = setup();
    await del.handlers["sessions.delete"]!({ sessionKey: RAW });
    expect(del.ended).toEqual([CANON]);
  });

  it("T-R5 PM-14 다른 세션의 grant·bypass 는 그대로다", async () => {
    const { grants, bypass, handlers, other } = setup();
    await handlers["sessions.reset"]!({ sessionKey: RAW });
    expect(grants.sessionGrants(other)).toHaveLength(1);
    expect(bypass.isOn(other)).toBe(true);
  });
});
