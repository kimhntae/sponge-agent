import { describe, expect, it } from "vitest";
import { buildAgentHandlers } from "../../../../src/adapters/gateway/handlers/agent-handlers.js";
import { MANUAL_RESPONSE } from "../../../../src/adapters/gateway/handler-types.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { flush } from "../../../helpers/async.js";
import { makeAgentService } from "../../../helpers/mock-agent-service.js";
import { jpeg } from "../../../helpers/photo-bytes.js";
import type { RunSnapshotShape } from "../../../../src/contracts/runtime.js";

const logger = new InMemoryStructuredLogger();

/** A finished run as the contract shapes it — the test doubles must return the whole shape, not a slice. */
function finished(overrides: Partial<Omit<RunSnapshotShape, "status" | "aborted">> & { runId: string }): RunSnapshotShape {
  return {
    sessionId: "sess",
    sessionKey: "project:main:test",
    status: "complete",
    acceptedAt: "2026-04-04T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    attempts: 1,
    modelTrace: ["default"],
    result: null,
    error: null,
    aborted: false,
    abortReason: null,
    ...overrides,
  };
}

describe("agent-handlers — agent", () => {
  it("파라미터 누락 시 INVALID_REQUEST 오류", async () => {
    const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), logger });
    await expect(handlers["agent"]!({ message: "" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
      message: expect.stringContaining("agent requires message"),
    });
  });

  it.each([
    ["보관소 참조", [{ id: "2026-12-24/01-02-03-004-0123abcd.jpg" }]],
    ["바이트", [{ mimeType: "image/jpeg", data: jpeg("a").toString("base64") }]],
  ])("T-2394 A1 요청에 끼운 pictures(%s)는 run 에 닿지 않는다", async (_label, pictures) => {
    const runs: unknown[] = [];
    const accepted = { runId: "r", acceptedAt: "2026-04-04T00:00:00.000Z", sessionId: "s", sessionKey: "project:main:test" };
    const agentService = makeAgentService({
      runAgent: (params) => (runs.push(params), accepted),
      startAgentRequest: (params) => (runs.push(params), { accepted, finalSnapshotPromise: new Promise(() => undefined) }),
    });
    const handlers = buildAgentHandlers({ locale: "en", agentService, logger });
    const params = { message: "hi", sessionKey: "project:main:test", pictures };
    await handlers["agent"]!(params);
    const connection = { connId: "c", gateway: { registerRun: () => undefined }, push: () => undefined, attachSession: () => undefined, attachWindow: () => undefined };
    await handlers["agent"]!(params, { connection, requestId: "r1" });
    expect(runs).toHaveLength(2);
    for (const run of runs) expect(run).not.toHaveProperty("pictures");
  });

  it("connection 없으면 runAgent 호출 후 accepted payload 반환", async () => {
    const accepted = {
      runId: "run-1",
      acceptedAt: "2026-04-04T00:00:00.000Z",
      sessionId: "sess-1",
      sessionKey: "project:main:test",
    };
    const handlers = buildAgentHandlers({
      locale: "en",
      agentService: makeAgentService({ runAgent: () => accepted }),
      logger,
    });
    const result = await handlers["agent"]!({ message: "hi", sessionKey: "project:main:test" }) as Record<string, unknown>;
    expect(result["runId"]).toBe("run-1");
    expect(result["status"]).toBe("accepted");
  });

  it("connection 있으면 MANUAL_RESPONSE, accepted+final 순으로 push", async () => {
    const pushed: unknown[] = [];
    const handlers = buildAgentHandlers({
      locale: "en",
      agentService: makeAgentService({
        startAgentRequest: () => ({
          accepted: {
            runId: "run-2",
            acceptedAt: "2026-04-04T00:00:00.000Z",
            sessionId: "sess-2",
            sessionKey: "project:main:test",
          },
          finalSnapshotPromise: Promise.resolve(
            finished({
              runId: "run-2",
              sessionId: "sess-2",
              startedAt: "2026-04-04T00:00:01.000Z",
              completedAt: "2026-04-04T00:00:02.000Z",
              result: { text: "done", attempt: 1, model: "default" },
            }),
          ),
        }),
      }),
      logger,
    });

    const registered: Array<[string, string]> = [];
    const result = await handlers["agent"]!(
      { message: "hello", sessionKey: "project:main:test" },
      {
        requestId: "req-1",
        connection: {
          connId: "conn-1",
          gateway: { registerRun: (runId: string, connId: string) => registered.push([runId, connId]) },
          push: (f: unknown) => pushed.push(f),
        } as never,
      },
    );

    expect(result).toBe(MANUAL_RESPONSE);
    // 폴백 제거 — run을 제출한 연결에 묶지 않으면 이벤트가 어느 연결에도 가지 않는다.
    expect(registered).toHaveLength(1);
    expect(registered[0]?.[1]).toBe("conn-1");
    expect((pushed[0] as Record<string, unknown>)["id"]).toBe("req-1");

    await flush();
    expect(pushed).toHaveLength(2);
    expect((pushed[1] as Record<string, unknown>)["payload"]).toMatchObject({ status: "ok" });
  });
});

describe("agent-handlers — agent 는 검증한 필드만 런타임에 넘긴다 (T-276)", () => {
  const accepted = {
    runId: "run-x",
    acceptedAt: "2026-04-04T00:00:00.000Z",
    sessionId: "sess-x",
    sessionKey: "project:main:t",
  };
  const allowed = { message: "hi", sessionKey: "project:main:t", timeoutMs: 5000, maxAttempts: 2 };
  const extra = { runId: "evil-run", projectId: "other", models: ["x"], foo: 1 };

  function capture() {
    const runCalls: unknown[] = [];
    const startCalls: unknown[] = [];
    const handlers = buildAgentHandlers({
      locale: "en",
      agentService: makeAgentService({
        runAgent: (p) => { runCalls.push(p); return accepted; },
        startAgentRequest: (p) => {
          startCalls.push(p);
          return { accepted, finalSnapshotPromise: Promise.resolve(finished({ runId: "run-x" })) };
        },
      }),
      logger,
    });
    const connection = {
      requestId: "req-x",
      connection: {
        connId: "conn-x",
        gateway: { registerRun: () => {} },
        push: () => {},
      } as never,
    };
    return { handlers, runCalls, startCalls, connection };
  }

  it("C1 연결 없음 — 허용 4필드를 그대로 넘긴다", async () => {
    const { handlers, runCalls } = capture();
    await handlers["agent"]!({ ...allowed });
    expect(runCalls).toEqual([allowed]);
  });

  it("C2 연결 있음 — 허용 4필드를 그대로 넘긴다", async () => {
    const { handlers, startCalls, connection } = capture();
    await handlers["agent"]!({ ...allowed }, connection);
    expect(startCalls).toEqual([allowed]);
  });

  it("C3 연결 없음 — runId·projectId·models·모르는 필드를 버리고 거부하지 않는다", async () => {
    const { handlers, runCalls } = capture();
    const result = await handlers["agent"]!({ ...allowed, ...extra }) as Record<string, unknown>;
    expect(runCalls).toEqual([allowed]);
    expect(result["status"]).toBe("accepted");
  });

  it("C4 연결 있음 — runId·projectId·models·모르는 필드를 버리고 정상 흐름", async () => {
    const { handlers, startCalls, connection } = capture();
    const result = await handlers["agent"]!({ ...allowed, ...extra }, connection);
    expect(startCalls).toEqual([allowed]);
    expect(result).toBe(MANUAL_RESPONSE);
  });

  it("C6 밖에서 보낸 typed 는 넘기지 않는다 — 연결 없음·있음 (T-2289)", async () => {
    const { handlers, runCalls, startCalls, connection } = capture();
    await handlers["agent"]!({ ...allowed, typed: true });
    expect(await handlers["agent"]!({ ...allowed, typed: true }, connection)).toBe(MANUAL_RESPONSE);
    expect(runCalls).toEqual([allowed]);
    expect(startCalls).toEqual([allowed]);
  });

  it("C5 선택 필드가 없으면 message 키 하나만 넘긴다", async () => {
    const { handlers, runCalls, startCalls, connection } = capture();
    await handlers["agent"]!({ message: "hi" });
    await handlers["agent"]!({ message: "hi" }, connection);
    expect(Object.keys(runCalls[0] as object)).toEqual(["message"]);
    expect(Object.keys(startCalls[0] as object)).toEqual(["message"]);
  });
});

describe("agent-handlers — agent.wait", () => {
  it("파라미터 누락 시 INVALID_REQUEST 오류", async () => {
    const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), logger });
    await expect(handlers["agent.wait"]!({ runId: "" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("완료된 run 스냅샷을 gateway wait payload로 변환", async () => {
    const handlers = buildAgentHandlers({
      locale: "en",
      agentService: makeAgentService({
        waitForRun: async (runId: string) =>
          finished({
            runId,
            startedAt: "2026-04-04T00:00:01.000Z",
            completedAt: "2026-04-04T00:00:02.000Z",
          }),
      }),
      logger,
    });
    const result = await handlers["agent.wait"]!({ runId: "run-3" }) as Record<string, unknown>;
    expect(result["status"]).toBe("ok");
    expect(result["runId"]).toBe("run-3");
  });
});

describe("agent-handlers — agent.abort", () => {
  it("파라미터 누락 시 INVALID_REQUEST 오류", async () => {
    const handlers = buildAgentHandlers({ locale: "en", agentService: makeAgentService(), logger });
    await expect(handlers["agent.abort"]!({ runId: "" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("abort 결과 그대로 반환", async () => {
    const handlers = buildAgentHandlers({
      locale: "en",
      agentService: makeAgentService({
        abortRun: (runId: string) => ({ runId, status: "aborted" as const, aborted: true }),
      }),
      logger,
    });
    const result = await handlers["agent.abort"]!({ runId: "run-4" }) as Record<string, unknown>;
    expect(result["aborted"]).toBe(true);
    expect(result["runId"]).toBe("run-4");
  });
});

describe("T-423 agent — 지운 프로젝트의 세션은 실행하지 않는다", () => {
  const deletedKey = "project:news:cli:main";
  const HANGUL = /[ㄱ-ㆎ가-힣]/;

  function admission(locale: "ko" | "en") {
    return { isProjectRegistered: (id: string) => id !== "news", locale };
  }

  function countingService() {
    const calls = { runAgent: 0, startAgentRequest: 0 };
    const accepted = { runId: "run-1", acceptedAt: "2026-04-04T00:00:00.000Z", sessionId: "s", sessionKey: "project:daily:main" };
    const service = makeAgentService({
      runAgent: () => { calls.runAgent += 1; return accepted; },
      startAgentRequest: () => {
        calls.startAgentRequest += 1;
        return { accepted, finalSnapshotPromise: Promise.resolve(finished({ runId: "run-1" })) };
      },
    });
    return { service, calls };
  }

  it("C7 연결 없음 — 거부 응답, 서비스 미호출", async () => {
    const { service, calls } = countingService();
    const handlers = buildAgentHandlers({ locale: "en", agentService: service, logger, admission: admission("ko") });

    const result = await handlers["agent"]!({ message: "hi", sessionKey: deletedKey });

    expect(result).toMatchObject({ ok: false, reason: "project-deleted", projectId: "news" });
    expect(calls).toEqual({ runAgent: 0, startAgentRequest: 0 });
  });

  it("C7 연결 있음 — 거부 응답, run 등록·push 없음", async () => {
    const { service, calls } = countingService();
    const pushed: unknown[] = [];
    let registered = 0;
    const connection = { push: (f: unknown) => pushed.push(f), connId: "c1", gateway: { registerRun: () => { registered += 1; } } };
    const handlers = buildAgentHandlers({ locale: "en", agentService: service, logger, admission: admission("ko") });

    const result = await handlers["agent"]!(
      { message: "hi", sessionKey: deletedKey },
      { connection: connection as never, requestId: "req-1" },
    );

    expect(result).toMatchObject({ ok: false, reason: "project-deleted", projectId: "news" });
    expect(calls).toEqual({ runAgent: 0, startAgentRequest: 0 });
    expect(registered).toBe(0);
    expect(pushed).toHaveLength(0);
  });

  it("C8 설정 언어 en 이면 거부 문구가 영어다", async () => {
    const { service } = countingService();
    const handlers = buildAgentHandlers({ locale: "en", agentService: service, logger, admission: admission("en") });

    const result = (await handlers["agent"]!({ message: "hi", sessionKey: deletedKey })) as { text: string };

    expect(result.text).toContain("news");
    expect(result.text).not.toMatch(HANGUL);
  });

  it("C9 등록된 프로젝트의 키 — 기존과 같이 실행", async () => {
    const { service, calls } = countingService();
    const handlers = buildAgentHandlers({ locale: "en", agentService: service, logger, admission: admission("ko") });

    const result = await handlers["agent"]!({ message: "hi", sessionKey: "project:daily:main" });

    expect(result).toMatchObject({ runId: "run-1", status: "accepted" });
    expect(calls.runAgent).toBe(1);
  });
});

// T-1637 C12 (compile-only, never called): `pnpm typecheck` fails if building without a locale starts to compile.
export const agentHandlersWithoutLocale = () =>
  // @ts-expect-error the locale option is required
  buildAgentHandlers({ agentService: makeAgentService(), logger });
