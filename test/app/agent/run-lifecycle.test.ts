import { describe, expect, it } from "vitest";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { AgentRunLifecycle } from "../../../src/app/agent/run-lifecycle.js";
import type { SessionStore } from "../../../src/contracts/sessions/store.js";
import type { RunRecord } from "../../../src/app/agent/run-store.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

function createRecord(): RunRecord {
  return {
    runId: "run-1",
    sessionId: "session-1",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    acceptedAt: "2026-03-15T12:00:00.000Z",
    status: "accepted",
    startedAt: null,
    completedAt: null,
    result: null,
    error: null,
    abortReason: null,
    message: "hello",
    attempts: 0,
    modelTrace: [],
    waiters: [],
    abortController: new AbortController(),
    timeoutHandle: null,
    usage: {
      toolCalls: 0,
      assistantMessages: 0,
    },
  };
}

describe("agent run 수명주기", () => {
  it("accepted가 session store를 표시하고 accepted 수명주기 이벤트 발생", () => {
    const calls: unknown[] = [];
    const lifecycle = new AgentRunLifecycle({
      sessionStore: {
        hasConversation: () => true,
        markRunAccepted(params: Parameters<SessionStore["markRunAccepted"]>[0]) {
          calls.push(["accepted", params]);
        },
      } as unknown as SessionStore,
      emit(record, stream, data) {
        calls.push(["emit", record.runId, stream, data]);
      },
      appendTranscript() {},
      resolveWaiters() {},
      clearTimeout() {},
    } as ConstructorParameters<typeof AgentRunLifecycle>[0]);

    const record = createRecord();
    lifecycle.accepted(record);

    expect(calls).toEqual([
      [
        "accepted",
        {
          sessionKey: "project:main:test",
          sessionId: "session-1",
          runId: "run-1",
          acceptedAt: "2026-03-15T12:00:00.000Z",
        },
      ],
      [
        "emit",
        "run-1",
        "lifecycle",
        {
          phase: "accepted",
          sessionId: "session-1",
        },
      ],
    ]);
  });

  it("complete가 assistant transcript 기록, timeout 초기화, 대기자 처리", () => {
    const calls: unknown[] = [];
    const lifecycle = new AgentRunLifecycle({
      now() {
        return "2026-03-15T12:00:02.000Z";
      },
      sessionStore: {
        hasConversation: () => true,
        markRunAccepted() {},
        markRunFinished(params: Parameters<SessionStore["markRunFinished"]>[0]) {
          calls.push(["finished", params]);
        },
        getSession() {
          return { sessionId: "session-1", usage: { totalInputTokens: 0, totalOutputTokens: 0 } };
        },
      } as unknown as SessionStore,
      emit(record, stream, data) {
        calls.push(["emit", record.runId, stream, data]);
      },
      appendTranscript(record, entry) {
        calls.push(["transcript", record.sessionKey, entry]);
      },
      resolveWaiters(record) {
        calls.push(["resolve", record.runId]);
      },
      clearTimeout(record) {
        calls.push(["clear", record.runId]);
      },
    });

    const record = createRecord();
    record.usage.toolCalls = 2;
    record.usage.assistantMessages = 0;
    lifecycle.complete(record, {
      attempt: 2,
      model: "model-b",
      text: "done",
    });

    expect(record.status).toBe("complete");
    expect(record.result).toEqual({
      text: "done",
      attempt: 2,
      model: "model-b",
    });
    expect(record.completedAt).toBe("2026-03-15T12:00:02.000Z");
    expect(calls).toContainEqual(["clear", "run-1"]);
    expect(calls).toContainEqual([
      "transcript",
      "project:main:test",
      {
        role: "assistant",
        text: "done",
        runId: "run-1",
        model: "model-b",
        attempt: 2,
      },
    ]);
    expect(calls).toContainEqual([
      "finished",
      {
        sessionKey: "project:main:test",
        sessionId: "session-1",
        runId: "run-1",
        completedAt: "2026-03-15T12:00:02.000Z",
        status: "complete",
        toolCalls: 2,
        assistantMessages: 0,
      },
    ]);
    expect(calls).toContainEqual([
      "emit",
      "run-1",
      "run.completed",
      {
        phase: "complete",
        attempt: 2,
        model: "model-b",
        sessionTotalInput: 0,
        sessionTotalOutput: 0,
        sessionTotalCacheRead: 0,
        sessionTotalCacheWrite: 0,
        contextOccupiedTokens: 0,
      },
    ]);
    expect(calls).toContainEqual(["resolve", "run-1"]);
  });

  it("CT-17 (T-141): complete 가 세션의 캐시 누계를 run.completed 에 싣고 입력·출력 누계는 그대로 둔다", () => {
    const emitted: Array<[string, unknown]> = [];
    const lifecycle = new AgentRunLifecycle({
      now: () => "2026-03-15T12:00:02.000Z",
      sessionStore: {
        hasConversation: () => true,
        markRunAccepted() {},
        markRunFinished() {},
        getSession() {
          return {
            sessionId: "session-1",
            usage: {
              totalInputTokens: 85,
              totalOutputTokens: 30,
              totalCacheReadTokens: 300,
              totalCacheWriteTokens: 50,
            },
          };
        },
      } as unknown as SessionStore,
      emit(_record, stream, data) {
        emitted.push([stream, data]);
      },
      appendTranscript() {},
      resolveWaiters() {},
      clearTimeout() {},
    } as ConstructorParameters<typeof AgentRunLifecycle>[0]);

    lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "done" });

    const completed = emitted.find(([stream]) => stream === "run.completed")?.[1];
    expect(completed).toMatchObject({
      sessionTotalInput: 85,
      sessionTotalOutput: 30,
      sessionTotalCacheRead: 300,
      sessionTotalCacheWrite: 50,
    });
  });

  it("aborted가 timeout 메시지와 함께 run을 aborted로 표시", () => {
    const calls: unknown[] = [];
    const lifecycle = new AgentRunLifecycle({
      now() {
        return "2026-03-15T12:00:03.000Z";
      },
      sessionStore: {
        hasConversation: () => true,
        markRunAccepted() {},
        markRunFinished(params: Parameters<SessionStore["markRunFinished"]>[0]) {
          calls.push(["finished", params]);
        },
        getSession() {
          return { sessionId: "session-1" };
        },
      } as unknown as SessionStore,
      emit(record, stream, data) {
        calls.push(["emit", record.runId, stream, data]);
      },
      appendTranscript() {},
      resolveWaiters(record) {
        calls.push(["resolve", record.runId]);
      },
      clearTimeout(record) {
        calls.push(["clear", record.runId]);
      },
    });

    const record = createRecord();
    lifecycle.aborted(record, {
      reason: "timeout",
      extra: { attempt: 1, model: "model-a" },
    });

    expect(record.status).toBe("aborted");
    expect(record.abortReason).toBe("timeout");
    expect(record.error).toBe("run timed out");
    expect(calls).toContainEqual([
      "finished",
      {
        sessionKey: "project:main:test",
        sessionId: "session-1",
        runId: "run-1",
        completedAt: "2026-03-15T12:00:03.000Z",
        status: "aborted",
        toolCalls: 0,
        assistantMessages: 0,
      },
    ]);
    expect(calls).toContainEqual([
      "emit",
      "run-1",
      "run.aborted",
      {
        phase: "aborted",
        reason: "timeout",
        attempt: 1,
        model: "model-a",
      },
    ]);
    expect(calls).toContainEqual(["resolve", "run-1"]);
  });
});

// T-006 — a run whose conversation is gone (its project was removed) writes nothing. A seat moving to another
// conversation (`/clear`, `/resume`) does not make its runs stale: they write into the conversation they were
// accepted for (T-942 D10·D11), and the seat's own `/clear` aborts them instead.
describe("agent run 수명주기 — T-006 끝난 대화의 run", () => {
  function setup() {
    const state = { conversations: new Set<string>(["session-1"]), seatShows: "session-1" as string | null };
    const transcript: unknown[] = [];
    const finished: unknown[] = [];
    const logger = new InMemoryStructuredLogger();
    const lifecycle = new AgentRunLifecycle({
      sessionStore: {
        hasConversation: (_key: string, sessionId: string) => state.conversations.has(sessionId),
        markRunAccepted() {},
        markRunFinished: (params: unknown) => finished.push(params),
        getSession: () => (state.seatShows ? { sessionId: state.seatShows, usage: { totalInputTokens: 0, totalOutputTokens: 0 } } : null),
      } as unknown as SessionStore,
      logger,
      emit() {},
      appendTranscript: (record, entry) => transcript.push({ sessionId: record.sessionId, ...entry }),
      resolveWaiters() {},
      clearTimeout() {},
    });
    const dropped = () => logger.snapshot().filter((e) => e.event === "agent.run.stale_dropped").length;
    /** The conversation left the list (its project was removed). */
    const removeConversation = () => {
      state.conversations.delete("session-1");
      state.seatShows = null;
    };
    return { state, transcript, finished, lifecycle, dropped, removeConversation };
  }
  const toolCall = { name: "read_file", input: {}, result: "x" } as never;

  it("T-006 정상 run 은 stale 아님 — toolResult·complete 가 기록되고 stale_dropped 로그가 없다", async () => {
    const { transcript, finished, lifecycle, dropped } = setup();
    const record = createRecord();
    lifecycle.toolResult(record, { attempt: 1, model: "m", toolCall });
    await lifecycle.complete(record, { attempt: 1, model: "m", text: "done" });
    expect(transcript).toHaveLength(2);
    expect(finished).toHaveLength(1);
    expect(dropped()).toBe(0);
  });

  it("D10 자리가 다른 대화로 옮겨도 stale 아님 — 받아들여진 대화에 끝까지 쓴다 (T-942)", async () => {
    const { state, transcript, finished, lifecycle, dropped } = setup();
    state.conversations.add("session-2");
    state.seatShows = "session-2";
    const record = createRecord();
    await lifecycle.complete(record, { attempt: 1, model: "m", text: "late" });
    expect(transcript).toEqual([expect.objectContaining({ sessionId: "session-1", role: "assistant", text: "late" })]);
    expect(finished).toHaveLength(1);
    expect(dropped()).toBe(0);
  });

  it("T-006 대화가 사라진 뒤 toolResult 는 버린다", () => {
    const { transcript, lifecycle, dropped, removeConversation } = setup();
    removeConversation();
    lifecycle.toolResult(createRecord(), { attempt: 1, model: "m", toolCall });
    expect(transcript).toEqual([]);
    expect(dropped()).toBe(1);
  });

  it("T-006 대화가 사라진 뒤 complete 는 transcript 도 카운터도 쓰지 않지만 run 은 정상 종료한다", async () => {
    const { transcript, finished, lifecycle, dropped, removeConversation } = setup();
    removeConversation();
    const record = createRecord();
    await lifecycle.complete(record, { attempt: 1, model: "m", text: "late" });
    expect(transcript).toEqual([]);
    expect(finished).toEqual([]);
    expect(record.status).toBe("complete");
    expect(dropped()).toBe(1);
  });

  it("T-006 대화가 사라진 뒤 aborted·failed 는 카운터를 올리지 않고 run 은 종료 상태로 정리된다", async () => {
    const { finished, lifecycle, dropped, removeConversation } = setup();
    removeConversation();
    const a = createRecord();
    await lifecycle.aborted(a, { reason: "aborted" });
    const f = createRecord();
    await lifecycle.failed(f, { message: "boom" });
    expect(finished).toEqual([]);
    expect([a.status, f.status]).toEqual(["aborted", "error"]);
    expect(dropped()).toBe(2);
  });

  it("T-006 삭제된 대화(목록에 없음)면 stale — 되살리지 않는다", async () => {
    const { transcript, finished, lifecycle, removeConversation } = setup();
    removeConversation();
    await lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "late" });
    expect(transcript).toEqual([]);
    expect(finished).toEqual([]);
  });
});

describe("agent run 수명주기 — run.started 의 입력 줄 (T-233)", () => {
  it("L1 started 는 run.started 를 한 번, 그 run 의 사용자 메시지를 input 으로 실어 낸다", async () => {
    const emitted: Array<[string, unknown]> = [];
    const lifecycle = new AgentRunLifecycle({
      sessionStore: {} as unknown as SessionStore,
      emit(_record, stream, data) {
        emitted.push([stream, data]);
      },
      appendTranscript() {},
      resolveWaiters() {},
      clearTimeout() {},
    } as ConstructorParameters<typeof AgentRunLifecycle>[0]);

    await lifecycle.started(createRecord());

    expect(emitted).toEqual([["run.started", { phase: "started", input: "hello" }]]);
  });
});

describe("agent run 수명주기 — run.started 의 채널 (T-950)", () => {
  const capture = () => {
    const emitted: Array<[string, unknown]> = [];
    const lifecycle = new AgentRunLifecycle({
      sessionStore: {} as unknown as SessionStore,
      emit(_record, stream, data) {
        emitted.push([stream, data]);
      },
      appendTranscript() {},
      resolveWaiters() {},
      clearTimeout() {},
    } as ConstructorParameters<typeof AgentRunLifecycle>[0]);
    return { emitted, lifecycle };
  };

  it("P2 record.channel 이 telegram 이면 payload.channel 도 telegram", async () => {
    const { emitted, lifecycle } = capture();
    await lifecycle.started({ ...createRecord(), channel: "telegram" });
    expect(emitted).toEqual([["run.started", { phase: "started", input: "hello", channel: "telegram" }]]);
  });

  it("P2 채널 없는 record 는 channel 키 자체가 없다", async () => {
    const { emitted, lifecycle } = capture();
    await lifecycle.started(createRecord());
    const payload = emitted[0]![1] as Record<string, unknown>;
    expect("channel" in payload).toBe(false);
  });
});

describe("agent run 수명주기 — 완료 로그의 cutOff (T-1197)", () => {
  function setup() {
    const transcript: unknown[] = [];
    const finished: unknown[] = [];
    const emitted: [string, unknown][] = [];
    const logger = new InMemoryStructuredLogger();
    const lifecycle = new AgentRunLifecycle({
      sessionStore: {
        hasConversation: () => true,
        markRunAccepted() {},
        markRunFinished: (params: unknown) => finished.push(params),
        getSession: () => ({ sessionId: "session-1", usage: { totalInputTokens: 0, totalOutputTokens: 0 } }),
      } as unknown as SessionStore,
      logger,
      emit: (_record, stream, data) => { emitted.push([stream, data]); },
      appendTranscript: (_record, entry) => transcript.push(entry),
      resolveWaiters() {},
      clearTimeout() {},
    });
    const completedLogs = () => logger.snapshot().filter((e) => e.event === "agent.run.completed");
    return { transcript, finished, emitted, lifecycle, completedLogs };
  }

  it.each([
    ["true", { substituted: true }, true],
    ["false", { substituted: false }, false],
    ["없음", {}, false],
  ] as const)("L1·L2 substituted(%s) 는 true 일 때만 run.completed 에 실린다 (T-2408)", async (_name, given, sent) => {
    const { emitted, lifecycle } = setup();
    await lifecycle.complete(createRecord(), { attempt: 2, model: "m", text: "done", ...given });
    const data = emitted.find(([stream]) => stream === "run.completed")![1];
    expect(data).toMatchObject({ phase: "complete", attempt: 2, model: "m" });
    if (sent) expect(data).toHaveProperty("substituted", true);
    else expect(data).not.toHaveProperty("substituted");
  });

  it("LC1 cutOff refusal → 완료 로그에 실리고, store 에는 쓰이지 않는다 (기록 줄은 LC4 — T-1198)", async () => {
    const { finished, lifecycle, completedLogs } = setup();
    await lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "", cutOff: "refusal" });
    expect(completedLogs()).toHaveLength(1);
    expect(completedLogs()[0]).toMatchObject({ cutOff: "refusal", runId: "run-1", attempt: 1, model: "m" });
    expect(JSON.stringify(finished)).not.toContain("cutOff");
  });

  it("LC2 회귀: cutOff 없으면 완료 로그에 cutOff 키가 없다", async () => {
    const { lifecycle, completedLogs } = setup();
    await lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "done" });
    expect(completedLogs()).toHaveLength(1);
    expect(JSON.stringify(completedLogs()[0])).not.toContain("cutOff");
    expect(completedLogs()[0]).toMatchObject({ runId: "run-1", attempt: 1, model: "m" });
  });

  it("LC3 cutOff 없이 끝난 run 의 assistant 줄에는 cutOff 키 자체가 없다 (T-1198)", async () => {
    const { transcript, lifecycle } = setup();
    await lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "done" });
    const line = transcript.find((e) => (e as { role?: string }).role === "assistant") as Record<string, unknown>;
    expect(line).toBeDefined();
    expect("cutOff" in line).toBe(false);
  });

  it("LC4 cutOff refusal → assistant 줄에 cutOff: refusal 이 실린다 (T-1198)", async () => {
    const { transcript, lifecycle } = setup();
    await lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "", cutOff: "refusal" });
    expect(transcript).toContainEqual(expect.objectContaining({ role: "assistant", runId: "run-1", cutOff: "refusal" }));
  });

  it("LC5 거절이 아닌 cutOff 도 고르지 않고 그대로 싣는다 (T-1198 D4)", async () => {
    const { transcript, lifecycle } = setup();
    await lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "part", cutOff: "output-limit" });
    expect(transcript).toContainEqual(expect.objectContaining({ role: "assistant", cutOff: "output-limit" }));
  });

  describe("완료 로그의 캐시 토큰 (T-1871)", () => {
    it("U1 두 칸을 주면 cacheRead·cacheWrite 로 실리고 기존 칸은 그대로", async () => {
      const { lifecycle, completedLogs } = setup();
      await lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "done", cacheReadTokens: 1200, cacheWriteTokens: 300 });
      expect(completedLogs()).toHaveLength(1);
      expect(completedLogs()[0]).toMatchObject({ runId: "run-1", attempt: 1, model: "m", cacheRead: 1200, cacheWrite: 300 });
    });

    it("U2 보고가 없으면 두 키 자체가 없다(0 을 지어내지 않는다)", async () => {
      const { lifecycle, completedLogs } = setup();
      await lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "done" });
      const entry = completedLogs()[0] as Record<string, unknown>;
      expect(completedLogs()).toHaveLength(1);
      expect("cacheRead" in entry).toBe(false);
      expect("cacheWrite" in entry).toBe(false);
      expect(entry).toMatchObject({ runId: "run-1", attempt: 1, model: "m" });
    });

    it("U3 provider 가 보고한 0 은 0 으로 남는다", async () => {
      const { lifecycle, completedLogs } = setup();
      await lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "done", cacheReadTokens: 0, cacheWriteTokens: 0 });
      expect(completedLogs()[0]).toMatchObject({ cacheRead: 0, cacheWrite: 0 });
    });

    it("U4 한 칸만 보고되면 그 칸만 실린다", async () => {
      const { lifecycle, completedLogs } = setup();
      await lifecycle.complete(createRecord(), { attempt: 1, model: "m", text: "done", cacheReadTokens: 50 });
      const entry = completedLogs()[0] as Record<string, unknown>;
      expect(entry["cacheRead"]).toBe(50);
      expect("cacheWrite" in entry).toBe(false);
    });

    it("U5 cutOff 와 함께 셋 다 실린다", async () => {
      const { lifecycle, completedLogs } = setup();
      await lifecycle.complete(createRecord(), {
        attempt: 1,
        model: "m",
        text: "",
        cutOff: "refusal",
        cacheReadTokens: 10,
        cacheWriteTokens: 2,
      });
      expect(completedLogs()[0]).toMatchObject({ cutOff: "refusal", cacheRead: 10, cacheWrite: 2 });
    });
  });
});

describe("도구 줄 기록 — 끝난 run 의 늦은 결과 (T-1208)", () => {
  function lifecycleWith(logger: InMemoryStructuredLogger, appended: unknown[]) {
    return new AgentRunLifecycle({
      sessionStore: { hasConversation: () => true } as unknown as SessionStore,
      logger,
      emit() {},
      appendTranscript(_record, entry) {
        appended.push(entry);
      },
      resolveWaiters() {},
      clearTimeout() {},
    } as ConstructorParameters<typeof AgentRunLifecycle>[0]);
  }
  const toolCall = { name: "bash", input: { command: "date" }, result: "x" };

  it("K9 run 이 끝나기 전 도착한 결과는 기록되고 늦은 결과 경고가 없다", () => {
    const logger = new InMemoryStructuredLogger();
    const appended: unknown[] = [];
    const record = { ...createRecord(), status: "streaming" as const };
    lifecycleWith(logger, appended).toolResult(record, { attempt: 1, model: "m", toolCall });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ role: "tool", toolName: "bash", runId: "run-1" });
    expect(record.usage.toolCalls).toBe(1);
    expect(logger.snapshot().some((e) => e.event === "agent.run.tool_result_after_finish")).toBe(false);
  });

  for (const status of ["aborted", "error", "complete"] as const) {
    it(`K13 ${status} 로 끝난 run 에 도착한 결과는 줄을 더하지 않고 경고를 한 번 남긴다`, () => {
      const logger = new InMemoryStructuredLogger();
      const appended: unknown[] = [];
      const record = { ...createRecord(), status };
      lifecycleWith(logger, appended).toolResult(record, { attempt: 1, model: "m", toolCall });
      expect(appended).toEqual([]);
      expect(record.usage.toolCalls).toBe(0);
      expect(logger.snapshot().filter((e) => e.event === "agent.run.tool_result_after_finish")).toHaveLength(1);
    });
  }
});

describe("도구 줄 기록 — callNo (T-1225)", () => {
  function lifecycleFor(state: { hasConversation: boolean }, appended: Array<Record<string, unknown>>) {
    return new AgentRunLifecycle({
      sessionStore: {
        hasConversation: () => state.hasConversation,
        getSession: () => null,
      } as unknown as SessionStore,
      logger: new InMemoryStructuredLogger(),
      emit() {},
      appendTranscript(_record, entry) {
        appended.push(entry as Record<string, unknown>);
      },
      resolveWaiters() {},
      clearTimeout() {},
    } as ConstructorParameters<typeof AgentRunLifecycle>[0]);
  }
  const toolCall = { name: "bash", input: { command: "date" }, result: "x" };

  it("CL1 한 run 의 도구 줄은 callNo 1·2·3 을 갖고, 다른 run 은 1부터 다시", () => {
    const appended: Array<Record<string, unknown>> = [];
    const lifecycle = lifecycleFor({ hasConversation: true }, appended);
    const record = { ...createRecord(), status: "streaming" as const };
    for (let i = 0; i < 3; i += 1) lifecycle.toolResult(record, { attempt: 1, model: "m", toolCall });
    const other = { ...createRecord(), runId: "run-2", status: "streaming" as const };
    lifecycle.toolResult(other, { attempt: 1, model: "m", toolCall });
    expect(appended.map((entry) => [entry["runId"], entry["callNo"]])).toEqual([
      ["run-1", 1],
      ["run-1", 2],
      ["run-1", 3],
      ["run-2", 1],
    ]);
  });

  it("CL2 버려진(stale) 호출이 끼면 기록된 줄의 번호는 비어도 겹치지 않고 커진다", () => {
    const appended: Array<Record<string, unknown>> = [];
    const state = { hasConversation: true };
    const lifecycle = lifecycleFor(state, appended);
    const record = { ...createRecord(), status: "streaming" as const };
    lifecycle.toolResult(record, { attempt: 1, model: "m", toolCall });
    state.hasConversation = false;
    lifecycle.toolResult(record, { attempt: 1, model: "m", toolCall });
    state.hasConversation = true;
    lifecycle.toolResult(record, { attempt: 1, model: "m", toolCall });
    expect(appended.map((entry) => entry["callNo"])).toEqual([1, 3]);
  });

  it("CL3 failover 로 시도가 바뀌어도 다음 시도의 번호는 앞 시도 다음이다", () => {
    const appended: Array<Record<string, unknown>> = [];
    const lifecycle = lifecycleFor({ hasConversation: true }, appended);
    const record = { ...createRecord(), status: "streaming" as const };
    lifecycle.toolResult(record, { attempt: 1, model: "m-a", toolCall });
    lifecycle.toolResult(record, { attempt: 2, model: "m-b", toolCall });
    expect(appended.map((entry) => [entry["model"], entry["callNo"]])).toEqual([
      ["m-a", 1],
      ["m-b", 2],
    ]);
  });

  it("TL4 cutOff 없이 부른 toolResult 의 줄에는 cutOff 키 자체가 없다 (T-1275)", () => {
    const appended: Array<Record<string, unknown>> = [];
    const lifecycle = lifecycleFor({ hasConversation: true }, appended);
    lifecycle.toolResult({ ...createRecord(), status: "streaming" as const }, { attempt: 1, model: "m", toolCall: { ...toolCall, result: "out" } });
    expect(appended).toHaveLength(1);
    expect(appended[0]!["result"]).toBe("out");
    expect("cutOff" in appended[0]!).toBe(false);
  });

  it("TL5 cutOff 를 준 toolResult 의 줄은 빈 결과와 그 이유를 싣고, 번호는 정상 줄과 같은 규칙으로 센다 (T-1275)", () => {
    const appended: Array<Record<string, unknown>> = [];
    const lifecycle = lifecycleFor({ hasConversation: true }, appended);
    const record = { ...createRecord(), status: "streaming" as const };
    lifecycle.toolResult(record, { attempt: 1, model: "m", toolCall });
    lifecycle.toolResult(record, { attempt: 1, model: "m", toolCall: { ...toolCall, result: "" }, cutOff: "aborted" });
    expect(appended[1]).toMatchObject({ result: "", cutOff: "aborted", callNo: 2 });
  });

  it("F8 기록하면 그 줄의 참조(runId 앞 8자#callNo)를, 기록하지 않으면(stale · 끝난 run) undefined 를 돌려준다 — toolCalls 증가는 그대로 (T-1933)", () => {
    const appended: Array<Record<string, unknown>> = [];
    const state = { hasConversation: true };
    const lifecycle = lifecycleFor(state, appended);
    const record = { ...createRecord(), runId: "abcdefgh-run", status: "streaming" as const };
    expect(lifecycle.toolResult(record, { attempt: 1, model: "m", toolCall })).toBe("abcdefgh#1");
    state.hasConversation = false;
    expect(lifecycle.toolResult(record, { attempt: 1, model: "m", toolCall })).toBeUndefined();
    expect(record.usage.toolCalls).toBe(2);
    state.hasConversation = true;
    expect(lifecycle.toolResult(record, { attempt: 1, model: "m", toolCall })).toBe("abcdefgh#3");
    expect(appended.map((entry) => entry["callNo"])).toEqual([1, 3]);
    const ended = { ...createRecord(), status: "complete" as const };
    expect(lifecycle.toolResult(ended, { attempt: 1, model: "m", toolCall })).toBeUndefined();
    expect(ended.usage.toolCalls).toBe(0);
  });
});

describe("agent run 수명주기 — 기록 줄의 시도 번호 (T-1350)", () => {
  it("T-1350 FR4 toolResult 는 받은 시도 번호를, complete 는 답한 시도 번호를 줄에 쓴다", async () => {
    const transcript: Array<Record<string, unknown>> = [];
    const lifecycle = new AgentRunLifecycle({
      sessionStore: {
        hasConversation: () => true,
        markRunAccepted() {},
        markRunFinished() {},
        getSession: () => ({ sessionId: "session-1", usage: { totalInputTokens: 0, totalOutputTokens: 0 } }),
      } as unknown as SessionStore,
      emit() {},
      appendTranscript: (_record, entry) => transcript.push(entry as Record<string, unknown>),
      resolveWaiters() {},
      clearTimeout() {},
    });
    const record = createRecord();
    lifecycle.toolResult(record, { attempt: 1, model: "m1", toolCall: { name: "bash", input: {}, result: "x" } as never });
    await lifecycle.complete(record, { attempt: 2, model: "m2", text: "done" });
    expect(transcript).toEqual([
      expect.objectContaining({ role: "tool", attempt: 1 }),
      expect.objectContaining({ role: "assistant", attempt: 2 }),
    ]);
  });
});

// T-1530 — "a run finishes once" is the lifecycle's own contract: a second complete/aborted/failed on a finished
// record changes nothing (record, transcript, store, terminal event, waiters, timer, after_run) and logs one warning.
describe("run 은 한 번만 끝난다 — 이중 종료 (T-1530)", () => {
  type Finish = "complete" | "aborted" | "failed";
  const finishes: Finish[] = ["complete", "aborted", "failed"];

  function harness() {
    const logger = new InMemoryStructuredLogger();
    const counts = { transcript: 0, finished: 0, terminalEvents: 0, resolved: 0, cleared: 0, afterRun: 0 };
    let tick = 0;
    const lifecycle = new AgentRunLifecycle({
      now: () => `2026-03-15T12:00:0${++tick}.000Z`,
      sessionStore: {
        hasConversation: () => true,
        markRunAccepted() {},
        markRunFinished() {
          counts.finished += 1;
        },
        getSession: () => undefined,
      } as unknown as SessionStore,
      logger,
      emit(_record, stream) {
        if (stream === "run.completed" || stream === "run.aborted" || stream === "run.failed") counts.terminalEvents += 1;
      },
      appendTranscript() {
        counts.transcript += 1;
      },
      resolveWaiters() {
        counts.resolved += 1;
      },
      clearTimeout() {
        counts.cleared += 1;
      },
      hookRegistry: {
        async emit(name: string) {
          if (name === "after_run") counts.afterRun += 1;
        },
      } as unknown as ConstructorParameters<typeof AgentRunLifecycle>[0]["hookRegistry"],
    });
    return { lifecycle, logger, counts };
  }

  async function finish(lifecycle: AgentRunLifecycle, record: RunRecord, kind: Finish, tag: string): Promise<void> {
    if (kind === "complete") await lifecycle.complete(record, { attempt: 1, model: `model-${tag}`, text: `answer-${tag}` });
    else if (kind === "aborted") await lifecycle.aborted(record, { reason: tag === "first" ? "timeout" : "aborted" });
    else await lifecycle.failed(record, { message: `boom-${tag}` });
  }

  function snapshotOf(record: RunRecord) {
    return {
      status: record.status,
      result: record.result,
      error: record.error,
      abortReason: record.abortReason,
      completedAt: record.completedAt,
    };
  }

  for (const first of finishes) {
    for (const second of finishes) {
      it(`T-1530 ${first} 뒤의 ${second} 는 record·transcript·store·이벤트·대기자·타이머·훅을 건드리지 않고 경고를 한 번 남긴다`, async () => {
        const { lifecycle, logger, counts } = harness();
        const record = { ...createRecord(), status: "streaming" as const };
        await finish(lifecycle, record, first, "first");
        const afterFirst = snapshotOf(record);
        const countsAfterFirst = { ...counts };
        expect(countsAfterFirst).toMatchObject({ finished: 1, terminalEvents: 1, resolved: 1, cleared: 1, afterRun: 1 });
        expect(logger.snapshot().filter((e) => e.event === "agent.run.finish_after_finish")).toHaveLength(0);

        await finish(lifecycle, record, second, "second");

        expect(snapshotOf(record)).toEqual(afterFirst);
        expect(counts).toEqual(countsAfterFirst);
        const warnings = logger.snapshot().filter((e) => e.event === "agent.run.finish_after_finish");
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({ level: "warn", runId: "run-1", attempted: second, status: record.status });
      });
    }
  }
});
