import { describe, expect, it } from "vitest";
import { AgentService } from "../../../src/app/agent/agent-service.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { RuntimeLike } from "../../../src/contracts/runtime.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const testLogger = new InMemoryStructuredLogger();

describe("agent 서비스", () => {
  it("생성자는 runtime 필요", () => {
    expect(() => new AgentService({ logger: testLogger, runtime: null as unknown as RuntimeLike })).toThrow("AgentService requires runtime");
  });

  it("startAgentRequest가 wait timeout 패딩 및 서비스 로그 기록", async () => {
    const waits: Array<{ runId: string; options: unknown }> = [];
    const logger = new InMemoryStructuredLogger({
      now() {
        return "2026-03-15T12:00:00.000Z";
      },
    }).child({ component: "agent-service" });
    const service = new AgentService({
      runtime: {
        run(params: Parameters<RuntimeLike["run"]>[0]) {
          return {
            runId: "run-1",
            acceptedAt: "2026-03-15T12:00:00.000Z",
            sessionId: "session-1",
            sessionKey: params.sessionKey ?? "project:main:main",
          };
        },
        wait(runId: Parameters<RuntimeLike["wait"]>[0], options: Parameters<RuntimeLike["wait"]>[1]) {
          waits.push({ runId, options });
          return Promise.resolve({
            runId,
            status: "complete",
            completedAt: "2026-03-15T12:00:01.000Z",
            abortReason: null,
          } as unknown as Awaited<ReturnType<RuntimeLike["wait"]>>);
        },
        getSession() {
          return null;
        },
        getSessionNewerLines: () => 0,
        getSessionTranscript() {
          return [];
        },
      } as unknown as RuntimeLike,
      logger,
    });

    const workflow = service.startAgentRequest({
      message: "hello",
      sessionKey: "project:main:svc",
      timeoutMs: 200,
    });
    const finalSnapshot = await workflow.finalSnapshotPromise;

    expect(workflow.accepted).toMatchObject({
      runId: "run-1",
      sessionKey: "project:main:svc",
    });
    expect(waits).toEqual([
      {
        runId: "run-1",
        options: { timeoutMs: 1_000 },
      },
    ]);
    expect((finalSnapshot as Record<string, unknown>)["status"]).toBe("complete");
    expect(logger.snapshot().map((entry) => entry.event)).toEqual([
      "agent.service.run_requested",
      "agent.service.run_accepted",
      "agent.service.run_finalized",
    ]);
  });

  // ---------------------------------------------------------------------------
  // 대기 만료 ≠ run 종결
  //
  // 원 버그: `chat.send`가 `timeoutMs`를 안 보내 `waitForRun`이 5초 기본값으로 떨어졌고,
  // 5초 뒤 대기가 만료되면 **정상 진행 중인 run에도** `run_finalized status:"timeout"`이
  // 찍혔다. 진짜 타임아웃과 구분이 불가능해 관측성이 거짓이 됐다.
  // ---------------------------------------------------------------------------
  function makeServiceReturning(waitResult: Record<string, unknown>) {
    const waits: Array<{ runId: string; options: unknown }> = [];
    const logger = new InMemoryStructuredLogger().child({ component: "agent-service" });
    const service = new AgentService({
      runtime: {
        run(params: Parameters<RuntimeLike["run"]>[0]) {
          return {
            runId: "run-1",
            acceptedAt: "2026-03-15T12:00:00.000Z",
            sessionId: "session-1",
            sessionKey: params.sessionKey ?? "project:main:main",
          };
        },
        wait(runId: Parameters<RuntimeLike["wait"]>[0], options: Parameters<RuntimeLike["wait"]>[1]) {
          waits.push({ runId, options });
          return Promise.resolve({ runId, ...waitResult } as unknown as Awaited<ReturnType<RuntimeLike["wait"]>>);
        },
        getSession: () => null,
        getSessionTranscript: () => [],
        getSessionNewerLines: () => 0,
      } as unknown as RuntimeLike,
      logger,
    });
    return { service, logger, waits };
  }

  // TC-1-a / TC-1-b / TC-1-c
  it("대기가 먼저 만료되면 run_finalized가 아니라 wait_timeout을 찍는다", async () => {
    const { service, logger } = makeServiceReturning({ status: "wait_timeout" });

    await service
      .startAgentRequest({ message: "hi", sessionKey: "project:main:svc" })
      .finalSnapshotPromise;

    const events = logger.snapshot().map((e) => e.event);
    expect(events).not.toContain("agent.service.run_finalized");
    expect(events).toContain("agent.service.wait_timeout");

    const waitEntry = logger.snapshot().find((e) => e.event === "agent.service.wait_timeout");
    expect(waitEntry).toMatchObject({ runId: "run-1", status: "wait_timeout" });
    expect(typeof waitEntry?.["waitedMs"]).toBe("number");
  });

  // TC-1-e — run이 없는 것도 종결이 아니다.
  it("not_found도 run_finalized를 오염시키지 않는다", async () => {
    const { service, logger } = makeServiceReturning({ status: "not_found" });

    await service
      .startAgentRequest({ message: "hi", sessionKey: "project:main:svc" })
      .finalSnapshotPromise;

    const events = logger.snapshot().map((e) => e.event);
    expect(events).not.toContain("agent.service.run_finalized");
    expect(events).toContain("agent.service.wait_timeout");
  });

  // TC-1-d / AC-3 — 진짜 run 타임아웃은 여전히 종결이다.
  it("진짜 run 타임아웃(aborted/abortReason:timeout)은 run_finalized로 남는다", async () => {
    const { service, logger } = makeServiceReturning({ status: "aborted", abortReason: "timeout" });

    await service
      .startAgentRequest({ message: "hi", sessionKey: "project:main:svc", timeoutMs: 200 })
      .finalSnapshotPromise;

    const events = logger.snapshot().map((e) => e.event);
    expect(events).toContain("agent.service.run_finalized");
    expect(events).not.toContain("agent.service.wait_timeout");
    const entry = logger.snapshot().find((e) => e.event === "agent.service.run_finalized");
    expect(entry).toMatchObject({ status: "aborted", abortReason: "timeout" });
  });

  it("A1 정상 종료 스냅샷은 run_finalized 에 abortReason null 로 남는다", async () => {
    const { service, logger } = makeServiceReturning({ status: "complete", abortReason: null });

    await service.startAgentRequest({ message: "hi", sessionKey: "project:main:svc" }).finalSnapshotPromise;

    const events = logger.snapshot().map((e) => e.event);
    expect(events.filter((e) => e === "agent.service.run_finalized")).toHaveLength(1);
    expect(events).not.toContain("agent.service.wait_timeout");
    const entry = logger.snapshot().find((e) => e.event === "agent.service.run_finalized");
    expect(entry).toMatchObject({ status: "complete", abortReason: null });
  });

  it("A2 사용자 중단의 abortReason 이 스냅샷 값 그대로 남는다", async () => {
    const { service, logger } = makeServiceReturning({ status: "aborted", abortReason: "user" });

    await service.startAgentRequest({ message: "hi", sessionKey: "project:main:svc" }).finalSnapshotPromise;

    const entry = logger.snapshot().find((e) => e.event === "agent.service.run_finalized");
    expect(entry).toMatchObject({ status: "aborted", abortReason: "user" });
  });

  // AC — run 상한이 없으면 5초 기본값에 기대지 않고 단발 대기 상한을 명시한다.
  it("run 상한이 없으면 대기 상한을 명시적으로 넘긴다 (5초 기본값에 기대지 않음)", async () => {
    const { service, waits } = makeServiceReturning({ status: "wait_timeout" });

    await service
      .startAgentRequest({ message: "hi", sessionKey: "project:main:svc" })
      .finalSnapshotPromise;

    const opts = waits[0]?.options as { timeoutMs?: number };
    expect(typeof opts.timeoutMs).toBe("number");
    expect(opts.timeoutMs).toBeGreaterThan(5_000);
  });

  it("getChatHistory가 키 정규화 및 기본적으로 tool 메시지 필터링", () => {
    const service = new AgentService({ logger: testLogger,
      runtime: {
        run() {
          throw new Error("should not run");
        },
        wait() {
          throw new Error("should not wait");
        },
        abort() {
          throw new Error("should not abort");
        },
        getSession(sessionKey: string) {
          if (sessionKey !== "project:daily:room") {
            return null;
          }
          return { key: sessionKey } as ReturnType<RuntimeLike["getSession"]>;
        },
        getSessionNewerLines: () => 0,
        getSessionTranscript() {
          return [
            { role: "user" as const, text: "hello", runId: "run-1" },
            { role: "tool" as const, toolName: "read_file", result: "123", runId: "run-1" },
            { role: "assistant" as const, text: "done", runId: "run-1" },
          ];
        },
      } as unknown as RuntimeLike,
    });

    expect(service.getChatHistory("Room")).toEqual({
      status: "ok",
      sessionKey: "project:daily:room",
      messages: [
        { role: "user", text: "hello", runId: "run-1" },
        { role: "assistant", text: "done", runId: "run-1" },
      ],
      newerLines: 0,
    });
    expect(service.getChatHistory("Room", { includeTools: true, limit: 1 })).toEqual({
      status: "ok",
      sessionKey: "project:daily:room",
      messages: [{ role: "assistant", text: "done", runId: "run-1" }],
      newerLines: 0,
    });
  });
});

// T-006 / D4 — `abortSession` 의 의미는 그대로다: 그 세션의 첫 비종료 run 하나만 중단한다.
describe("agent 서비스 — T-006 abortSession 의미 불변", () => {
  it("T-006 abortSession 은 여전히 첫 비종료 run 하나만 중단한다", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
    const service = new AgentService({ runtime, logger: testLogger });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const KEY = "project:main:t006-abort";
    const started: string[] = [];
    runtime.onEvent((e) => {
      if (e.stream === "run.started") started.push(e.runId);
    });
    const a = runtime.run({ sessionKey: KEY, message: "A", models: ["m"], async runAttempt() { await held; return { assistantText: "A" }; } });
    const b = runtime.run({ sessionKey: KEY, message: "B", models: ["m"], async runAttempt() { return { assistantText: "B" }; } });
    await new Promise((r) => setTimeout(r, 5));
    expect(service.abortSession(KEY)).toEqual({ aborted: true, runId: a.runId });
    // B is still accepted: it never started streaming.
    expect(started).not.toContain(b.runId);
    release();
    await runtime.wait(a.runId);
    await runtime.wait(b.runId);
  });
});

describe("agent 서비스 — /resume (T-021)", () => {
  it("C-21 getChatHistory turns:10 — 마지막 10개 user 줄부터 끝까지, 도구 줄 포함", () => {
    const transcript = Array.from({ length: 15 }, (_, i) => [
      { role: "user" as const, text: `q${i}`, runId: `r${i}` },
      { role: "tool" as const, toolName: "bash", input: { cmd: `c${i}` }, runId: `r${i}` },
      { role: "assistant" as const, text: `a${i}`, runId: `r${i}` },
    ]).flat();
    const service = new AgentService({
      runtime: {
        getSession: () => ({ sessionId: "s" }),
        getSessionTranscript: () => transcript,
        getSessionNewerLines: () => 0,
      } as unknown as RuntimeLike,
      logger: testLogger,
    });
    const result = service.getChatHistory("project:main:turns", { includeTools: true, turns: 10 });
    expect(result.messages[0]).toMatchObject({ role: "user", text: "q5" });
    expect(result.messages).toHaveLength(30);
    expect(result.messages.filter((m) => m.role === "tool")).toHaveLength(10);
    expect(service.getChatHistory("project:main:turns", { includeTools: true }).messages).toHaveLength(45);
  });

  it("C-22 hasActiveRun — 없음 false · 진행 중 true · abort 요청 뒤 미종료 true · 종료 false", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
    const service = new AgentService({ runtime, logger: testLogger });
    const KEY = "project:main:t021-active";
    expect(service.hasActiveRun(KEY)).toBe(false);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // The attempt ignores the abort signal, like a tool that keeps running after the user asked to stop.
    const run = runtime.run({ sessionKey: KEY, message: "A", models: ["m"], async runAttempt() { await held; return { assistantText: "A" }; } });
    await new Promise((r) => setTimeout(r, 5));
    expect(service.hasActiveRun(KEY)).toBe(true);
    service.abortSession(KEY, { reason: "session-reset" });
    expect(service.hasActiveRun(KEY)).toBe(true);
    release();
    await runtime.wait(run.runId);
    expect(service.hasActiveRun(KEY)).toBe(false);
  });
});

describe("T-211 agent 서비스 — 입구에서 한 번 정규화하고 runtime 은 정규 키를 받는다", () => {
  it("A1 비정규 키로 appendUserMessage 한 줄이 정규 키의 getChatHistory 에 보인다", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: testLogger });
    const service = new AgentService({ runtime, logger: testLogger });
    await service.appendUserMessage("PROJECT:Daily:CLI:main", "안녕");
    await service.appendAssistantMessage("PROJECT:Daily:CLI:main", "반가워");
    const history = service.getChatHistory("project:daily:cli:main");
    expect(history.messages.map((m) => ("text" in m ? m.text : undefined))).toEqual(["안녕", "반가워"]);
  });
});

describe("T-1531 미러 위임 — 정규화한 키로 넘기고 런타임의 Promise 를 그대로 돌려준다", () => {
  function serviceOver(append: (key: string, text: string) => Promise<void>) {
    const calls: Array<{ method: string; key: string; text: string }> = [];
    const runtime = {
      appendAssistantMessage: (key: string, text: string) => {
        calls.push({ method: "assistant", key, text });
        return append(key, text);
      },
      appendUserMessage: (key: string, text: string) => {
        calls.push({ method: "user", key, text });
        return append(key, text);
      },
    } as unknown as RuntimeLike;
    return { service: new AgentService({ runtime, logger: new InMemoryStructuredLogger() }), calls };
  }

  it("AS1 정규화 전 키를 넘겨도 런타임에는 정규화된 키로 1회, 반환 Promise 는 런타임의 것", async () => {
    const done = Promise.resolve();
    const { service, calls } = serviceOver(() => done);
    expect(service.appendAssistantMessage("PROJECT:Daily:CLI:main", "답")).toBe(done);
    expect(service.appendUserMessage("PROJECT:Daily:CLI:main", "말")).toBe(done);
    await done;
    expect(calls).toEqual([
      { method: "assistant", key: "project:daily:cli:main", text: "답" },
      { method: "user", key: "project:daily:cli:main", text: "말" },
    ]);
  });

  it("AS2 런타임이 reject 하면 위임도 같은 오류로 reject", async () => {
    const { service } = serviceOver(() => Promise.reject(new Error("disk full")));
    await expect(service.appendAssistantMessage("project:daily:cli:main", "답")).rejects.toThrow("disk full");
    await expect(service.appendUserMessage("project:daily:cli:main", "말")).rejects.toThrow("disk full");
  });
});
