import { describe, expect, it } from "vitest";
import { buildSessionMgmtHandlers } from "../../../../src/adapters/gateway/handlers/session-mgmt-handlers.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";
import type { SessionStore } from "../../../../src/contracts/sessions/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { SESSION_SWITCHED_EVENT } from "../../../../src/contracts/gateway/session-switched.js";
import type { AgentServiceLike } from "../../../../src/contracts/runtime.js";
import type { MethodContext } from "../../../../src/adapters/gateway/handler-types.js";
import { InMemoryWsGateway } from "../../../../src/adapters/gateway/in-memory-ws-gateway.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { createAgentGateway } from "../../../helpers/create-app.js";

/** T-234 — `/clear`·`/resume` 이 성공하면 같은 세션의 다른 창에 sessionSwitched 를 보낸다(부른 창 제외). */
const KEY = "project:daily:cli:main";
const LINES = [{ role: "user", text: "되돌린 말", runId: "r0" }];
const logger = new InMemoryStructuredLogger();

function agentService(): AgentServiceLike {
  return {
    runAgent: () => { throw new Error("not implemented"); },
    startAgentRequest: () => { throw new Error("not implemented"); },
    waitForRun: () => Promise.reject(new Error("not implemented")),
    abortRun: () => { throw new Error("not implemented"); },
    getSession: () => null,
    getChatHistory: (key: string) => ({ status: "ok", sessionKey: key, messages: LINES as never, newerLines: 0 }),
    clearSessionTranscript: () => {},
    appendAssistantMessage: async () => {},
    appendUserMessage: async () => {},
    abortSession: () => ({ aborted: false, runId: null }),
    hasActiveRun: () => false,
    listConversations: () => [],
    resumeConversation: async () => ({ ok: false, reason: "not_found" }),
  };
}

function store(extra: Partial<SessionStore>): SessionStore {
  return Object.assign(new InMemorySessionStore(), extra);
}

/** 같은 세션 창 셋 + 다른 세션 창 하나. 창1 이 부른다. */
function windows() {
  const { gateway } = createAgentGateway();
  const open = (key: string) => {
    const conn = gateway.openConnection();
    conn.connected = true;
    conn.attachSession(normalizeStoreSessionKey(key));
    conn.drainOutbox();
    return conn;
  };
  const w1 = open(KEY);
  const w2 = open(KEY);
  const w3 = open(KEY);
  const other = open("project:other:cli:main");
  const context: MethodContext = { connection: w1, gateway: w1.gateway, requestId: "q1" };
  const switched = (conn: ReturnType<typeof open>) =>
    conn.drainOutbox().filter((f) => (f as { event?: string }).event === SESSION_SWITCHED_EVENT) as Array<{ payload: Record<string, unknown> }>;
  return { gateway: gateway as InMemoryWsGateway, w1, w2, w3, other, context, switched };
}

describe("sessions.reset · sessions.resume — 다른 창에 알림 (T-234)", () => {
  it("H1 reset 성공 — 창2·3 에 cleared 1회, 부른 창1·다른 세션 0회", async () => {
    const { w1, w2, w3, other, context, switched } = windows();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store({ resetSession: async () => {} }), agentService: agentService(), logger });

    expect(await handlers["sessions.reset"]!({ sessionKey: KEY }, context)).toEqual({ ok: true });

    expect(switched(w1)).toHaveLength(0);
    for (const w of [w2, w3]) {
      expect(switched(w).map((f) => f.payload)).toEqual([{ sessionKey: normalizeStoreSessionKey(KEY), kind: "cleared" }]);
    }
    expect(switched(other)).toHaveLength(0);
  });

  it("H2 resume 성공 — 창2·3 에 resumed + 창1 응답과 같은 messages", async () => {
    const { w1, w2, w3, context, switched } = windows();
    // The move itself is the runtime's (T-942 D15): the service says it went through.
    const handlers = buildSessionMgmtHandlers({
      sessionStore: store({}),
      agentService: { ...agentService(), resumeConversation: async () => ({ ok: true }) },
      logger,
    });

    const answer = (await handlers["sessions.resume"]!({ sessionKey: KEY, sessionId: "s-old" }, context)) as { messages: unknown };

    expect(switched(w1)).toHaveLength(0);
    for (const w of [w2, w3]) {
      const frames = switched(w);
      expect(frames).toHaveLength(1);
      expect(frames[0]!.payload).toMatchObject({ kind: "resumed" });
      expect(frames[0]!.payload["messages"]).toEqual(answer.messages);
    }
  });

  it("H3 reset 이 실패(저장소 미지원)하면 아무 창에도 보내지 않는다", async () => {
    const { w2, w3, context, switched } = windows();
    const bare = store({});
    (bare as { resetSession?: unknown }).resetSession = undefined;
    const handlers = buildSessionMgmtHandlers({ sessionStore: bare, agentService: agentService(), logger });

    await expect(handlers["sessions.reset"]!({ sessionKey: KEY }, context)).rejects.toBeDefined();

    expect(switched(w2)).toHaveLength(0);
    expect(switched(w3)).toHaveLength(0);
  });

  it("H4 resume 이 거절(not_found·busy)되면 아무 창에도 보내지 않는다", async () => {
    const { w2, context, switched } = windows();
    const notFound = buildSessionMgmtHandlers({ sessionStore: store({}), agentService: agentService(), logger });
    expect(await notFound["sessions.resume"]!({ sessionKey: KEY, sessionId: "x" }, context)).toEqual({ ok: false, reason: "not_found" });

    const busyService: AgentServiceLike = { ...agentService(), hasActiveRun: () => true, resumeConversation: async () => ({ ok: false, reason: "busy" }) };
    const busy = buildSessionMgmtHandlers({ sessionStore: store({}), agentService: busyService, logger });
    expect(await busy["sessions.resume"]!({ sessionKey: KEY, sessionId: "x" }, context)).toEqual({ ok: false, reason: "busy" });

    expect(switched(w2)).toHaveLength(0);
  });

  describe("새 버전 sponge 에서 쓴 줄의 수 (T-1752)", () => {
    const resumingWith = (newerLines: number) =>
      buildSessionMgmtHandlers({
        sessionStore: store({}),
        agentService: {
          ...agentService(),
          getChatHistory: (key: string) => ({ status: "ok", sessionKey: key, messages: LINES as never, newerLines }),
          resumeConversation: async () => ({ ok: true }),
        },
        logger,
      });

    it("T-1752 NL-15 sessions.resume 성공 응답에 newerLines 3", async () => {
      const { context } = windows();
      expect(await resumingWith(3)["sessions.resume"]!({ sessionKey: KEY, sessionId: "s-old" }, context)).toMatchObject({
        ok: true,
        newerLines: 3,
      });
    });

    it("T-1752 NL-16 다른 창의 sessionSwitched 에 3 이 실리고, 0 이면 응답·이벤트 모두 키가 없다", async () => {
      const three = windows();
      await resumingWith(3)["sessions.resume"]!({ sessionKey: KEY, sessionId: "s-old" }, three.context);
      expect(three.switched(three.w2)[0]!.payload).toMatchObject({ kind: "resumed", newerLines: 3 });

      const zero = windows();
      const answer = await resumingWith(0)["sessions.resume"]!({ sessionKey: KEY, sessionId: "s-old" }, zero.context);
      expect(answer).not.toHaveProperty("newerLines");
      expect(zero.switched(zero.w2)[0]!.payload).not.toHaveProperty("newerLines");
    });
  });

  it("H4b 연결 없이(내부 호출) 부르면 알림 없이 지금처럼 동작한다", async () => {
    const { w2, switched } = windows();
    const handlers = buildSessionMgmtHandlers({ sessionStore: store({ resetSession: async () => {} }), agentService: agentService(), logger });
    expect(await handlers["sessions.reset"]!({ sessionKey: KEY })).toEqual({ ok: true });
    expect(switched(w2)).toHaveLength(0);
  });
});
