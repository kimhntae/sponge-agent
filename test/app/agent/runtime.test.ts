import { COMPACTION_SEED_USER_TEXT } from "../../../src/core/compaction/compaction-seed.js";
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { runtimeText } from "../../../src/app/agent/runtime-text.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import type { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { COMPACTION_CHAR_WINDOW, CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { ContextEntry } from "../../../src/core/compaction/types.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { DebugPromptPayload, TranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { FINISHED_RUN_RETENTION_MS, InMemoryRunStore, type TranscriptEntry } from "../../../src/app/agent/run-store.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { flushTranscriptWriter } from "../../helpers/transcript-writer.js";
import { cleanupDir } from "../../helpers/temp-dir.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

const testLogger = new InMemoryStructuredLogger();

/**
 * Watches events the way the Gateway and Telegram do — through `onEvent`. Subscribe before `run()`.
 * Returns a lookup of one run's events in emit order.
 */
function watchEvents(runtime: SpongeAgentRuntime): (runId: string) => RuntimeEvent[] {
  const seen: RuntimeEvent[] = [];
  runtime.onEvent((event) => seen.push(event));
  return (runId) => seen.filter((event) => event.runId === runId);
}

it("run은 즉시 accepted를 반환하고 이후 완료됨", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const eventsOf = watchEvents(runtime);
  const start = runtime.run({
    sessionKey: "project:main:main",
    message: "hello",
    models: ["model-a"],
    async runAttempt() {
      return { assistantText: "hi from sponge" };
    },
  });

  // Still accepted: the run has not started streaming yet.
  expect(eventsOf(start.runId).some((e) => e.stream === "run.started")).toBe(false);
  expect(typeof start.acceptedAt).toBe("string");

  const finished = await runtime.wait(start.runId);
  expect((finished as Record<string, unknown>)["status"]).toBe("complete");
  expect((finished as Record<string, unknown>)["attempts"]).toBe(1);
  expect(((finished as Record<string, unknown>)["result"] as Record<string, unknown>)["text"]).toBe("hi from sponge");
});

it("E4 (T-577) 실행기가 없는 run 은 스스로 답하지 않고 error 로 끝난다 — transcript 에 assistant 줄이 없다", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const start = runtime.run({ sessionKey: "project:main:main", message: "hello", models: ["model-a"] });

  const finished = await runtime.wait(start.runId);
  expect((finished as Record<string, unknown>)["status"]).toBe("error");
  const transcript = runtime.getSessionTranscript(normalizeStoreSessionKey("project:main:main"));
  expect(transcript.some((entry) => entry.role === "assistant")).toBe(false);
});

it("agent 루프는 tool 경계 재시도 패턴을 따름", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const eventsOf = watchEvents(runtime);
  let attemptCount = 0;

  const { runId } = runtime.run({
    sessionKey: "project:main:loop",
    message: "read file and answer",
    models: ["model-a"],
    maxAttempts: 3,
    async runAttempt({ onToolCall, onToolResult }) {
      attemptCount += 1;
      if (attemptCount === 1) {
        // Tool lines are written as each tool ends, through the executor callbacks (T-1208).
        onToolCall?.("probe-1", "read_file", { path: "/tmp/probe.txt" });
        onToolResult?.("probe-1", "nonce=123", false);
        throw new Error("attempt ended without an answer");
      }
      return { assistantText: "nonce is 123" };
    },
  });

  const finished = await runtime.wait(runId);
  const events = eventsOf(runId);

  expect((finished as Record<string, unknown>)["status"]).toBe("complete");
  expect((finished as Record<string, unknown>)["attempts"]).toBe(2);
  expect(((finished as Record<string, unknown>)["result"] as Record<string, unknown>)["text"]).toBe("nonce is 123");
  // 도구 왕복은 transcript의 영속 기록으로 검증한다. 예전에는 `tool` stream 이벤트를
  // 봤지만 그 stream은 소비자가 0건이라 2026-08-20에 제거했다 — 프로덕션에서는
  // `tool.start`/`tool.done`이 같은 정보를 나르며(모든 provider가
  // `_common/tool-executor.ts`를 거친다), transcript 기록이 그보다 더 강한 증거다.
  const transcript = runtime.getSessionTranscript(normalizeStoreSessionKey("project:main:loop"));
  expect(
    transcript.some(
      (entry) => entry.role === "tool" && entry.toolName === "read_file" && entry.result === "nonce=123",
    ),
  ).toBe(true);
  expect(
    events.some((event) => event.stream === "assistant" && /nonce is 123/.test((event.data as Record<string, unknown>)["text"] as string)),
  ).toBe(true);
});

it("시도 실패 후 fallback 모델 순서로 재시도", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const eventsOf = watchEvents(runtime);
  const tried: string[] = [];

  const { runId } = runtime.run({
    sessionKey: "project:main:fallback",
    message: "fallback test",
    models: ["model-a", "model-b"],
    maxAttempts: 2,
    async runAttempt({ model }) {
      tried.push(model);
      if (model === "model-a") {
        throw new Error("provider overloaded");
      }
      return { assistantText: "recovered on fallback" };
    },
  });

  const finished = await runtime.wait(runId);
  expect((finished as Record<string, unknown>)["status"]).toBe("complete");
  expect((finished as Record<string, unknown>)["modelTrace"]).toEqual(["model-a", "model-b"]);
  expect(tried).toEqual(["model-a", "model-b"]);
  expect(((finished as Record<string, unknown>)["result"] as Record<string, unknown>)["model"]).toBe("model-b");

  // 다음 후보로 전환할 때 notice{kind:"failover"}가 1건 방출된다.
  const notices = eventsOf(runId)
    .filter((e) => e.stream === "notice" && (e.data as Record<string, unknown>)["kind"] === "failover");
  expect(notices).toHaveLength(1);
  expect((notices[0]!.data as Record<string, unknown>)["message"]).toMatch(/model-a.*다음 후보/);
});

it("failover: 앞선 attempt가 시작한 도구를 다음 후보 message에 알린다(결과는 제외)", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const messages: string[] = [];

  const { runId } = runtime.run({
    sessionKey: "project:main:failover-carryover",
    message: "원래 요청",
    models: ["model-a", "model-b"],
    maxAttempts: 2,
    async runAttempt({ model, turn, onToolCall, onToolResult }) {
      messages.push(turn);
      if (model === "model-a") {
        onToolCall?.("t1", "bash", { command: "date" });
        onToolResult?.("t1", "SECRET-RESULT", false);
        throw new Error("provider overloaded");
      }
      return { assistantText: "ok" };
    },
  });

  await runtime.wait(runId);
  expect(messages[0]).toBe("원래 요청");
  expect(messages[1]).toContain("원래 요청");
  expect(messages[1]).toContain('bash {"command":"date"}');
  expect(messages[1]).not.toContain("SECRET-RESULT");
});

it("failover: 도구 없이 실패하면 다음 후보 message는 원문 그대로", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const messages: string[] = [];

  const { runId } = runtime.run({
    sessionKey: "project:main:failover-no-tools",
    message: "원래 요청",
    models: ["model-a", "model-b"],
    maxAttempts: 2,
    async runAttempt({ model, turn }) {
      messages.push(turn);
      if (model === "model-a") throw new Error("provider overloaded");
      return { assistantText: "ok" };
    },
  });

  await runtime.wait(runId);
  expect(messages).toEqual(["원래 요청", "원래 요청"]);
});

/** What an executor sends for a turn: the history, then the turn (the rule every executor follows, T-1224). */
function sentUserTurns(history: ReadonlyArray<{ role: string; content: string }> | undefined, turn: string): string[] {
  const sent = [...(history ?? []), { role: "user", content: turn }];
  return sent.filter((line) => line.role === "user").map((line) => line.content);
}

it("C9 (T-1175) 이어받기 안내가 붙은 run — 공급자에 가는 사용자 말은 한 번, 안내는 그 말 뒤에", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const sessionKey = "project:main:catch-up-once";
  const first = runtime.run({
    sessionKey,
    channel: "cli",
    message: "cli 에서 한 말",
    models: ["model-a"],
    async runAttempt() {
      return { assistantText: "cli 답" };
    },
  });
  await runtime.wait(first.runId);

  let seen: { transcript?: ReadonlyArray<{ role: string; content: string }>; message: string } | undefined;
  const second = runtime.run({
    sessionKey,
    channel: "telegram",
    seat: { trust: { reach: "owner-only", trust: "live-owner" }, pinned: false, redraws: false },
    message: "텔레그램 질문",
    models: ["model-a"],
    async runAttempt({ history, turn }) {
      seen = { transcript: history, message: turn };
      return { assistantText: "ok" };
    },
  });
  await runtime.wait(second.runId);

  expect(seen?.message).toContain("could not see the last 1 turn");
  const turns = sentUserTurns(seen?.transcript, seen!.message);
  expect(turns.filter((text) => text.includes("텔레그램 질문"))).toHaveLength(1);
  expect(turns.at(-1)).toMatch(/^텔레그램 질문\n\n.*could not see/s);
  // The transcript keeps the user's own words.
  const userLines = runtime.getSessionTranscript(normalizeStoreSessionKey(sessionKey)).filter((e) => e.role === "user");
  expect(userLines.at(-1)).toMatchObject({ text: "텔레그램 질문" });
});

it("C10 (T-1175) failover 알림이 붙은 재시도 — 사용자 말은 한 번, 기록의 사용자 줄은 원문", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const sessionKey = "project:main:failover-once";
  const sent: string[][] = [];
  const messages: string[] = [];

  const { runId } = runtime.run({
    sessionKey,
    message: "원래 요청",
    models: ["model-a", "model-b"],
    maxAttempts: 2,
    async runAttempt({ model, turn, history, onToolCall }) {
      messages.push(turn);
      sent.push(sentUserTurns(history, turn));
      if (model === "model-a") {
        onToolCall?.("t1", "bash", { command: "date" });
        throw new Error("provider overloaded");
      }
      return { assistantText: "ok" };
    },
  });
  await runtime.wait(runId);

  expect(messages[1]).toContain('bash {"command":"date"}');
  expect(sent[1]!.filter((text) => text.includes("원래 요청"))).toHaveLength(1);
  expect(sent[1]!.at(-1)).toBe(messages[1]);
  const userLines = runtime.getSessionTranscript(normalizeStoreSessionKey(sessionKey)).filter((e) => e.role === "user");
  expect(userLines).toHaveLength(1);
  expect(userLines[0]).toMatchObject({ text: "원래 요청" });
});

it("정상 run은 failover notice를 방출하지 않는다", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const eventsOf = watchEvents(runtime);
  const { runId } = runtime.run({
    sessionKey: "project:main:nofallover",
    message: "ok",
    async runAttempt() {
      return { assistantText: "done" };
    },
  });
  await runtime.wait(runId);
  expect(
    eventsOf(runId).filter((e) => e.stream === "notice" && (e.data as Record<string, unknown>)["kind"] === "failover"),
  ).toHaveLength(0);
});

it("전 후보 소진 시 시도 이력 요약을 종결 메시지로 낸다", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const { runId } = runtime.run({
    sessionKey: "project:main:exhausted",
    message: "all fail",
    models: ["model-a", "model-b"],
    maxAttempts: 2,
    async runAttempt({ model }) {
      throw new Error(`${model} down`);
    },
  });
  const finished = await runtime.wait(runId);
  expect((finished as Record<string, unknown>)["status"]).toBe("error");
  const err = (finished as Record<string, unknown>)["error"] as string;
  expect(err).toContain("2개 후보 전부 실패");
  expect(err).toContain("model-a");
  expect(err).toContain("model-b");
});

it("후보가 하나뿐이면 원본 에러를 보존한다 (요약 안 함)", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const { runId } = runtime.run({
    sessionKey: "project:main:single",
    message: "one fail",
    models: ["only-model"],
    maxAttempts: 1,
    async runAttempt() {
      throw new Error("very specific provider error");
    },
  });
  const finished = await runtime.wait(runId);
  expect((finished as Record<string, unknown>)["status"]).toBe("error");
  expect((finished as Record<string, unknown>)["error"]).toContain("very specific provider error");
});

it("알 수 없는 run → not_found, 완료된 run → 즉시 결과 반환", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const missing = await runtime.wait("run-does-not-exist");
  expect((missing as Record<string, unknown>)["status"]).toBe("not_found");

  const { runId } = runtime.run({
    sessionKey: "project:main:wait",
    message: "wait test",
    async runAttempt() {
      return { assistantText: "ok" };
    },
  });
  const first = await runtime.wait(runId);
  const second = await runtime.wait(runId);

  expect((first as Record<string, unknown>)["status"]).toBe("complete");
  expect((second as Record<string, unknown>)["status"]).toBe("complete");
  expect(((second as Record<string, unknown>)["result"] as Record<string, unknown>)["text"]).toBe("ok");
});

it("T-519 끝난 뒤 10분까지는 abort·wait 가 끝난 결과를, 그 뒤에는 없는 runId 와 같은 답을 준다", async () => {
  // The store clock runs ahead of real time by `aheadMs`; completedAt is stamped with real time.
  let aheadMs = 0;
  const runStore = new InMemoryRunStore({ now: () => new Date(Date.now() + aheadMs).toISOString() });
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, runStore });
  const { runId } = runtime.run({
    sessionKey: "project:main:retention",
    message: "retention test",
    async runAttempt() {
      return { assistantText: "ok" };
    },
  });
  await runtime.wait(runId);

  // Well inside the window (a second short of it, to absorb the real time this test takes).
  aheadMs = FINISHED_RUN_RETENTION_MS - 1_000;
  expect(runtime.abort(runId)).toEqual({ runId, status: "complete", aborted: false, reason: undefined });
  expect((await runtime.wait(runId, { timeoutMs: 10 }) as Record<string, unknown>)["status"]).toBe("complete");

  aheadMs = FINISHED_RUN_RETENTION_MS + 1_000;
  expect(runtime.abort(runId)).toEqual({ runId, status: "not_found", aborted: false });
  expect(await runtime.wait(runId, { timeoutMs: 10 })).toEqual({ runId, status: "not_found" });
  expect({ ...runtime.abort("run-never"), runId }).toEqual(runtime.abort(runId));
  expect(await runtime.wait("run-never", { timeoutMs: 10 })).toEqual({ runId: "run-never", status: "not_found" });
});

it("runtime abort는 진행 중인 run을 중단하고 대기자에게 aborted로 처리", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const { runId } = runtime.run({
    sessionKey: "project:main:abort",
    message: "hang forever",
    async runAttempt() {
      return await new Promise<never>(() => {});
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(runtime.abort(runId)).toEqual({
    runId,
    status: "aborted",
    aborted: true,
    reason: "aborted",
  });

  const finished = await runtime.wait(runId, { timeoutMs: 100 });

  expect((finished as Record<string, unknown>)["status"]).toBe("aborted");
  expect((finished as Record<string, unknown>)["aborted"]).toBe(true);
  expect((finished as Record<string, unknown>)["abortReason"]).toBe("aborted");
  expect((finished as Record<string, unknown>)["error"]).toBe("run aborted");
});

it("attempt promise가 완료되지 않아도 runtime timeout이 run을 abort", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const { runId } = runtime.run({
    sessionKey: "project:main:timeout",
    message: "hang until timeout",
    timeoutMs: 20,
    async runAttempt() {
      return await new Promise<never>(() => {});
    },
  });

  const finished = await runtime.wait(runId, { timeoutMs: 200 });

  expect((finished as Record<string, unknown>)["status"]).toBe("aborted");
  expect((finished as Record<string, unknown>)["aborted"]).toBe(true);
  expect((finished as Record<string, unknown>)["abortReason"]).toBe("timeout");
  expect((finished as Record<string, unknown>)["error"]).toBe("run timed out");
});

it("세션 transcript에 사용자·assistant 메시지 저장", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const { runId } = runtime.run({
    sessionKey: "project:main:transcript",
    message: "remember this",
    async runAttempt() {
      return { assistantText: "I remembered it" };
    },
  });

  await runtime.wait(runId);

  const transcript = runtime.getSessionTranscript(normalizeStoreSessionKey("project:main:transcript"));
  expect(transcript).toHaveLength(2);
  expect(transcript[0]!.role).toBe("user");
  expect((transcript[0] as Record<string, unknown>)["text"]).toBe("remember this");
  expect(transcript[1]!.role).toBe("assistant");
  expect((transcript[1] as Record<string, unknown>)["text"]).toBe("I remembered it");
  expect(transcript.every((entry) => (entry as Record<string, unknown>)["runId"] === runId)).toBe(true);
});

it("동일 세션 run은 제출 순서대로 직렬 실행", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const started: string[] = [];
  let releaseFirst: () => void;

  const first = runtime.run({
    sessionKey: "project:main:serialized",
    message: "first",
    async runAttempt() {
      started.push("first");
      return await new Promise<{ assistantText: string }>((resolve) => {
        releaseFirst = () => resolve({ assistantText: "first done" });
      });
    },
  });

  const second = runtime.run({
    sessionKey: "project:main:serialized",
    message: "second",
    async runAttempt() {
      started.push("second");
      return { assistantText: "second done" };
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(started).toEqual(["first"]);

  releaseFirst!();
  const firstDone = await runtime.wait(first.runId);
  const secondDone = await runtime.wait(second.runId);

  expect(started).toEqual(["first", "second"]);
  expect((firstDone as Record<string, unknown>)["status"]).toBe("complete");
  expect((secondDone as Record<string, unknown>)["status"]).toBe("complete");
  expect(
    new Date((secondDone as Record<string, unknown>)["startedAt"] as string).getTime(),
  ).toBeGreaterThanOrEqual(
    new Date((firstDone as Record<string, unknown>)["completedAt"] as string).getTime(),
  );
});

it("다른 세션이 실행 중에도 다른 세션은 실행 가능", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  let releaseFirst: () => void;
  let secondStarted = false;

  runtime.run({
    sessionKey: "project:main:session-a",
    message: "first",
    async runAttempt() {
      return await new Promise<{ assistantText: string }>((resolve) => {
        releaseFirst = () => resolve({ assistantText: "first done" });
      });
    },
  });

  const second = runtime.run({
    sessionKey: "project:main:session-b",
    message: "second",
    async runAttempt() {
      secondStarted = true;
      return { assistantText: "second done" };
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(secondStarted).toBe(true);
  releaseFirst!();
  const secondDone = await runtime.wait(second.runId);
  expect((secondDone as Record<string, unknown>)["status"]).toBe("complete");
});

it("setDefaultExecutor는 run 실행 시 호출될 커스텀 executor를 연결", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const executorCalled: string[] = [];

  const executor: AttemptExecutor = async (input) => {
    executorCalled.push(input.turn);
    return { assistantText: `custom:${input.turn}` };
  };

  runtime.setDefaultExecutor(executor);

  const { runId } = runtime.run({
    sessionKey: "project:main:executor",
    message: "hello-executor",
    models: ["model-a"],
  });

  const finished = await runtime.wait(runId);
  expect(executorCalled).toContain("hello-executor");
  expect(((finished as Record<string, unknown>)["result"] as Record<string, unknown>)["text"]).toBe("custom:hello-executor");
});

// ---------------------------------------------------------------------------
// P8 — ProfileStore runtime wiring
// ---------------------------------------------------------------------------

function makeProfileStoreMock(): ProfileStore & {
  sortCalls: string[][];
  preferredCalls: Array<string | undefined>;
  optsCalls: Array<{ pinDuringCooldown?: boolean } | undefined>;
  markSucceededCalls: string[];
  markFailureCalls: Array<{ id: string; reason: string }>;
} {
  const sortCalls: string[][] = [];
  const preferredCalls: Array<string | undefined> = [];
  const optsCalls: Array<{ pinDuringCooldown?: boolean } | undefined> = [];
  const markSucceededCalls: string[] = [];
  const markFailureCalls: Array<{ id: string; reason: string }> = [];

  const store = {
    sortCalls,
    preferredCalls,
    optsCalls,
    markSucceededCalls,
    markFailureCalls,
    sortByAvailability: (
      ids: string[],
      preferred?: string,
      opts?: { pinDuringCooldown?: boolean },
    ) => {
      sortCalls.push([...ids]);
      preferredCalls.push(preferred);
      optsCalls.push(opts);
      return [...ids]; // return unchanged order
    },
    markSucceeded: (id: string) => {
      markSucceededCalls.push(id);
    },
    markFailure: (id: string, reason: "billing" | "other") => {
      markFailureCalls.push({ id, reason });
    },
    // unused methods
    isAvailable: vi.fn().mockReturnValue(true),
  } as unknown as ProfileStore & {
    sortCalls: string[][];
    preferredCalls: Array<string | undefined>;
    optsCalls: Array<{ pinDuringCooldown?: boolean } | undefined>;
    markSucceededCalls: string[];
    markFailureCalls: Array<{ id: string; reason: string }>;
  };

  return store;
}

describe("SpongeAgentRuntime — ProfileStore 연결", () => {
  it("profileStore 없을 때 기존 동작 유지 (sortByAvailability 호출 안됨)", async () => {
    let called = false;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      attemptExecutor: async () => {
        called = true;
        return { assistantText: "ok" };
      },
    });

    const { runId } = runtime.run({ message: "hi", models: ["model-a"] });
    const result = await runtime.wait(runId);

    expect(called).toBe(true);
    expect((result as Record<string, unknown>)["status"]).toBe("complete");
  });

  it("attempt 성공 후 profileStore.markSucceeded 호출됨", async () => {
    const profileStore = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      profileStore,
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });

    const { runId } = runtime.run({ message: "hi", models: ["model-a"] });
    await runtime.wait(runId);

    expect(profileStore.markSucceededCalls).toContain("model-a");
    expect(profileStore.markFailureCalls).toHaveLength(0);
  });

  it("attempt 실패 후 profileStore.markFailure('other') 호출됨", async () => {
    const profileStore = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      profileStore,
      attemptExecutor: async () => {
        throw new Error("something went wrong");
      },
    });

    const { runId } = runtime.run({ message: "hi", models: ["model-a"], maxAttempts: 1 });
    const result = await runtime.wait(runId);

    expect((result as Record<string, unknown>)["status"]).toMatch(/failed|error/);
    expect(profileStore.markFailureCalls).toHaveLength(1);
    expect(profileStore.markFailureCalls[0]).toEqual({ id: "model-a", reason: "unknown" });
  });

  it("T-1210 준비 단계(기록 읽기) 예외는 모델 실패로 세지 않는다 — markFailure 없이 한 번에 internal 로 실패", async () => {
    const profileStore = makeProfileStoreMock();
    let attempts = 0;
    // The first read is the picker preview taken when the run's user line is appended; every later read on the run
    // path is the history read of an attempt's preparation (windowedHistory and the carryover).
    const inner = new InMemoryRunStore();
    let reads = 0;
    const runStore = Object.assign(inner, {
      getSessionTranscript: (sessionId: string) => {
        reads += 1;
        if (reads > 1) throw new Error("disk read failed");
        return InMemoryRunStore.prototype.getSessionTranscript.call(inner, sessionId);
      },
    });
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      profileStore,
      runStore,
      attemptExecutor: async () => {
        attempts += 1;
        return { assistantText: "ok" };
      },
    });

    const { runId } = runtime.run({ message: "hi", models: ["model-a", "model-b"] });
    const result = (await runtime.wait(runId)) as Record<string, unknown>;

    expect(result["status"]).toBe("error");
    expect(String(result["error"] ?? result["message"] ?? JSON.stringify(result))).toContain("internal: ");
    expect(profileStore.markFailureCalls).toHaveLength(0);
    expect(attempts).toBe(0);
  });

  it("billing 오류 → markFailure('billing') 호출됨", async () => {
    const profileStore = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      profileStore,
      attemptExecutor: async () => {
        const err = new Error("billing error");
        (err as unknown as Record<string, unknown>)["status"] = 402;
        throw err;
      },
    });

    const { runId } = runtime.run({ message: "hi", models: ["model-a"], maxAttempts: 1 });
    await runtime.wait(runId);

    expect(profileStore.markFailureCalls[0]).toEqual({ id: "model-a", reason: "billing" });
  });

  it("429 오류는 rate_limit으로 분류됨", async () => {
    const profileStore = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      profileStore,
      attemptExecutor: async () => {
        const err = new Error("rate limit hit");
        (err as unknown as Record<string, unknown>)["status"] = 429;
        throw err;
      },
    });

    const { runId } = runtime.run({ message: "hi", models: ["model-a"], maxAttempts: 1 });
    await runtime.wait(runId);

    expect(profileStore.markFailureCalls[0]).toEqual({ id: "model-a", reason: "rate_limit" });
  });

  it("sortByAvailability가 실행 전에 호출됨", async () => {
    const profileStore = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      profileStore,
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });

    const { runId } = runtime.run({ message: "hi", models: ["model-x", "model-y"] });
    await runtime.wait(runId);

    expect(profileStore.sortCalls).toHaveLength(1);
    expect(profileStore.sortCalls[0]).toEqual(["model-x", "model-y"]);
  });

  it("명시 모델을 지정하면 preferred로 전달한다 (sticky 강등 수정)", async () => {
    const profileStore = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      profileStore,
      listModelProfileIds: async () => ["model-x", "model-y", "model-z"],
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });
    const { runId } = runtime.run({ message: "hi", models: ["model-x"] });
    await runtime.wait(runId);
    expect(profileStore.preferredCalls[0]).toBe("model-x");
  });

  it('models가 ["default"]면 preferred는 undefined (카탈로그 첫 항목을 강제 고정하지 않음)', async () => {
    const profileStore = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      profileStore,
      listModelProfileIds: async () => ["model-x", "model-y"],
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });
    const { runId } = runtime.run({ message: "hi", models: ["default"] });
    await runtime.wait(runId);
    expect(profileStore.preferredCalls[0]).toBeUndefined();
  });

  it("models 미지정이면 preferred는 undefined", async () => {
    const profileStore = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      profileStore,
      listModelProfileIds: async () => ["model-x", "model-y"],
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });
    const { runId } = runtime.run({ message: "hi" });
    await runtime.wait(runId);
    expect(profileStore.preferredCalls[0]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// P9 — CompactionManager runtime wiring
// ---------------------------------------------------------------------------

function makePassthroughCompactionManager(): CompactionManager & { callCount: number } {
  let callCount = 0;
  return {
    get callCount() { return callCount; },
    runWithCompaction: async <T>(
      _sessionId: string,
      _getMessages: () => ContextEntry[],
      run: (messages: ContextEntry[]) => Promise<T>,
    ): Promise<T> => {
      callCount += 1;
      return run([]);
    },
  } as unknown as CompactionManager & { callCount: number };
}

describe("SpongeAgentRuntime — CompactionManager 연결", () => {
  it("compactionManager 없을 때 기존 동작 유지", async () => {
    let executed = false;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      attemptExecutor: async () => {
        executed = true;
        return { assistantText: "ok" };
      },
    });

    const { runId } = runtime.run({ message: "hi" });
    const result = await runtime.wait(runId);

    expect(executed).toBe(true);
    expect((result as Record<string, unknown>)["status"]).toBe("complete");
  });

  it("compactionManager 있을 때 runWithCompaction 호출됨", async () => {
    const compactionManager = makePassthroughCompactionManager();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      compactionManager,
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });

    const { runId } = runtime.run({ message: "hi" });
    await runtime.wait(runId);

    expect(compactionManager.callCount).toBe(1);
  });

  it("compactionManager가 있어도 run 완료 후 동일 runId status = complete", async () => {
    const compactionManager = makePassthroughCompactionManager();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      compactionManager,
      attemptExecutor: async () => ({ assistantText: "compacted ok" }),
    });

    const { runId } = runtime.run({ message: "hi" });
    const result = await runtime.wait(runId);

    expect((result as Record<string, unknown>)["status"]).toBe("complete");
    const text = ((result as Record<string, unknown>)["result"] as Record<string, unknown>)["text"];
    expect(text).toBe("compacted ok");
  });

  it("transcriptOverride가 executor에게 전달됨", async () => {
    const receivedOverrides: Array<ReadonlyArray<{ role: string; content: string }> | undefined> = [];

    // CompactionManager that passes a specific messages array
    const compactionManager: CompactionManager = {
      runWithCompaction: async <T>(
        _sessionId: string,
          _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
      ): Promise<T> => {
        const compactedMessages: ContextEntry[] = [
          { role: "user", content: "compacted context" },
        ];
        return run(compactedMessages);
      },
    } as unknown as CompactionManager;

    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      compactionManager,
      attemptExecutor: async (params) => {
        // transcriptOverride is merged into transcript before being passed to executor
        receivedOverrides.push(params.history);
        return { assistantText: "ok" };
      },
    });

    const { runId } = runtime.run({ message: "hi" });
    await runtime.wait(runId);

    expect(receivedOverrides[0]).toBeDefined();
    expect(receivedOverrides[0]?.[0]).toEqual({ role: "user", content: "compacted context" });
  });

  it("overflow 발생 후 compaction → retry → 완료", async () => {
    const overflowError = new Error("context length exceeded");
    let attemptCount = 0;

    // Real-ish compaction: first run throws overflow, compaction reduces context, retry succeeds
    const compactionManager: CompactionManager = {
      runWithCompaction: async <T>(
        _sessionId: string,
          _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
      ): Promise<T> => {
        // First attempt: use empty (simulates overflow path)
        try {
          return await run([]);
        } catch (err) {
          if (err === overflowError) {
            // compacted retry
            return run([{ role: "user", content: "summary" }]);
          }
          throw err;
        }
      },
    } as unknown as CompactionManager;

    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      compactionManager,
      attemptExecutor: async (params) => {
        attemptCount += 1;
        if (attemptCount === 1) {
          throw overflowError;
        }
        return { assistantText: "retry ok" };
      },
    });

    const { runId } = runtime.run({ message: "hi" });
    const result = await runtime.wait(runId);

    expect((result as Record<string, unknown>)["status"]).toBe("complete");
    expect(attemptCount).toBe(2);
  });

  it("RT-K2 자동 압축 경로는 그 run 세션의 키를 넘긴다 — 두 세션을 번갈아 돌려도 섞이지 않는다", async () => {
    const seen: Array<{ sessionId: string; sessionKey: string }> = [];
    const compactionManager = {
      runWithCompaction: async <T>(
        session: { sessionId: string; sessionKey: string },
        _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
      ): Promise<T> => {
        seen.push(session);
        return run([]);
      },
    } as unknown as CompactionManager;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      compactionManager,
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });

    for (const sessionKey of ["project:cli:rt-a", "project:cli:rt-b", "project:cli:rt-a"]) {
      const { runId } = runtime.run({ message: "hi", sessionKey });
      await runtime.wait(runId);
    }

    expect(seen.map((s) => s.sessionKey)).toEqual(["project:cli:rt-a", "project:cli:rt-b", "project:cli:rt-a"]);
    expect(seen[0]?.sessionId).toBe(runtime.getSession(normalizeStoreSessionKey("project:cli:rt-a"))?.sessionId);
    expect(seen[1]?.sessionId).toBe(runtime.getSession(normalizeStoreSessionKey("project:cli:rt-b"))?.sessionId);
  });
});

describe("SpongeAgentRuntime — compactSession (in-place)", () => {
  it("RT-K1 수동 /compact 경로는 그 세션의 키와 sessionId 를 넘긴다", async () => {
    const compact = vi.fn().mockResolvedValue({ ok: true, compacted: false, reason: "noop" });
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      compactionManager: { compact } as unknown as CompactionManager,
    });
    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:k1-a"), "안녕");
    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:k1-b"), "hello");

    await runtime.compactSession(normalizeStoreSessionKey("project:cli:k1-a"));
    await runtime.compactSession(normalizeStoreSessionKey("project:cli:k1-b"));

    expect(compact.mock.calls.map((call) => call[0])).toEqual([
      { sessionId: runtime.getSession(normalizeStoreSessionKey("project:cli:k1-a"))?.sessionId, sessionKey: "project:cli:k1-a" },
      { sessionId: runtime.getSession(normalizeStoreSessionKey("project:cli:k1-b"))?.sessionId, sessionKey: "project:cli:k1-b" },
    ]);
  });

  function makeSummarisingManager(summary?: string): CompactionManager {
    return {
      compact: vi.fn().mockResolvedValue({
        ok: true,
        compacted: true,
        tokensBefore: 100,
        tokensAfter: 10,
        entriesRemoved: 1,
        compactionCount: 1,
        summary,
      }),
    } as unknown as CompactionManager;
  }

  function makeNoopManager(reason: string): CompactionManager {
    return {
      compact: vi.fn().mockResolvedValue({ ok: true, compacted: false, reason }),
    } as unknown as CompactionManager;
  }

  it("compactionManager 없으면 ok:false", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:s1"), "hi");
    const res = await runtime.compactSession(normalizeStoreSessionKey("project:cli:s1"));
    expect(res).toMatchObject({ ok: false, reason: runtimeText("ko").compactionNotConfigured });
  });

  /**
   * TC-5: `ok`는 "요청이 정상 처리됐다"이지 "압축했다"가 아니다. 압축할 대화가 없는 것은
   * 정상 상태이므로 실패로 보고하면 사용자에게 거짓 실패가 표시된다.
   */
  it("빈 세션은 ok:true·compacted:false (실패가 아니다)", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, compactionManager: makeSummarisingManager("요약") });
    const res = await runtime.compactSession(normalizeStoreSessionKey("project:cli:empty"));
    expect(res).toMatchObject({ ok: true, compacted: false, reason: runtimeText("ko").nothingToCompact });
  });

  /** TC-5: 자를 게 없어 pruning이 무동작인 경우도 실패가 아니다 — 사유를 실어 보낸다. */
  it("압축 불필요는 ok:true·compacted:false로 사유와 함께 반환한다", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      compactionManager: makeNoopManager("pruning did not reduce context"),
    });
    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:small"), "안녕");
    await runtime.appendAssistantMessage(normalizeStoreSessionKey("project:cli:small"), "응");

    const res = await runtime.compactSession(normalizeStoreSessionKey("project:cli:small"));

    expect(res).toEqual({
      ok: true,
      compacted: false,
      reason: "줄일 수 있는 내용이 없습니다",
    });
  });

  /** T-1390: 요약이 비어 돌아오면 사유는 로케일 문구로 나가고 기존 대화는 그대로다. */
  it("T-1390 빈 요약은 ok:false 에 로케일 문구를 싣는다", async () => {
    for (const [locale, text] of [
      ["ko", "요약이 비어 있어 기존 대화를 그대로 두었습니다"],
      ["en", "The summary came back empty, so the existing conversation was kept as it is"],
    ] as const) {
      const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
        locale,
        logger: testLogger,
        compactionManager: makeSummarisingManager(""),
      });
      const key = normalizeStoreSessionKey("project:cli:blank");
      await runtime.appendUserMessage(key, "hi");
      await runtime.appendAssistantMessage(key, "ok");
      expect(await runtime.compactSession(key)).toEqual({ ok: false, reason: text });
    }
  });

  /** TC-5: 진짜 실패는 사유를 실어 `ok:false`로 구분된다. */
  it("압축 실패는 ok:false와 사유로 구분된다", async () => {
    const failing = {
      compact: vi.fn().mockResolvedValue({ ok: false, error: "summariser exploded" }),
    } as unknown as CompactionManager;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, compactionManager: failing });
    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:boom"), "안녕");
    await runtime.appendAssistantMessage(normalizeStoreSessionKey("project:cli:boom"), "응");

    const res = await runtime.compactSession(normalizeStoreSessionKey("project:cli:boom"));

    expect(res).toEqual({ ok: false, reason: "summariser exploded" });
  });

  // TC-4.1 (AC-2) — 압축 후 sessionKey가 바뀌면 재접속 시 결정적 키 해석이
  // 압축 전 세션을 가리켜 압축 효과가 사라진다. 그래서 키 불변이 핵심 계약이다.
  it("TC-4.1: 압축은 같은 sessionKey 위에서 일어난다 (in-place)", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, compactionManager: makeSummarisingManager("요약본") });
    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:main"), "안녕");
    await runtime.appendAssistantMessage(normalizeStoreSessionKey("project:cli:main"), "응 안녕");

    const res = await runtime.compactSession(normalizeStoreSessionKey("project:cli:main"));

    expect(res.ok).toBe(true);
    expect(res).toMatchObject({ ok: true, compacted: true, summary: "요약본" });
    expect(res).not.toHaveProperty("newSessionKey");

    // 같은 키의 transcript가 요약 pair로 교체됐다 — provider의
    // user-first·교대 시퀀스 제약을 만족해야 다음 턴이 통과한다.
    const after = runtime.getSessionTranscript(normalizeStoreSessionKey("project:cli:main"));
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({ role: "user", text: COMPACTION_SEED_USER_TEXT });
    expect(after[1]).toMatchObject({ role: "assistant", text: "요약본" });
  });

  // TC-4.2 (AC-3) — 분기 설계는 실행마다 재도달 불가능한 고아 엔트리를 쌓았다.
  it("TC-4.2: 압축이 세션 엔트리를 늘리지 않는다 (고아 0)", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, compactionManager: makeSummarisingManager("요약본") });
    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:main"), "안녕");
    await runtime.appendAssistantMessage(normalizeStoreSessionKey("project:cli:main"), "응 안녕");

    const touched = new Set<string>();
    const store = runtime.sessionStore;
    const original = store.getOrCreateSession.bind(store);
    store.getOrCreateSession = (key: string) => {
      touched.add(key);
      return original(key);
    };

    await runtime.compactSession(normalizeStoreSessionKey("project:cli:main"));
    await runtime.compactSession(normalizeStoreSessionKey("project:cli:main"));

    // 압축이 만드는 세션 키는 원래 키뿐이다 — 재도달 불가능한 고아가 생기지 않는다. 압축은 대화 id 로 쓰므로
    // 자리를 새로 만들지 않는다(T-942 D10): 건드린 키가 있다면 원래 키뿐이고, 자리 목록도 그 하나다.
    expect([...touched].every((key) => key === "project:cli:main")).toBe(true);
    expect(store.listSessions().map((session) => session.key)).toEqual(["project:cli:main"]);
  });

  // TC-4.3 (AC-4) — sessionId 불변 = transcript 파일 경로 불변.
  // rotation과 jsonl 연속성이 여기에 의존한다.
  it("TC-4.3: 압축 전후로 sessionId가 불변이다 (transcript 파일 연속성)", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, compactionManager: makeSummarisingManager("요약본") });
    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:main"), "안녕");
    const sessionIdBefore = runtime.getSession(normalizeStoreSessionKey("project:cli:main"))?.sessionId;

    await runtime.compactSession(normalizeStoreSessionKey("project:cli:main"));

    expect(runtime.getSession(normalizeStoreSessionKey("project:cli:main"))?.sessionId).toBe(sessionIdBefore);
  });

  // TC-4.6 (AC-14) — 반복 압축 시 요약이 누적되지 않는다(Q5). hardClear 가 요약 seed 를
  // 보존하게 된 뒤(T-136)에도, 압축은 메모리 transcript 를 새 seed 쌍 하나로 교체하므로 누적되지 않는다.
  it("TC-4.6: 연속 압축해도 요약이 누적되지 않는다", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, compactionManager: makeSummarisingManager("요약본") });
    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:main"), "안녕");
    await runtime.appendAssistantMessage(normalizeStoreSessionKey("project:cli:main"), "응 안녕");

    await runtime.compactSession(normalizeStoreSessionKey("project:cli:main"));
    const afterFirst = runtime.getSessionTranscript(normalizeStoreSessionKey("project:cli:main")).length;
    await runtime.compactSession(normalizeStoreSessionKey("project:cli:main"));
    const afterSecond = runtime.getSessionTranscript(normalizeStoreSessionKey("project:cli:main")).length;

    expect(afterFirst).toBe(2);
    expect(afterSecond).toBe(2); // 대체되지 누적되지 않는다
  });

  it("요약 텍스트가 비면 ok:false — 기존 컨텍스트를 지우지 않는다", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, compactionManager: makeSummarisingManager(undefined) });
    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:main"), "안녕");
    await runtime.appendAssistantMessage(normalizeStoreSessionKey("project:cli:main"), "응 안녕");

    const res = await runtime.compactSession(normalizeStoreSessionKey("project:cli:main"));

    expect(res.ok).toBe(false);
    // 대체할 요약이 없는데 지우면 순손실이다 — 원본이 그대로 남아야 한다
    expect(runtime.getSessionTranscript(normalizeStoreSessionKey("project:cli:main"))).toHaveLength(2);
  });
});

/**
 * T-136 — overflow 재시도에서 요약 LLM 이 실패해 hardClear 로 내려가도 앞선 압축의 요약 seed 쌍이 남는다.
 * 실제 CompactionManager(요약 strategy + pruner)를 runtime 에 붙여 run 경로 전체로 확인한다.
 */
describe("SpongeAgentRuntime — overflow hardClear 의 요약 seed 보존 (T-136)", () => {
  const KEY = "project:cli:hardclear-seed";

  function setup(summaries: Array<string | null>) {
    const queue = [...summaries];
    const manager = new CompactionManager({
      strategy: {
        summarise: async () => {
          const next = queue.shift() ?? null;
          return next === null ? null : [{ role: "assistant", content: next }];
        },
      },
    });
    const transcripts: Array<ReadonlyArray<{ role: string; content: string }> | undefined> = [];
    let attempts = 0;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      compactionManager: manager,
      attemptExecutor: async (params) => {
        attempts += 1;
        transcripts.push(params.history);
        if (attempts === 1) throw new Error("context length exceeded");
        return { assistantText: "retry ok" };
      },
    });
    return { runtime, transcripts };
  }

  async function seedThenChat(runtime: SpongeAgentRuntime): Promise<void> {
    await runtime.appendUserMessage(normalizeStoreSessionKey(KEY), "q0");
    await runtime.appendAssistantMessage(normalizeStoreSessionKey(KEY), "a0");
    const compacted = await runtime.compactSession(normalizeStoreSessionKey(KEY));
    expect(compacted).toMatchObject({ ok: true, compacted: true });
    // Four turns with long questions: past half the fixed char window (hard clear), and one turn more than the
    // three protected assistants, so `a1` is the one hard clear drops.
    for (const i of [1, 2, 3, 4]) {
      await runtime.appendUserMessage(normalizeStoreSessionKey(KEY), `q${i} ${"x".repeat(COMPACTION_CHAR_WINDOW / 6)}`);
      await runtime.appendAssistantMessage(normalizeStoreSessionKey(KEY), `a${i}`);
    }
  }

  it("T12 요약 실패 → hardClear 재시도 사본의 앞 두 항목이 seed 쌍이다", async () => {
    const { runtime, transcripts } = setup(["요약본", null]);
    await seedThenChat(runtime);

    const { runId } = runtime.run({ message: "새 질문", sessionKey: KEY });
    const result = await runtime.wait(runId);

    expect((result as Record<string, unknown>)["status"]).toBe("complete");
    const retry = transcripts[1];
    expect(retry?.[0]?.role).toBe("user");
    expect(retry?.[1]).toEqual({ role: "assistant", content: "요약본" });
    expect(retry?.map((m) => m.content)).not.toContain("a1");
  });

  it("T14 재시도 뒤에도 메모리 transcript 는 잘리지 않는다 — pruning 은 사본에만", async () => {
    const { runtime } = setup(["요약본", null]);
    await seedThenChat(runtime);
    const before = runtime.getSessionTranscript(normalizeStoreSessionKey(KEY)).map((e) => ("text" in e ? e.text : e.role));

    const { runId } = runtime.run({ message: "새 질문", sessionKey: KEY });
    await runtime.wait(runId);

    const after = runtime.getSessionTranscript(normalizeStoreSessionKey(KEY)).map((e) => ("text" in e ? e.text : e.role));
    expect(after.slice(0, before.length)).toEqual(before);
  });

  it("T16 hardClear 재시도를 겪은 뒤 압축하면 seed 쌍 하나만 남는다", async () => {
    const { runtime } = setup(["요약본", null, "새 요약"]);
    await seedThenChat(runtime);
    const { runId } = runtime.run({ message: "새 질문", sessionKey: KEY });
    await runtime.wait(runId);

    await runtime.compactSession(normalizeStoreSessionKey(KEY));

    const transcript = runtime.getSessionTranscript(normalizeStoreSessionKey(KEY));
    expect(transcript).toHaveLength(2);
    expect(transcript[1]).toMatchObject({ role: "assistant", text: "새 요약" });
  });
});

/**
 * 압축 중 `/clear` — 늦게 끝난 압축이 새 세션에 요약을 쓰던 결함(2026-10-12 F-1).
 *
 * `sessions.reset`은 같은 sessionKey에 새 sessionId를 발급하고 transcript를 비운다. 압축은 LLM 호출로
 * 수 초 걸리므로 그 사이에 reset이 끼면, 끝난 압축은 시작 때의 세션이 아니라 새 세션에 쓰게 된다.
 * 가드는 "시작 때의 sessionId와 끝났을 때의 sessionId가 같은가"이지 "reset 이력이 있는가"가 아니다.
 */
describe("SpongeAgentRuntime — 압축 중 세션 교체", () => {
  const KEY = "project:cli:clear-during-compact";

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  const compacted = (summary: string) => ({
    ok: true as const,
    compacted: true as const,
    tokensBefore: 100,
    tokensAfter: 10,
    entriesRemoved: 1,
    compactionCount: 1,
    summary,
  });

  function managerOf(compact: ReturnType<typeof vi.fn>): CompactionManager {
    return {
      compact,
      runWithCompaction: async <T>(
        _sessionId: string,
        _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
      ): Promise<T> => run([]),
    } as unknown as CompactionManager;
  }

  /** `sessions.reset`과 같은 효과 — 같은 키에 새 sessionId를 주고 in-memory transcript를 비운다. */
  function resetLikeGateway(runtime: SpongeAgentRuntime, key: string): string {
    const store = runtime.sessionStore;
    const current = store.getOrCreateSession(key);
    const next = { ...current, sessionId: randomUUID() };
    const getOrCreate = store.getOrCreateSession.bind(store);
    const get = store.getSession.bind(store);
    store.getOrCreateSession = (k: string) => (k === key ? next : getOrCreate(k));
    store.getSession = (k: string) => (k === key ? next : get(k));
    runtime.clearSessionTranscript(normalizeStoreSessionKey(key));
    return next.sessionId;
  }

  async function seed(runtime: SpongeAgentRuntime, key: string): Promise<void> {
    await runtime.appendUserMessage(normalizeStoreSessionKey(key), "안녕");
    await runtime.appendAssistantMessage(normalizeStoreSessionKey(key), "응 안녕");
  }

  function readJsonlTexts(filePath: string): string[] {
    if (!fs.existsSync(filePath)) return [];
    return fs
      .readFileSync(filePath, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => (JSON.parse(l) as { text?: string }).text ?? "");
  }

  it("S1 압축 중 reset이 끼면 결과를 새 세션에 쓰지 않고 ok:false로 돌려준다", async () => {
    const logger = new InMemoryStructuredLogger();
    const pendingResult = deferred<unknown>();
    const compact = vi.fn(() => pendingResult.promise);
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger, compactionManager: managerOf(compact) });
    await seed(runtime, KEY);

    const outcome = runtime.compactSession(normalizeStoreSessionKey(KEY));
    resetLikeGateway(runtime, KEY);
    pendingResult.resolve(compacted("옛 요약"));
    const res = await outcome;

    expect(res.ok).toBe(false);
    expect(res.ok === false && res.reason).toContain("세션이 바뀌어");
    // 새 세션은 깨끗하다 — 옛 요약이 어떤 엔트리에도 없다
    expect(runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual([]);
    // 취소하지 않는다 — LLM 호출은 이미 일어났고 결과만 버린다
    expect(compact).toHaveBeenCalledOnce();
    // 조용한 폐기가 아니다 — 로그로 보인다
    const failures = logger
      .snapshot()
      .filter((e) => e.event === "runtime.compactSession" && e["ok"] === false);
    expect(failures).toHaveLength(1);
  });

  it("S2 압축 중 세션이 사라져도 던지지 않고 ok:false로 돌려준다", async () => {
    const pendingResult = deferred<unknown>();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: new InMemoryStructuredLogger(),
      compactionManager: managerOf(vi.fn(() => pendingResult.promise)),
    });
    await seed(runtime, KEY);

    const outcome = runtime.compactSession(normalizeStoreSessionKey(KEY));
    runtime.sessionStore.getSession = () => null;
    runtime.clearSessionTranscript(normalizeStoreSessionKey(KEY));
    pendingResult.resolve(compacted("옛 요약"));
    const res = await outcome;

    expect(res.ok).toBe(false);
    expect(runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual([]);
  });

  it("S3 압축 중 reset이 끼면 새 sessionId의 jsonl에도 요약을 쓰지 않는다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-compact-reset-"));
    try {
      const writer = new JsonlTranscriptWriter({
        dataDir: dir,
        logger: new InMemoryStructuredLogger(),
        debugEnabled: false,
      });
      const pendingResult = deferred<unknown>();
      const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
        locale: "ko",
        logger: new InMemoryStructuredLogger(),
        compactionManager: managerOf(vi.fn(() => pendingResult.promise)),
        transcriptWriter: writer,
      });
      await seed(runtime, KEY);
      const oldSessionId = runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;

      const outcome = runtime.compactSession(normalizeStoreSessionKey(KEY));
      const newSessionId = resetLikeGateway(runtime, KEY);
      pendingResult.resolve(compacted("옛 요약"));
      await outcome;
      await flushTranscriptWriter(writer);

      // 새 세션의 파일에는 옛 요약이 없다 — 재기동 뒤에도 새 세션이 깨끗하다
      expect(readJsonlTexts(writer.resolvePath(KEY, newSessionId))).not.toContain("옛 요약");
      // 옛 세션의 파일은 그대로다 — 과거 줄 보존(AC-10)
      expect(readJsonlTexts(writer.resolvePath(KEY, oldSessionId))).toEqual(["안녕", "응 안녕"]);
    } finally {
      cleanupDir(dir);
    }
  });

  it("S4 압축 시작 전의 reset은 막지 않는다 — 시작·끝 sessionId가 같으면 정상 적용", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: new InMemoryStructuredLogger(),
      compactionManager: managerOf(vi.fn().mockResolvedValue(compacted("새 요약"))),
    });
    await seed(runtime, KEY);
    resetLikeGateway(runtime, KEY);
    await seed(runtime, KEY);

    const res = await runtime.compactSession(normalizeStoreSessionKey(KEY));

    expect(res).toMatchObject({ ok: true, compacted: true, summary: "새 요약" });
    expect(runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))[1]).toMatchObject({ role: "assistant", text: "새 요약" });
  });

  it("S5 폐기 뒤 새 세션의 압축은 정상 동작한다", async () => {
    const pendingResult = deferred<unknown>();
    const compact = vi
      .fn()
      .mockReturnValueOnce(pendingResult.promise)
      .mockResolvedValueOnce(compacted("새 요약"));
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: new InMemoryStructuredLogger(),
      compactionManager: managerOf(compact),
    });
    await seed(runtime, KEY);

    const discarded = runtime.compactSession(normalizeStoreSessionKey(KEY));
    resetLikeGateway(runtime, KEY);
    pendingResult.resolve(compacted("옛 요약"));
    expect((await discarded).ok).toBe(false);

    await seed(runtime, KEY);
    const res = await runtime.compactSession(normalizeStoreSessionKey(KEY));

    expect(res).toMatchObject({ ok: true, compacted: true, summary: "새 요약" });
  });

  it("S6 자동 압축 중 reset이 끼면 compaction 이벤트 없이 run은 정상 완료된다", async () => {
    const logger = new InMemoryStructuredLogger();
    const autoKey = "project:main:auto-clear";
    let runtimeRef: SpongeAgentRuntime | undefined;
    const compact = vi.fn(async () => {
      resetLikeGateway(runtimeRef!, autoKey);
      return compacted("옛 요약");
    });
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger,
      compactionManager: managerOf(compact),
      resolveContextWindow: () => 200_000,
      attemptExecutor: async () => ({
        assistantText: "ok",
        usage: { inputTokens: 1, outputTokens: 1, model: "m1", contextOccupiedTokens: 190_000 },
      }),
    });
    runtimeRef = runtime;
    const streams: string[] = [];
    runtime.onEvent((event) => streams.push(event.stream));

    const { runId } = runtime.run({ sessionKey: autoKey, message: "hi", models: ["m1"] });
    const result = await runtime.wait(runId);

    expect(compact).toHaveBeenCalledOnce();
    expect((result as Record<string, unknown>)["status"]).toBe("complete");
    expect(streams).not.toContain("compaction");
    expect(JSON.stringify(runtime.getSessionTranscript(normalizeStoreSessionKey(autoKey)))).not.toContain("옛 요약");
    const failures = logger
      .snapshot()
      .filter((e) => e.event === "runtime.compactSession" && e["ok"] === false);
    expect(failures).toHaveLength(1);
  });
});

/**
 * fallback 후보 체인 — 모든 실행 경로(CLI·Telegram·cron)가 지나는 지점.
 *
 * 이 확장이 없으면 호출자가 준 모델 1개가 그대로 후보가 되고
 * `maxAttempts = models.length = 1`이 되어 두 번째 시도에 도달할 수 없다.
 * 즉 provider가 죽어도 fallback 없이 run이 실패한다 — 실제로 그 상태였다.
 */
describe("SpongeAgentRuntime — fallback 후보 체인", () => {
  function makeRuntime(available: string[]) {
    return new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      listModelProfileIds: async () => available,
    });
  }

  it("모델 하나만 받아도 카탈로그로 후보를 넓혀 재시도한다", async () => {
    const tried: string[] = [];
    const runtime = makeRuntime(["a", "b", "c"]);

    const { runId } = runtime.run({
      sessionKey: "project:main:chain",
      message: "hi",
      models: ["a"],
      async runAttempt(input: { model: string }) {
        tried.push(input.model);
        if (tried.length === 1) throw new Error("primary down");
        return { assistantText: "ok" };
      },
    });

    const finished = await runtime.wait(runId);
    expect((finished as Record<string, unknown>)["status"]).toBe("complete");
    // 첫 후보 실패 → 다음 후보로 넘어가 성공했다
    expect(tried.length).toBeGreaterThan(1);
    expect((finished as Record<string, unknown>)["attempts"]).toBe(2);
  });

  it("카탈로그 주입이 없으면 후보는 1개 — fallback 불가 (수정 전 동작)", async () => {
    const tried: string[] = [];
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });

    const { runId } = runtime.run({
      sessionKey: "project:main:nochain",
      message: "hi",
      models: ["a"],
      async runAttempt(input: { model: string }) {
        tried.push(input.model);
        throw new Error("down");
      },
    });

    const finished = await runtime.wait(runId);
    expect((finished as Record<string, unknown>)["status"]).toBe("error");
    expect(tried).toEqual(["a"]);
  });

  it("호출자가 후보를 여러 개 지정했으면 손대지 않는다", async () => {
    const tried: string[] = [];
    const runtime = makeRuntime(["x", "y", "z"]);

    const { runId } = runtime.run({
      sessionKey: "project:main:explicit",
      message: "hi",
      models: ["p", "q"],
      async runAttempt(input: { model: string }) {
        tried.push(input.model);
        throw new Error("down");
      },
    });

    await runtime.wait(runId);
    expect(tried).toEqual(["p", "q"]);
  });

  it("클라이언트가 모델을 지정하지 않으면 'default' sentinel이 아니라 실제 후보로 넘어간다", async () => {
    // 회귀 방어: "default"는 ProviderRouter의 provider 라우팅 sentinel일 뿐 실제 모델명이
    // 아니다. 과거엔 이 값이 그대로 후보로 흘러가 provider executor에 무효한 모델명으로
    // 전달됐다 (예: claude CLI에 `--model default`).
    const tried: string[] = [];
    const runtime = makeRuntime(["a", "b"]);

    const { runId } = runtime.run({
      sessionKey: "project:main:nomodel",
      message: "hi",
      async runAttempt(input: { model: string }) {
        tried.push(input.model);
        return { assistantText: "ok" };
      },
    });

    await runtime.wait(runId);
    expect(tried).toEqual(["a"]);
    expect(tried).not.toContain("default");
  });

  it("카탈로그 조회가 실패해도 run을 막지 않는다", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      listModelProfileIds: async () => { throw new Error("catalog down"); },
    });

    const { runId } = runtime.run({
      sessionKey: "project:main:catalogfail",
      message: "hi",
      models: ["a"],
      async runAttempt() {
        return { assistantText: "ok" };
      },
    });

    const finished = await runtime.wait(runId);
    expect((finished as Record<string, unknown>)["status"]).toBe("complete");
  });

  it("★ default 세션은 resolveDefaultModelId가 준 실제 모델을 후보 head + attempt 1로 고정한다", async () => {
    const store = makeProfileStoreMock();
    const tried: string[] = [];
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      profileStore: store,
      // 4개 등록 — my(default)가 자주 쓰여 LRU상 맨 뒤라 top-3 밖으로 빠질 수 있던 상황.
      listModelProfileIds: async () => ["mx", "my", "mz", "mw"],
      resolveDefaultModelId: async () => "my",
    });

    const { runId } = runtime.run({
      sessionKey: "project:main:defsession",
      message: "hi",
      // models 미지정 → "default" sentinel
      async runAttempt(input: { model: string }) {
        tried.push(input.model);
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);

    // resolveCandidates가 my를 head로 → 후보 체인 [my, ...] (top-3 생존)
    expect(store.sortCalls[0]![0]).toBe("my");
    // config preferred는 head지만 pinDuringCooldown:false (cooldown이면 양보)
    expect(store.preferredCalls[0]).toBe("my");
    expect(store.optsCalls[0]).toEqual({ pinDuringCooldown: false });
    expect(tried[0]).toBe("my");
  });

  it("★ explicit(/model) 선택은 pinDuringCooldown 없이(기본 true) — #169 경로 유지", async () => {
    const store = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      profileStore: store,
      listModelProfileIds: async () => ["mx", "my"],
      resolveDefaultModelId: async () => "my",
    });

    const { runId } = runtime.run({
      sessionKey: "project:main:explicitsel",
      message: "hi",
      models: ["mx"], // 명시 선택
      async runAttempt() {
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);

    expect(store.preferredCalls[0]).toBe("mx");
    expect(store.optsCalls[0]).toBeUndefined(); // 기본 pinDuringCooldown:true
  });

  it("resolveDefaultModelId 미주입 → 기존 동작 (preferred undefined)", async () => {
    const store = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      profileStore: store,
      listModelProfileIds: async () => ["mx", "my"],
    });

    const { runId } = runtime.run({
      sessionKey: "project:main:nodefault",
      message: "hi",
      async runAttempt() {
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);

    expect(store.preferredCalls[0]).toBeUndefined();
    expect(store.optsCalls[0]).toBeUndefined();
  });

  it("resolveDefaultModelId가 throw해도 run을 막지 않는다", async () => {
    const store = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      profileStore: store,
      listModelProfileIds: async () => ["mx", "my"],
      resolveDefaultModelId: async () => {
        throw new Error("profiles fetch down");
      },
    });

    const { runId } = runtime.run({
      sessionKey: "project:main:defthrow",
      message: "hi",
      async runAttempt() {
        return { assistantText: "ok" };
      },
    });
    const finished = await runtime.wait(runId);
    expect((finished as Record<string, unknown>)["status"]).toBe("complete");
    expect(store.preferredCalls[0]).toBeUndefined(); // configPreferred 미해석 → 폴백
  });

  it("T-341 주입한 fallbacks 가 목록 나머지보다 먼저 시도된다", async () => {
    const tried: string[] = [];
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      listModelProfileIds: async () => ["a", "b", "c", "d"],
      listFallbackProfileIds: async () => ["c"],
    });
    const { runId } = runtime.run({
      sessionKey: "project:main:fallbacks",
      message: "hi",
      models: ["a"],
      async runAttempt(input: { model: string }) {
        tried.push(input.model);
        throw new Error("down");
      },
    });
    await runtime.wait(runId);
    expect(tried).toEqual(["a", "c", "b"]);
  });

  it("T-341 fallbacks 조회가 실패해도 run 을 막지 않는다(요청 모델만으로 진행)", async () => {
    const tried: string[] = [];
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      listModelProfileIds: async () => ["a", "b"],
      listFallbackProfileIds: async () => { throw new Error("fallbacks down"); },
    });
    const { runId } = runtime.run({
      sessionKey: "project:main:fallbacksfail",
      message: "hi",
      models: ["a"],
      async runAttempt(input: { model: string }) {
        tried.push(input.model);
        return { assistantText: "ok" };
      },
    });
    const finished = await runtime.wait(runId);
    expect((finished as Record<string, unknown>)["status"]).toBe("complete");
    expect(tried).toEqual(["a"]);
  });

  it("T-341 쿨다운 재정렬은 그대로 — 고른 모델 뒤 후보는 sortByAvailability 가 받은 체인 순", async () => {
    const store = makeProfileStoreMock();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      profileStore: store,
      listModelProfileIds: async () => ["a", "b", "c", "d"],
      listFallbackProfileIds: async () => ["d"],
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });
    const { runId } = runtime.run({ message: "hi", models: ["a"] });
    await runtime.wait(runId);
    expect(store.preferredCalls[0]).toBe("a");
    expect(store.sortCalls[0]).toEqual(["a", "d", "b"]);
  });
});

describe("SpongeAgentRuntime — TranscriptWriter 연동", () => {
  function makeSpyWriter(): TranscriptWriter & { calls: Array<{ sessionId: string; entry: TranscriptEntry }> } {
    const calls: Array<{ sessionId: string; entry: TranscriptEntry }> = [];
    return {
      calls,
      append(_sessionKey: string, sessionId: string, entry: TranscriptEntry) {
        calls.push({ sessionId, entry });
      },
      appendDebugPrompt() {},
      load() {
        return { entries: [], newerLines: 0 };
      },
      async loadAll() {
        return [];
      },
      resolvePath(_sessionKey: string, sessionId: string) {
        return `/tmp/${sessionId}.jsonl`;
      },
    };
  }

  it("정상 run 진행 시 user/assistant 엔트리가 writer로 전달된다 (CP-1)", async () => {
    const transcriptWriter = makeSpyWriter();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, transcriptWriter });

    const { runId } = runtime.run({
      sessionKey: "project:main:writer-basic",
      message: "hi",
      async runAttempt() {
        return { assistantText: "hello" };
      },
    });
    await runtime.wait(runId);

    const roles = transcriptWriter.calls.map((c) => c.entry.role);
    expect(roles).toContain("user");
    expect(roles).toContain("assistant");
  });

  it("appendAssistantMessage/appendUserMessage(게이트웨이 주입)도 writer로 전달된다 (CP-3, WARN-02)", async () => {
    const transcriptWriter = makeSpyWriter();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, transcriptWriter });

    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:inject"), "user injected");
    await runtime.appendAssistantMessage(normalizeStoreSessionKey("project:cli:inject"), "assistant injected");

    expect(transcriptWriter.calls).toHaveLength(2);
    expect(transcriptWriter.calls[0]?.entry).toMatchObject({ role: "user", text: "user injected" });
    expect(transcriptWriter.calls[1]?.entry).toMatchObject({ role: "assistant", text: "assistant injected" });
  });

  it("compactSession의 새 세션 seed 2건도 writer로 전달된다 (CP-3, WARN-02)", async () => {
    const transcriptWriter = makeSpyWriter();
    const compactionManager = {
      compact: vi.fn().mockResolvedValue({
        ok: true,
        compacted: true,
        tokensBefore: 100,
        tokensAfter: 10,
        entriesRemoved: 1,
        compactionCount: 1,
        summary: "요약본",
      }),
    } as unknown as CompactionManager;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, compactionManager, transcriptWriter });

    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:seed-src"), "안녕");
    transcriptWriter.calls.length = 0; // seed 검증만 남기고 위 주입 호출은 제외

    const res = await runtime.compactSession(normalizeStoreSessionKey("project:cli:seed-src"));

    expect(res.ok).toBe(true);
    expect(transcriptWriter.calls.length).toBeGreaterThanOrEqual(2);
    expect(transcriptWriter.calls.some((c) => c.entry.role === "user")).toBe(true);
    expect(transcriptWriter.calls.some((c) => c.entry.role === "assistant" && c.entry.text === "요약본")).toBe(true);
  });

  it("compactSession 호출 시 compactionManager.compact가 sessionId와 entries로 호출된다 (CP-2)", async () => {
    const transcriptWriter = makeSpyWriter();
    const compact = vi.fn().mockResolvedValue({
      ok: true,
      compacted: true,
      tokensBefore: 100,
      tokensAfter: 10,
      entriesRemoved: 1,
      compactionCount: 1,
      summary: "요약",
    });
    const compactionManager = {
      compact,
    } as unknown as CompactionManager;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, compactionManager, transcriptWriter });

    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:cp2"), "안녕");
    const session = runtime.getSession(normalizeStoreSessionKey("project:cli:cp2"));
    await runtime.compactSession(normalizeStoreSessionKey("project:cli:cp2"));

    expect(compact).toHaveBeenCalledOnce();
    // 디스크 경로는 더 이상 넘기지 않는다 — 압축은 in-memory 전용이고
    // jsonl은 appendTranscript choke point만 건드린다 (D3).
    const [sessionArg, entriesArg] = compact.mock.calls[0] as [{ sessionId: string; sessionKey: string }, unknown[]];
    expect(sessionArg.sessionId).toBe(session?.sessionId);
    expect(Array.isArray(entriesArg)).toBe(true);
  });

  function makeDebugSpyWriter(): TranscriptWriter & { debug: DebugPromptPayload[] } {
    const debug: DebugPromptPayload[] = [];
    return {
      debug,
      append() {},
      appendDebugPrompt(_sessionKey: string, _sessionId: string, payload: DebugPromptPayload) {
        debug.push(payload);
      },
      load() {
        return { entries: [], newerLines: 0 };
      },
      async loadAll() {
        return [];
      },
      resolvePath(_sessionKey: string, sessionId: string) {
        return `/tmp/${sessionId}.jsonl`;
      },
    };
  }

  it("T-1150: 프로바이더가 보낸 것을 알리지 않으면 debug_prompt 는 남지 않는다 — 조립 전 이른 기록 없음", async () => {
    const transcriptWriter = makeDebugSpyWriter();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, transcriptWriter });

    const { runId } = runtime.run({
      sessionKey: "project:main:debug-none",
      message: "hi",
      async runAttempt() {
        return { assistantText: "hello" };
      },
    });
    await runtime.wait(runId);

    expect(transcriptWriter.debug).toEqual([]);
  });

  it("T-1150: 프로바이더가 알린 sent 가 그대로 debug_prompt 로 이어진다", async () => {
    const transcriptWriter = makeDebugSpyWriter();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, transcriptWriter });
    const sent = { kind: "messages", system: ["STABLE", "VARIABLE"], messages: [{ role: "user", content: "hi" }] } as const;

    const { runId } = runtime.run({
      sessionKey: "project:main:debug-one",
      message: "hi",
      async runAttempt({ onPromptSent }) {
        onPromptSent?.(sent);
        return { assistantText: "hello" };
      },
    });
    await runtime.wait(runId);

    expect(transcriptWriter.debug).toHaveLength(1);
    expect(transcriptWriter.debug[0]).toMatchObject({ runId, attempt: 1, sent });
  });

  it("T-1150: failover 로 시도가 둘이면 줄도 둘 — attempt 번호와 모델이 시도마다 맞고 runId 는 같다", async () => {
    const transcriptWriter = makeDebugSpyWriter();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, transcriptWriter });

    const { runId } = runtime.run({
      sessionKey: "project:main:debug-failover",
      message: "원래 요청",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      async runAttempt({ model, turn, onPromptSent }) {
        onPromptSent?.({ kind: "prompt", systemPrompt: undefined, prompt: `Human: ${turn}` });
        if (model === "model-a") throw new Error("provider overloaded");
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);

    expect(transcriptWriter.debug.map((d) => [d.attempt, d.model, d.runId])).toEqual([
      [1, "model-a", runId],
      [2, "model-b", runId],
    ]);
  });

  it("writer가 없으면 NoopTranscriptWriter로 기본 동작 — 기존 흐름 회귀 없음", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
    const { runId } = runtime.run({
      sessionKey: "project:main:writer-default",
      message: "hi",
      async runAttempt() {
        return { assistantText: "ok" };
      },
    });
    const finished = await runtime.wait(runId);
    expect((finished as Record<string, unknown>)["status"]).toBe("complete");
  });
});

/**
 * 자동 압축 (D2) — 컨텍스트 점유가 80%를 넘으면 run 종료 직전에 압축한다.
 *
 * 호출 지점이 곧 설계다: assistant 응답은 이미 스트리밍됐고(사용자 무지연),
 * CommandLane은 아직 쥐고 있고(경쟁 불가), run.completed는 아직 안 났다
 * (gateway가 unregisterRun 하기 전이라 알림이 broadcast로 새지 않는다).
 */
describe("SpongeAgentRuntime — 자동 압축 (D2)", () => {
  const WINDOW = 200_000;

  function makeAutoCompactRuntime(options: {
    occupied: number;
    summary?: string;
    compactImpl?: () => Promise<unknown>;
  }) {
    const compact = vi.fn(
      options.compactImpl ??
        (async () => ({
          ok: true,
          compacted: true,
          entries: [{ role: "assistant", content: options.summary ?? "요약본" }],
          tokensBefore: 100,
          tokensAfter: 10,
          entriesRemoved: 1,
          compactionCount: 1,
          summary: options.summary ?? "요약본",
        })),
    );
    const compactionManager = {
      compact,
      runWithCompaction: async <T>(
        _sessionId: string,
        _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
      ): Promise<T> => run([]),
    } as unknown as CompactionManager;

    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      compactionManager,
      resolveContextWindow: () => WINDOW,
      attemptExecutor: async () => ({
        assistantText: "ok",
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          model: "m1",
          contextOccupiedTokens: options.occupied,
        },
      }),
    });
    return { runtime, compact };
  }

  it("TC-5.5: 점유율이 임계 미만이면 압축하지 않는다", async () => {
    const { runtime, compact } = makeAutoCompactRuntime({ occupied: WINDOW * 0.5 });
    const { runId } = runtime.run({ message: "hi", models: ["m1"] });
    await runtime.wait(runId);
    expect(compact).not.toHaveBeenCalled();
  });

  it("TC-5.6: 점유율이 임계를 넘으면 trigger:auto로 압축한다", async () => {
    const { runtime, compact } = makeAutoCompactRuntime({ occupied: WINDOW * 0.9 });
    const { runId } = runtime.run({ message: "hi", models: ["m1"] });
    await runtime.wait(runId);

    expect(compact).toHaveBeenCalledOnce();
    // The trigger no longer reaches the manager (it never read it); the runtime still records it.
    const logged = testLogger.snapshot().filter((e) => e.event === "runtime.compactSession");
    expect(logged.at(-1)).toMatchObject({ trigger: "auto" });
  });

  it("TC-5.7 (AC-7): 압축이 throw해도 run은 정상 완료된다", async () => {
    const { runtime } = makeAutoCompactRuntime({
      occupied: WINDOW * 0.9,
      compactImpl: async () => {
        throw new Error("summarisation exploded");
      },
    });
    const { runId } = runtime.run({ message: "hi", models: ["m1"] });
    const result = await runtime.wait(runId);

    expect((result as Record<string, unknown>)["status"]).toBe("complete");
  });

  it("창 크기를 모르면(주입 없음) 압축하지 않는다", async () => {
    const compact = vi.fn();
    const compactionManager = {
      compact,
      runWithCompaction: async <T>(
        _sessionId: string,
        _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
      ): Promise<T> => run([]),
    } as unknown as CompactionManager;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      compactionManager,
      // resolveContextWindow 미주입 — 분모를 모르므로 발화하면 안 된다
      attemptExecutor: async () => ({
        assistantText: "ok",
        usage: { inputTokens: 1, outputTokens: 1, model: "m1", contextOccupiedTokens: 999_999 },
      }),
    });

    const { runId } = runtime.run({ message: "hi", models: ["m1"] });
    await runtime.wait(runId);
    expect(compact).not.toHaveBeenCalled();
  });

  it("TC-5.8: compactionManager가 없으면 조용히 건너뛰고 run은 정상", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      resolveContextWindow: () => WINDOW,
      attemptExecutor: async () => ({
        assistantText: "ok",
        usage: { inputTokens: 1, outputTokens: 1, model: "m1", contextOccupiedTokens: WINDOW },
      }),
    });
    const { runId } = runtime.run({ message: "hi", models: ["m1"] });
    const result = await runtime.wait(runId);
    expect((result as Record<string, unknown>)["status"]).toBe("complete");
  });

  // TC-5.9 (AC-8) — gateway는 run.completed를 받으면 unregisterRun 한다.
  // 그 뒤에 emit하면 runId 매핑이 없어 전 연결 broadcast로 폴백한다.
  it("TC-5.9: compaction 이벤트가 run.completed보다 먼저 방출된다", async () => {
    const { runtime } = makeAutoCompactRuntime({ occupied: WINDOW * 0.9 });
    const streams: string[] = [];
    runtime.onEvent((event) => streams.push(event.stream));

    const { runId } = runtime.run({ message: "hi", models: ["m1"] });
    await runtime.wait(runId);

    const compactionAt = streams.indexOf("compaction");
    const completedAt = streams.indexOf("run.completed");
    expect(compactionAt).toBeGreaterThanOrEqual(0);
    expect(completedAt).toBeGreaterThanOrEqual(0);
    expect(compactionAt).toBeLessThan(completedAt);
  });

  // TC-5.10 (AC-9) — 자동 압축은 lane 임계구역 안에서 돈다. 압축 중 도착한
  // 메시지는 lane이 큐잉하므로 같은 세션의 동시 실행이 생기지 않는다.
  it("TC-5.10: 압축 중 도착한 같은 세션 메시지는 큐잉된다", async () => {
    const order: string[] = [];
    let releaseCompaction: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseCompaction = resolve;
    });

    const compactionManager = {
      compact: vi.fn(async () => {
        order.push("compact:start");
        await gate;
        order.push("compact:end");
        return {
          ok: true,
          compacted: true,
          entries: [{ role: "assistant", content: "요약본" }],
          tokensBefore: 100,
          tokensAfter: 10,
          entriesRemoved: 1,
          compactionCount: 1,
          summary: "요약본",
        };
      }),
      runWithCompaction: async <T>(
        _sessionId: string,
        _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
      ): Promise<T> => run([]),
    } as unknown as CompactionManager;

    let runCount = 0;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      compactionManager,
      resolveContextWindow: () => WINDOW,
      attemptExecutor: async () => {
        runCount += 1;
        order.push(`run:${runCount}`);
        return {
          assistantText: "ok",
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            model: "m1",
            // 첫 run만 임계를 넘겨 압축을 유발한다
            contextOccupiedTokens: runCount === 1 ? WINDOW * 0.9 : 1,
          },
        };
      },
    });

    const first = runtime.run({ message: "one", sessionKey: "project:cli:lane", models: ["m1"] });
    // 첫 run의 압축이 시작될 때까지 기다린 뒤 두 번째 메시지를 넣는다
    await vi.waitFor(() => expect(order).toContain("compact:start"));
    const second = runtime.run({ message: "two", sessionKey: "project:cli:lane", models: ["m1"] });

    // 압축이 진행 중인 동안 두 번째 run이 실행되면 안 된다
    expect(order).not.toContain("run:2");

    releaseCompaction?.();
    await runtime.wait(first.runId);
    await runtime.wait(second.runId);

    expect(order.indexOf("compact:end")).toBeLessThan(order.indexOf("run:2"));
  });
});

/**
 * D3 (G4/AC-10) — 압축은 in-memory 컨텍스트만 교체하고 디스크 jsonl은 건드리지
 * 않는다. `clearSessionTranscript`는 메모리만 비우고 `appendTranscript`는 메모리와
 * 파일 양쪽에 쓰므로, 그 조합이 그대로 "메모리는 교체·디스크는 append"가 된다.
 * 요약 pair가 jsonl에서 압축 경계 마커 역할을 한다.
 */
describe("SpongeAgentRuntime — 압축 후 jsonl 보존 (D3)", () => {
  it("AC-10: 압축해도 과거 줄이 파일에 그대로 남고 요약 pair가 뒤에 붙는다", async () => {
    const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-compact-jsonl-"));
    const writer = new JsonlTranscriptWriter({
      dataDir: sessionsDir,
      logger: new InMemoryStructuredLogger(),
      debugEnabled: false,
    });
    const compactionManager = {
      compact: vi.fn().mockResolvedValue({
        ok: true,
        compacted: true,
        entries: [{ role: "assistant", content: "요약본" }],
        tokensBefore: 100,
        tokensAfter: 10,
        entriesRemoved: 1,
        compactionCount: 1,
        summary: "요약본",
      }),
    } as unknown as CompactionManager;

    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: testLogger,
      compactionManager,
      transcriptWriter: writer,
    });

    await runtime.appendUserMessage(normalizeStoreSessionKey("project:cli:jsonl"), "첫 질문");
    await runtime.appendAssistantMessage(normalizeStoreSessionKey("project:cli:jsonl"), "첫 답변");
    const sessionId = runtime.getSession(normalizeStoreSessionKey("project:cli:jsonl"))!.sessionId;

    await runtime.compactSession(normalizeStoreSessionKey("project:cli:jsonl"));
    // writer는 fire-and-forget 체인이라 정착을 기다린다 — 고정 시간이 아니라 체인 자체를 기다린다(부하에서도 결정적)
    await flushTranscriptWriter(writer);

    const filePath = writer.resolvePath("project:cli:jsonl", sessionId);
    const lines = fs
      .readFileSync(filePath, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { role?: string; text?: string });

    // 압축 전 대화가 삭제되지 않았다
    expect(lines.some((l) => l.text === "첫 질문")).toBe(true);
    expect(lines.some((l) => l.text === "첫 답변")).toBe(true);
    // 요약 pair가 뒤에 append됐다 — 이것이 압축 경계 마커다
    expect(lines.some((l) => l.role === "assistant" && l.text === "요약본")).toBe(true);
    expect(lines).toHaveLength(4);

    // in-memory는 요약 pair로 교체됐다 (디스크와 다른 수명주기)
    expect(runtime.getSessionTranscript(normalizeStoreSessionKey("project:cli:jsonl"))).toHaveLength(2);
    cleanupDir(sessionsDir);
  });
});

// 2026-10-13 — 런타임이 사용자에게 직접 하는 말은 언어 설정을 따른다 (design §5 N-41·N-42·N-43).
describe("런타임 알림의 언어", () => {
  const HANGUL = /[가-힣]/;

  it("P-2 도구가 알림에 실은 options 는 notice 이벤트에 그대로 실리고, 그 도구의 tool.done 보다 먼저 나간다", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
    const eventsOf = watchEvents(runtime);
    const { runId } = runtime.run({
      sessionKey: "project:main:notice-options",
      message: "schedule it",
      models: ["model-a"],
      async runAttempt({ onToolCall, onNotice, onToolResult }) {
        onToolCall?.("t1", "cron_create", {});
        onNotice?.("k", "m", { toolResultText: "X\nY", severity: "info" });
        onToolResult?.("t1", "✅\nX\nY", false);
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);
    const events = eventsOf(runId);
    const notice = events.findIndex((e) => e.stream === "notice");
    const done = events.findIndex((e) => e.stream === "tool.done");
    expect(events[notice]!.data).toEqual({ kind: "k", message: "m", toolResultText: "X\nY", severity: "info" });
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(done);
  });

  it("P-3 failover 알림은 kind·message 둘만 싣는다 — 색과 대응 줄을 지정하지 않는다", async () => {
    const [event] = await failover("ko");
    expect(Object.keys(event!.data as Record<string, unknown>).sort()).toEqual(["kind", "message"]);
  });

  async function failover(locale: "ko" | "en") {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale, logger: testLogger });
    const eventsOf = watchEvents(runtime);
    const { runId } = runtime.run({
      sessionKey: `project:main:failover-${locale}`,
      message: "fallback test",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      async runAttempt({ model }) {
        if (model === "model-a") throw Object.assign(new Error("slow down"), { status: 429 });
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);
    return eventsOf(runId).filter((e) => e.stream === "notice");
  }

  it("N-41 failover 알림 — 영어는 한글 없이 모델과 사유 코드를 그대로 싣고, 이벤트의 모양은 한국어와 같다", async () => {
    const ko = await failover("ko");
    const en = await failover("en");
    expect(en).toHaveLength(1);
    expect(ko).toHaveLength(1);
    const data = (event: (typeof en)[number]) => event.data as Record<string, unknown>;
    expect(Object.keys(data(en[0]!)).sort()).toEqual(Object.keys(data(ko[0]!)).sort());
    expect(data(en[0]!)["kind"]).toBe("failover");
    expect(data(en[0]!)["message"]).not.toMatch(HANGUL);
    expect(data(en[0]!)["message"]).toContain("model-a");
    // 사유 코드는 번역하지 않는다 — 한국어 문장에 든 코드가 영어 문장에도 같은 글자로 있다.
    const reason = /실패\((.+?)\)/.exec(String(data(ko[0]!)["message"]))?.[1];
    expect(reason).toBeTruthy();
    expect(data(en[0]!)["message"]).toContain(`(${reason!})`);
    expect(data(ko[0]!)["message"]).toMatch(/^model-a 실패\(.+\) → 다음 후보로$/);
  });

  it("N-42 모든 후보 실패 — 영어 오류 문장에 한글이 없고 후보 수와 두 모델 이름이 있다", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "en", logger: testLogger });
    const { runId } = runtime.run({
      sessionKey: "project:main:exhausted-en",
      message: "all fail",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      async runAttempt({ model }) {
        throw new Error(`${model} down`);
      },
    });
    const finished = (await runtime.wait(runId)) as Record<string, unknown>;
    expect(finished["status"]).toBe("error");
    const err = String(finished["error"]);
    expect(err).not.toMatch(HANGUL);
    expect(err).toContain("All 2 candidates failed");
    expect(err.indexOf("model-a")).toBeGreaterThan(-1);
    expect(err.indexOf("model-a")).toBeLessThan(err.lastIndexOf("model-b"));
  });

  it("N-43 압축하지 못한 사유(대화 없음·압축 미구성)는 언어를 따른다", async () => {
    const manager = { compact: async () => ({ ok: true, compacted: false, reason: "below threshold" }) } as never;
    const ko = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger, compactionManager: manager });
    const en = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "en", logger: testLogger, compactionManager: manager });
    const koEmpty = await ko.compactSession(normalizeStoreSessionKey("project:cli:empty"));
    const enEmpty = await en.compactSession(normalizeStoreSessionKey("project:cli:empty"));
    expect(koEmpty).toEqual({ ok: true, compacted: false, reason: "압축할 대화가 아직 없습니다" });
    expect(enEmpty).toMatchObject({ ok: true, compacted: false });
    const reasonOf = (outcome: unknown): string => String((outcome as { reason?: string }).reason);
    expect(reasonOf(enEmpty)).not.toMatch(HANGUL);
    expect(reasonOf(enEmpty)).not.toBe(reasonOf(koEmpty));

    // T-1393 — 압축이 구성되지 않은 사유도 문구 카탈로그에서 골라 언어를 따른다.
    const bare = (locale: "ko" | "en") => new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale, logger: testLogger }).compactSession(normalizeStoreSessionKey("project:cli:x"));
    expect(await bare("ko")).toEqual({ ok: false, reason: "압축 기능이 설정되어 있지 않습니다" });
    expect(await bare("en")).toEqual({ ok: false, reason: "Compaction is not configured" });
  });
});

// T-006 — `/clear`·삭제로 끝난 세션의 run 은 새 세션에 아무것도 쓰지 않는다.
describe("SpongeAgentRuntime — T-006 리셋 뒤의 run", () => {
  /**
   * `/clear` as the Gateway does it (`sessions.reset`, T-942 D11): every run this seat started is aborted —
   * the queued ones too — and the seat gets a new conversation. A run writes only into the conversation it
   * was accepted for, so nothing reaches the new one.
   */
  async function clearLikeGateway(runtime: SpongeAgentRuntime, store: InMemorySessionStore, key: string): Promise<void> {
    for (const runId of runtime.runStore.getActiveRunIdsForSession(normalizeStoreSessionKey(key))) {
      runtime.abort(runId, { reason: "session-reset" });
    }
    await store.resetSession(key);
  }
  const KEY = "project:main:t006";
  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  }

  it("T-006 리셋 전에 줄 선 run 은 리셋 뒤 쓰기 없이 중단된다 — 시작도 하지 않는다", async () => {
    const store = new InMemorySessionStore();
    const runtime = new SpongeAgentRuntime({ locale: "ko", logger: testLogger, sessionStore: store });
    const g = gate();
    const second = vi.fn(async () => ({ assistantText: "B" }));
    const a = runtime.run({ sessionKey: KEY, message: "A", models: ["m"], async runAttempt() { await g.opened; return { assistantText: "A" }; } });
    const b = runtime.run({ sessionKey: KEY, message: "B", models: ["m"], runAttempt: second });
    await new Promise((r) => setTimeout(r, 5));
    await clearLikeGateway(runtime, store, KEY);
    g.open();
    await runtime.wait(a.runId);
    const finishedB = (await runtime.wait(b.runId)) as Record<string, unknown>;
    expect(finishedB["status"]).toBe("aborted");
    expect(second).not.toHaveBeenCalled();
    expect(runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual([]);
    expect(runtime.getSession(normalizeStoreSessionKey(KEY))?.usage.completedRuns).toBe(0);
  });

  it("T-006 리셋이 없으면 줄 선 run 은 정상 실행된다", async () => {
    const runtime = new SpongeAgentRuntime({ locale: "ko", logger: testLogger, sessionStore: new InMemorySessionStore() });
    const g = gate();
    const a = runtime.run({ sessionKey: KEY, message: "A", models: ["m"], async runAttempt() { await g.opened; return { assistantText: "A" }; } });
    const b = runtime.run({ sessionKey: KEY, message: "B", models: ["m"], async runAttempt() { return { assistantText: "B" }; } });
    g.open();
    await runtime.wait(a.runId);
    expect(((await runtime.wait(b.runId)) as Record<string, unknown>)["status"]).toBe("complete");
    expect(runtime.getSessionTranscript(normalizeStoreSessionKey(KEY)).some((e) => (e as { text?: string }).text === "B")).toBe(true);
  });

  it("CT-19 (T-141): provider 가 보고한 캐시 토큰이 세션 캐시 누계에 쌓이고 입력 누계는 캐시를 더하지 않는다", async () => {
    const runtime = new SpongeAgentRuntime({ locale: "ko", logger: testLogger, sessionStore: new InMemorySessionStore() });
    const { runId } = runtime.run({
      sessionKey: KEY,
      message: "m",
      models: ["m"],
      async runAttempt() {
        return {
          assistantText: "ok",
          usage: { inputTokens: 5, outputTokens: 7, model: "m", cacheReadTokens: 300, cacheWriteTokens: 50 },
        };
      },
    });
    await runtime.wait(runId);
    await new Promise((r) => setTimeout(r, 5));
    expect(runtime.getSession(normalizeStoreSessionKey(KEY))?.usage).toMatchObject({
      totalInputTokens: 5,
      totalOutputTokens: 7,
      totalCacheReadTokens: 300,
      totalCacheWriteTokens: 50,
    });
  });

  it("T-006 abort 를 무시하는 도구가 리셋 뒤에 끝나도 새 세션 transcript·카운터는 깨끗하다", async () => {
    const store = new InMemorySessionStore();
    const runtime = new SpongeAgentRuntime({ locale: "ko", logger: testLogger, sessionStore: store });
    const g = gate();
    let attempts = 0;
    const { runId } = runtime.run({
      sessionKey: KEY,
      message: "slow",
      models: ["m"],
      maxAttempts: 3,
      async runAttempt({ onToolCall, onToolResult }) {
        attempts += 1;
        if (attempts === 1) {
          await g.opened; // 중단 신호를 보지 않는다
          onToolCall?.("late-1", "read_file", {});
          onToolResult?.("late-1", "late", false);
          return {};
        }
        return { assistantText: "late answer", usage: { inputTokens: 5, outputTokens: 7 } } as never;
      },
    });
    await new Promise((r) => setTimeout(r, 5));
    await clearLikeGateway(runtime, store, KEY);
    g.open();
    await runtime.wait(runId);
    expect(runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual([]);
    const usage = runtime.getSession(normalizeStoreSessionKey(KEY))?.usage;
    expect(usage?.completedRuns).toBe(0);
    expect(usage?.totalInputTokens).toBe(0);
  });
});

// T-137 R5 — the provider-prefix strip lives in the router (the executor boundary); the runtime keeps the original
// candidate string for the executor input, the model trace and the failure summary.
it("R5 openrouter:… 후보는 runtime 에서 원문 그대로 provider 와 함께 executor 로 가고 trace·실패 요약에도 원문이 남는다", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  const seen: Array<{ provider: string; model: string }> = [];
  const RAW = "openrouter:openai/gpt-4o";

  const ok = runtime.run({
    sessionKey: "project:main:r5-ok",
    message: "hi",
    models: [RAW],
    async runAttempt({ provider, model }) {
      seen.push({ provider, model });
      return { assistantText: "ok" };
    },
  });
  const finished = (await runtime.wait(ok.runId)) as Record<string, unknown>;
  expect(seen).toEqual([{ provider: "openrouter", model: RAW }]);
  expect(finished["modelTrace"]).toEqual([RAW]);
  expect((finished["result"] as Record<string, unknown>)["model"]).toBe(RAW);

  const failed = runtime.run({
    sessionKey: "project:main:r5-fail",
    message: "hi",
    models: [RAW],
    maxAttempts: 1,
    async runAttempt() {
      throw new Error("boom");
    },
  });
  const failure = (await runtime.wait(failed.runId)) as Record<string, unknown>;
  expect(failure["status"]).toMatch(/failed|error/);
  expect(failure["modelTrace"]).toEqual([RAW]);
  expect(JSON.stringify(failure)).not.toContain('"openai/gpt-4o"');
});

// T-218 — run({ projectId, sessionKey }) puts a bare request key under projectId; a project: key keeps its own project.
it("RT-P1 projectId 가 있으면 접두 없는 요청 키는 그 프로젝트 아래, project: 키는 자기 프로젝트에 남는다", async () => {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
  for (const sessionKey of ["tg:1", "main", "project:beta:x"]) {
    const { runId } = runtime.run({
      sessionKey,
      projectId: "alpha",
      message: "hi",
      models: ["m"],
      async runAttempt() {
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);
  }
  expect(runtime.getSession(normalizeStoreSessionKey("project:alpha:tg:1"))).toBeTruthy();
  expect(runtime.getSession(normalizeStoreSessionKey("project:alpha:main"))).toBeTruthy();
  expect(runtime.getSession(normalizeStoreSessionKey("project:beta:x"))).toBeTruthy();
  expect(runtime.getSession(normalizeStoreSessionKey("project:tg_1:alpha"))).toBeFalsy();
  expect(runtime.getSession(normalizeStoreSessionKey("project:daily:alpha"))).toBeFalsy();
});

// ---------------------------------------------------------------------------
// T-542 — overflow 재시도의 요약 호출이 run 중단으로 끊긴다
// ---------------------------------------------------------------------------

describe("SpongeAgentRuntime — 압축 요약이 run 중단을 따른다 (T-542)", () => {
  it("S8: overflow 경로는 run 의 abort signal 을 runWithCompaction 에 건넨다", async () => {
    const received: unknown[] = [];
    const compactionManager = {
      runWithCompaction: async <T>(
        _session: unknown,
        _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
        trigger?: unknown,
        options?: { signal?: AbortSignal },
      ): Promise<T> => {
        received.push(trigger, options?.signal);
        return run([]);
      },
    } as unknown as CompactionManager;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      compactionManager,
      attemptExecutor: async () => ({ assistantText: "ok" }),
    });

    const { runId } = runtime.run({ message: "hi" });
    await runtime.wait(runId);

    expect(received[0]).toBe("overflow");
    expect(received[1]).toBeInstanceOf(AbortSignal);
    expect((received[1] as AbortSignal).aborted).toBe(false);
  });

  it("S7: 요약 중 run 을 중단하면 요약이 끊기고 재시도 없이 aborted 로 끝난다", async () => {
    let runId = "";
    let executorCalls = 0;
    let summaryAborted = false;
    // The real manager with a strategy that only returns once its signal fires — the way the LLM strategy
    // behaves when the run is aborted mid-summary.
    const compactionManager = new CompactionManager({
      strategy: {
        summarise: (_entries, context) =>
          new Promise<ContextEntry[] | null>((resolve) => {
            context.signal?.addEventListener("abort", () => {
              summaryAborted = true;
              resolve(null);
            }, { once: true });
            runtime.abort(runId);
          }),
      },
    });
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      compactionManager,
      attemptExecutor: async () => {
        executorCalls += 1;
        throw new Error("context length exceeded");
      },
    });

    runId = runtime.run({ message: "hi" }).runId;
    const result = await runtime.wait(runId);

    expect(summaryAborted).toBe(true);
    expect((result as Record<string, unknown>)["status"]).toBe("aborted");
    expect(executorCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// T-1423 — the overflow retry hands the attempt's model window to the fallback pruning
// ---------------------------------------------------------------------------

describe("SpongeAgentRuntime — 예비 축소에 넘기는 창 (T-1423)", () => {
  function recordingManager(): { manager: CompactionManager; options: Array<Record<string, unknown>>; compact: ReturnType<typeof vi.fn> } {
    const options: Array<Record<string, unknown>> = [];
    const compact = vi.fn(async () => ({ ok: true, compacted: false, reason: "pruning did not reduce context" }));
    const manager = {
      compact,
      runWithCompaction: async <T>(
        _session: unknown,
        _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
        _trigger: unknown,
        opts: Record<string, unknown> = {},
      ): Promise<T> => {
        options.push(opts);
        return run([]);
      },
    } as unknown as CompactionManager;
    return { manager, options, compact };
  }

  it("폴백 시도마다 그 시도 모델의 창을 넘긴다", async () => {
    const { manager, options } = recordingManager();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      compactionManager: manager,
      resolveContextWindow: (model) => (model === "model-a" ? 8_000 : 128_000),
      attemptExecutor: async (params) => {
        if (params.model === "model-a") throw new Error("provider overloaded");
        return { assistantText: "ok" };
      },
    });

    const { runId } = runtime.run({ message: "hi", models: ["model-a", "model-b"], maxAttempts: 2 });
    const result = await runtime.wait(runId);

    expect((result as Record<string, unknown>)["status"]).toBe("complete");
    expect(options.map((o) => o["contextWindowTokens"])).toEqual([8_000, 128_000]);
  });

  it("창을 모르면 옵션에 창 키를 넣지 않는다 — 주입 없음·undefined 반환 둘 다", async () => {
    for (const resolveContextWindow of [undefined, () => undefined]) {
      const { manager, options } = recordingManager();
      const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
        compactionManager: manager,
        ...(resolveContextWindow !== undefined ? { resolveContextWindow } : {}),
        attemptExecutor: async () => ({ assistantText: "ok" }),
      });
      const { runId } = runtime.run({ message: "hi", models: ["m1"] });
      await runtime.wait(runId);

      expect(options).toHaveLength(1);
      expect("contextWindowTokens" in options[0]!).toBe(false);
      expect(options[0]!["signal"]).toBeInstanceOf(AbortSignal);
    }
  });

  it("수동 /compact 에는 창을 넘기지 않는다 — 예비 축소 결과를 쓰지 않는 경로", async () => {
    const { manager, compact } = recordingManager();
    const key = normalizeStoreSessionKey("project:main:t1423-manual");
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger,
      compactionManager: manager,
      resolveContextWindow: () => 32_000,
    });
    await runtime.appendUserMessage(key, "q");
    await runtime.appendAssistantMessage(key, "a");

    await runtime.compactSession(key);

    expect(compact).toHaveBeenCalledOnce();
    const callOptions = compact.mock.calls[0]?.[2] as Record<string, unknown> | undefined;
    expect(callOptions === undefined || !("contextWindowTokens" in callOptions)).toBe(true);
  });
});

// T-1425 — 수동·자동 압축에서 요약 호출이 실패하면 사유는 "요약 호출 실패(<이유>)" 이고 대화는 그대로다.
describe("SpongeAgentRuntime — 요약 실패 사유 (T-1425)", () => {
  function failingSummaryManager(reason: string): CompactionManager {
    return new CompactionManager({ strategy: { summarise: async () => ({ failed: reason }) } });
  }

  async function seeded(locale: "ko" | "en", compactionManager: CompactionManager, name: string) {
    const logger = new InMemoryStructuredLogger();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale, logger, compactionManager });
    const key = normalizeStoreSessionKey(`project:cli:${name}`);
    await runtime.appendUserMessage(key, "안녕");
    await runtime.appendAssistantMessage(key, "응");
    return { runtime, key, logger };
  }

  it("RT-SF1 실제 CompactionManager 에서 요약이 실패하면 ko 사유에 이유가 실리고 대화는 그대로다", async () => {
    const { runtime, key } = await seeded("ko", failingSummaryManager("rate_limit"), "sf1");
    const before = runtime.getSessionTranscript(key);

    const res = await runtime.compactSession(key);

    expect(res.ok).toBe(false);
    const reason = res.ok === false ? res.reason : "";
    expect(reason).toContain("요약 호출이 실패했습니다");
    expect(reason).toContain("rate_limit");
    expect(reason).not.toContain("줄일 수 있는 내용이 없습니다");
    expect(reason).not.toContain("요약이 비어");
    expect(runtime.getSessionTranscript(key)).toEqual(before);
  });

  it("RT-SF2 en 이면 같은 이유가 영어 문구로 나간다", async () => {
    const ko = await (await seeded("ko", failingSummaryManager("rate_limit"), "sf2ko")).runtime.compactSession(
      normalizeStoreSessionKey("project:cli:sf2ko"),
    );
    const { runtime, key } = await seeded("en", failingSummaryManager("rate_limit"), "sf2en");

    const res = await runtime.compactSession(key);

    const reason = res.ok === false ? res.reason : "";
    expect(reason).toContain("rate_limit");
    expect(reason).not.toMatch(/[가-힣]/);
    expect(reason).not.toBe(ko.ok === false ? ko.reason : "");
  });

  it("RT-SF3·SF5 summaryFailure 는 error 원문이 아니라 문구로 나가고, 옵션에 fail 만 실려 창 키는 없으며 로그에 이유가 남는다", async () => {
    const compact = vi.fn(async () => ({ ok: false, error: "summary failed: timeout", summaryFailure: "timeout" }));
    const manager = { compact } as unknown as CompactionManager;
    const { runtime, key, logger } = await seeded("ko", manager, "sf3");

    const res = await runtime.compactSession(key);

    expect(res).toEqual({ ok: false, reason: "요약 호출이 실패했습니다(timeout) — 기존 대화를 그대로 두었습니다" });
    const callOptions = compact.mock.calls[0]?.[2 as never] as Record<string, unknown> | undefined;
    expect(callOptions).toEqual({ onSummaryFailure: "fail" });
    expect(callOptions).not.toHaveProperty("contextWindowTokens");
    const logged = logger.snapshot().filter((e) => e.event === "runtime.compactSession");
    expect(logged.at(-1)).toMatchObject({
      trigger: "manual",
      ok: false,
      reason: "summary failed: timeout",
      summaryFailure: "timeout",
    });
  });

  it("RT-SF4 자동 압축에서 요약이 실패하면 run 은 완료되고 compaction 이벤트·요약 seed 가 없으며 로그에 같은 이유가 남는다", async () => {
    const compact = vi.fn(async () => ({ ok: false, error: "summary failed: timeout", summaryFailure: "timeout" }));
    const manager = {
      compact,
      runWithCompaction: async <T>(
        _session: unknown,
        _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
      ): Promise<T> => run([]),
    } as unknown as CompactionManager;
    const logger = new InMemoryStructuredLogger();
    const runtime = new SpongeAgentRuntime({
      sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger,
      compactionManager: manager,
      resolveContextWindow: () => 200_000,
      attemptExecutor: async () => ({
        assistantText: "ok",
        usage: { inputTokens: 1, outputTokens: 1, model: "m1", contextOccupiedTokens: 180_000 },
      }),
    });
    const events = watchEvents(runtime);
    const key = normalizeStoreSessionKey("project:main:sf4");

    const { runId } = runtime.run({ message: "hi", models: ["m1"], sessionKey: key });
    const result = await runtime.wait(runId);

    expect((result as Record<string, unknown>)["status"]).toBe("complete");
    expect(compact).toHaveBeenCalledOnce();
    expect(compact.mock.calls[0]?.[2 as never]).toEqual({ onSummaryFailure: "fail" });
    expect(events(runId).some((e) => e.stream === "compaction")).toBe(false);
    expect(runtime.getSessionTranscript(key).some((e) => "text" in e && e.text === COMPACTION_SEED_USER_TEXT)).toBe(false);
    const logged = logger.snapshot().filter((e) => e.event === "runtime.compactSession");
    expect(logged.at(-1)).toMatchObject({ trigger: "auto", ok: false, reason: "summary failed: timeout", summaryFailure: "timeout" });
  });
});

/**
 * T-1437 — a failed auto-compaction is told to the user as a `compaction.failed` notice, worded like a failed
 * manual `/compact`, before the run completes; "not needed" and success stay as they were.
 */
describe("SpongeAgentRuntime — 자동 압축 실패 알림 (T-1437)", () => {
  function setup(compactImpl: () => Promise<unknown>) {
    const compact = vi.fn(compactImpl);
    const manager = {
      compact,
      runWithCompaction: async <T>(
        _session: unknown,
        _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
      ): Promise<T> => run([]),
    } as unknown as CompactionManager;
    const logger = new InMemoryStructuredLogger();
    const runtime = new SpongeAgentRuntime({
      sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger,
      compactionManager: manager,
      resolveContextWindow: () => 200_000,
      attemptExecutor: async () => ({
        assistantText: "ok",
        usage: { inputTokens: 1, outputTokens: 1, model: "m1", contextOccupiedTokens: 180_000 },
      }),
    });
    const events = watchEvents(runtime);
    const failedNotices = (runId: string) =>
      events(runId).filter((e) => e.stream === "notice" && (e.data as Record<string, unknown>)["kind"] === "compaction.failed");
    const failedLogs = () => logger.snapshot().filter((e) => e.event === "runtime.autoCompact.failed");
    return { runtime, compact, events, failedNotices, failedLogs };
  }

  const okCompaction = async () => ({
    ok: true,
    compacted: true,
    entries: [{ role: "assistant", content: "요약본" }],
    tokensBefore: 100,
    tokensAfter: 10,
    entriesRemoved: 1,
    compactionCount: 1,
    summary: "요약본",
  });

  it("T-1437 C1 요약 실패(ok:false)면 수동 압축과 같은 문구의 warning notice 가 run 완료 전에 나가고 warn 로그가 남는다", async () => {
    const t = setup(async () => ({ ok: false, error: "summary failed: timeout", summaryFailure: "timeout" }));
    const { runId } = t.runtime.run({ message: "hi", models: ["m1"], sessionKey: "project:main:t1437-c1" });
    const result = await t.runtime.wait(runId);

    expect((result as Record<string, unknown>)["status"]).toBe("complete");
    const notices = t.failedNotices(runId);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.data).toEqual({
      kind: "compaction.failed",
      message: "요약 호출이 실패했습니다(timeout) — 기존 대화를 그대로 두었습니다",
      severity: "warning",
    });
    const streams = t.events(runId).map((e) => e.stream);
    expect(streams.indexOf("notice")).toBeLessThan(streams.indexOf("run.completed"));
    const logs = t.failedLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.level).toBe("warn");
  });

  it("T-1437 C2 압축이 throw 해도 run 은 완료되고 같은 키 문구에 오류가 담긴 notice 가 완료 전에 나간다", async () => {
    const t = setup(async () => {
      throw new Error("summarisation exploded");
    });
    const key = normalizeStoreSessionKey("project:main:t1437-c2");
    const { runId } = t.runtime.run({ message: "hi", models: ["m1"], sessionKey: key });
    const result = await t.runtime.wait(runId);

    expect((result as Record<string, unknown>)["status"]).toBe("complete");
    const notices = t.failedNotices(runId);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.data).toEqual({
      kind: "compaction.failed",
      message: "요약 호출이 실패했습니다(summarisation exploded) — 기존 대화를 그대로 두었습니다",
      severity: "warning",
    });
    const streams = t.events(runId).map((e) => e.stream);
    expect(streams.indexOf("notice")).toBeLessThan(streams.indexOf("run.completed"));
    expect(t.runtime.getSessionTranscript(key).some((e) => "text" in e && e.text === "ok")).toBe(true);
    const logs = t.failedLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ level: "warn", error: "summarisation exploded" });
  });

  it("T-1437 C3 압축이 필요 없으면(ok:true·compacted:false) notice 도 실패 로그도 없다", async () => {
    const t = setup(async () => ({ ok: true, compacted: false, reason: "pruning did not reduce context" }));
    const { runId } = t.runtime.run({ message: "hi", models: ["m1"], sessionKey: "project:main:t1437-c3" });
    await t.runtime.wait(runId);

    expect(t.compact).toHaveBeenCalledOnce();
    expect(t.failedNotices(runId)).toHaveLength(0);
    expect(t.failedLogs()).toHaveLength(0);
  });

  it("T-1437 C4 압축이 성공하면 compaction 이벤트는 그대로이고 실패 notice 는 없다", async () => {
    const t = setup(okCompaction);
    const { runId } = t.runtime.run({ message: "hi", models: ["m1"], sessionKey: "project:main:t1437-c4" });
    await t.runtime.wait(runId);

    const compaction = t.events(runId).filter((e) => e.stream === "compaction");
    expect(compaction).toHaveLength(1);
    expect(compaction[0]?.data).toEqual({ trigger: "auto", summary: "요약본" });
    expect(t.failedNotices(runId)).toHaveLength(0);
    expect(t.failedLogs()).toHaveLength(0);
  });

  it("T-1437 C5 응답마다 다시 실패하면 매번 알린다", async () => {
    const t = setup(async () => ({ ok: false, error: "summary failed: timeout", summaryFailure: "timeout" }));
    const key = "project:main:t1437-c5";
    const first = t.runtime.run({ message: "one", models: ["m1"], sessionKey: key });
    await t.runtime.wait(first.runId);
    const second = t.runtime.run({ message: "two", models: ["m1"], sessionKey: key });
    await t.runtime.wait(second.runId);

    expect(t.failedNotices(first.runId)).toHaveLength(1);
    expect(t.failedNotices(second.runId)).toHaveLength(1);
    expect(t.failedLogs()).toHaveLength(2);
  });
});
