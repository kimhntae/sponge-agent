import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSendHandler } from "../../../../src/adapters/gateway/handlers/send-handler.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeAgentService } from "../../../helpers/mock-agent-service.js";

function makeChannelAdapter() {
  const sent: Array<{ text: string; ctx: unknown }> = [];
  return {
    adapter: {
      sendText: async (text: string, ctx: unknown) => { sent.push({ text, ctx }); },
      sendTyping: async () => {},
      start: async () => {},
      stop: async () => {},
    } as never,
    sent,
  };
}

const logger = new InMemoryStructuredLogger();

describe("send-handler — send", () => {
  it("파라미터 누락 시 INVALID_REQUEST 오류", async () => {
    const handlers = buildSendHandler({ agentService: makeAgentService(), logger });
    await expect(handlers["send"]!({ to: "123", message: "hi" })).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
    });
  });

  it("channel=webchat 은 채널 이름이 아니다 — 없는 채널과 같은 에러", async () => {
    const handlers = buildSendHandler({ agentService: makeAgentService(), logger });
    await expect(
      handlers["send"]!({ to: "123", message: "hi", channel: "webchat", idempotencyKey: "k1" }),
    ).rejects.toMatchObject({ message: 'unknown channel type "webchat"' });
  });

  it("W1 channel=ws 는 채널 이름이 아니다 — INVALID_REQUEST (T-1533)", async () => {
    const handlers = buildSendHandler({ agentService: makeAgentService(), logger });
    await expect(
      handlers["send"]!({ to: "123", message: "hi", channel: "ws", idempotencyKey: "k-ws" }),
    ).rejects.toMatchObject({ gatewayError: { code: "INVALID_REQUEST" }, message: 'unknown channel type "ws"' });
  });

  it("channel adapter 없으면 INVALID_REQUEST 오류", async () => {
    const handlers = buildSendHandler({ agentService: makeAgentService(), logger });
    await expect(
      handlers["send"]!({ to: "123", message: "hi", idempotencyKey: "k2" }),
    ).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST" },
      message: expect.stringContaining("not available"),
    });
  });

  it("channel adapter 통해 메시지 전송 후 payload 반환", async () => {
    const { adapter, sent } = makeChannelAdapter();
    const channels = new Map([["telegram", adapter]]);
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels, logger });

    const result = await handlers["send"]!({
      to: "user-1",
      message: "hello",
      idempotencyKey: "idem-1",
    }) as Record<string, unknown>;

    expect(result["runId"]).toBe("idem-1");
    expect(result["channel"]).toBe("telegram");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toBe("hello");
  });

  it("idempotency: 동일 key로 두 번 호출하면 cached 결과 반환 (전송 1회)", async () => {
    const { adapter, sent } = makeChannelAdapter();
    const channels = new Map([["telegram", adapter]]);
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels, logger });
    const params = { to: "user-1", message: "hello", idempotencyKey: "idem-dedup" };

    const r1 = await handlers["send"]!(params);
    const r2 = await handlers["send"]!(params);
    expect(r1).toBe(r2);
    expect(sent).toHaveLength(1);
  });

  it("동시 호출 시 in-flight dedup으로 동일 promise 반환", async () => {
    const { adapter, sent } = makeChannelAdapter();
    const channels = new Map([["telegram", adapter]]);
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels, logger });
    const params = { to: "user-1", message: "hello", idempotencyKey: "idem-inflight" };

    const [r1, r2] = await Promise.all([handlers["send"]!(params), handlers["send"]!(params)]);
    expect(r1).toBe(r2);
    expect(sent).toHaveLength(1);
  });
});

/** Adapter whose sendText follows a scripted outcome per call: "ok", "reject" (async) or "throw" (sync). */
function makeScriptedAdapter(script: Array<"ok" | "reject" | "throw">) {
  let calls = 0;
  const adapter = {
    sendText: (_text: string, _ctx: unknown): Promise<void> => {
      const outcome = script[calls] ?? "ok";
      calls += 1;
      if (outcome === "throw") throw new Error(`sync-fail-${calls}`);
      if (outcome === "reject") return Promise.reject(new Error(`async-fail-${calls}`));
      return Promise.resolve();
    },
    sendTyping: async () => {},
    start: async () => {},
    stop: async () => {},
  } as never;
  return { adapter, calls: () => calls };
}

describe("send-handler — failed send is retryable (T-275)", () => {
  const params = (key: string) => ({ to: "user-1", message: "hello", idempotencyKey: key });

  it("F1 비동기 실패 후 같은 key 재호출은 다시 전송한다", async () => {
    const { adapter, calls } = makeScriptedAdapter(["reject", "ok"]);
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels: new Map([["telegram", adapter]]), logger });

    await expect(handlers["send"]!(params("f1"))).rejects.toThrow("async-fail-1");
    const r2 = await handlers["send"]!(params("f1")) as Record<string, unknown>;
    expect(r2).toEqual({ runId: "f1", channel: "telegram" });
    expect(calls()).toBe(2);
  });

  it("F2 동기 throw 하는 어댑터도 같은 key 재호출이 다시 전송한다", async () => {
    const { adapter, calls } = makeScriptedAdapter(["throw", "ok"]);
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels: new Map([["telegram", adapter]]), logger });

    await expect(handlers["send"]!(params("f2"))).rejects.toThrow("sync-fail-1");
    await expect(handlers["send"]!(params("f2"))).resolves.toEqual({ runId: "f2", channel: "telegram" });
    expect(calls()).toBe(2);
  });

  it("F3 실패는 기록하지 않는다 — 실패 직후 같은 key 는 진행 중으로도 완료로도 잡히지 않고 다시 전송한다", async () => {
    const { adapter, calls } = makeScriptedAdapter(["reject", "ok"]);
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels: new Map([["telegram", adapter]]), logger });

    await expect(handlers["send"]!(params("f3"))).rejects.toThrow();
    await expect(handlers["send"]!(params("f3"))).resolves.toEqual({ runId: "f3", channel: "telegram" });
    expect(calls()).toBe(2);
  });

  it("F4 실패가 반복돼도 고정되지 않고 매번 다시 전송한다", async () => {
    const { adapter, calls } = makeScriptedAdapter(["reject", "reject", "ok"]);
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels: new Map([["telegram", adapter]]), logger });

    await expect(handlers["send"]!(params("f4"))).rejects.toThrow("async-fail-1");
    await expect(handlers["send"]!(params("f4"))).rejects.toThrow("async-fail-2");
    await expect(handlers["send"]!(params("f4"))).resolves.toEqual({ runId: "f4", channel: "telegram" });
    expect(calls()).toBe(3);
  });

  it("F5 동시 호출이 함께 실패한 뒤 같은 key 재호출은 새로 전송한다", async () => {
    const { adapter, calls } = makeScriptedAdapter(["reject", "ok"]);
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels: new Map([["telegram", adapter]]), logger });

    const results = await Promise.allSettled([handlers["send"]!(params("f5")), handlers["send"]!(params("f5"))]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(calls()).toBe(1);
    await expect(handlers["send"]!(params("f5"))).resolves.toEqual({ runId: "f5", channel: "telegram" });
    expect(calls()).toBe(2);
  });

  it("S1 성공은 기억되어 같은 key 재호출은 전송하지 않고 같은 결과를 돌려준다", async () => {
    const { adapter, calls } = makeScriptedAdapter(["ok", "ok"]);
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels: new Map([["telegram", adapter]]), logger });

    const r1 = await handlers["send"]!(params("s1"));
    await expect(handlers["send"]!(params("s1"))).resolves.toEqual(r1);
    expect(calls()).toBe(1);
  });

  it("C1 지연 후 성공하는 동시 호출은 한 번만 전송하고 같은 결과를 받는다", async () => {
    let release!: () => void;
    let calls = 0;
    const adapter = {
      sendText: () => { calls += 1; return new Promise<void>((resolve) => { release = resolve; }); },
      sendTyping: async () => {}, start: async () => {}, stop: async () => {},
    } as never;
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels: new Map([["telegram", adapter]]), logger });

    const p1 = handlers["send"]!(params("c1"));
    const p2 = handlers["send"]!(params("c1"));
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(calls).toBe(1);
  });
});

describe("send-handler — transcript mirror failure after a successful send (T-275)", () => {
  const params = (key: string) => ({ to: "user-1", message: "hello", idempotencyKey: key, sessionKey: "project:daily:tg:1" });

  it("M1·M2·M3 mirror 가 throw 해도 성공으로 저장하고 재호출은 전송하지 않으며 warn 1건을 남긴다", async () => {
    const { adapter, calls } = makeScriptedAdapter(["ok"]);
    const mirrorLogger = new InMemoryStructuredLogger();
    const handlers = buildSendHandler({
      agentService: makeAgentService({ appendAssistantMessage: () => Promise.reject(new Error("disk full")) }),
      channels: new Map([["telegram", adapter]]),
      logger: mirrorLogger,
    });

    await expect(handlers["send"]!(params("m1"))).resolves.toEqual({ runId: "m1", channel: "telegram" });
    await expect(handlers["send"]!(params("m1"))).resolves.toEqual({ runId: "m1", channel: "telegram" });
    expect(calls()).toBe(1);

    const failures = mirrorLogger.snapshot().filter((e) => e.event === "gateway.send.mirror_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ level: "warn", idempotencyKey: "m1", error: "disk full" });
  });

  it("SH1 mirror 가 비동기로 reject 해도 send 는 성공, mirror_failed 1건, 처리 안 된 rejection 없음 (T-1531)", async () => {
    const { adapter } = makeScriptedAdapter(["ok"]);
    const mirrorLogger = new InMemoryStructuredLogger();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const handlers = buildSendHandler({
        agentService: makeAgentService({
          appendAssistantMessage: () => new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error("late")), 0)),
        }),
        channels: new Map([["telegram", adapter]]),
        logger: mirrorLogger,
      });
      await expect(handlers["send"]!(params("sh1"))).resolves.toEqual({ runId: "sh1", channel: "telegram" });
      await new Promise((r) => setTimeout(r, 5));
      const failures = mirrorLogger.snapshot().filter((e) => e.event === "gateway.send.mirror_failed");
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ level: "warn", idempotencyKey: "sh1", error: "late" });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("SH2 mirror 가 끝나지 않아도 send 응답은 돌아온다 (T-1531)", async () => {
    const { adapter } = makeScriptedAdapter(["ok"]);
    const handlers = buildSendHandler({
      agentService: makeAgentService({ appendAssistantMessage: () => new Promise<void>(() => undefined) }),
      channels: new Map([["telegram", adapter]]),
      logger: new InMemoryStructuredLogger(),
    });
    await expect(handlers["send"]!(params("sh2"))).resolves.toEqual({ runId: "sh2", channel: "telegram" });
  });

  it("M4 mirror 가 정상이면 mirror_failed 이벤트가 없다", async () => {
    const { adapter } = makeScriptedAdapter(["ok"]);
    const mirrorLogger = new InMemoryStructuredLogger();
    const mirrored: string[] = [];
    const handlers = buildSendHandler({
      agentService: makeAgentService({ appendAssistantMessage: async (_k: string, text: string) => { mirrored.push(text); } }),
      channels: new Map([["telegram", adapter]]),
      logger: mirrorLogger,
    });

    await handlers["send"]!(params("m4"));
    expect(mirrored).toEqual(["hello"]);
    expect(mirrorLogger.snapshot().some((e) => e.event === "gateway.send.mirror_failed")).toBe(false);
  });
});

describe("send-handler — 중복 방지 기록의 수명 (T-551 D15)", () => {
  const params = (key: string) => ({ to: "user-1", message: "hello", idempotencyKey: key });
  const counting = () => {
    let calls = 0;
    const adapter = {
      sendText: async () => { calls += 1; },
      sendTyping: async () => {}, start: async () => {}, stop: async () => {},
    } as never;
    return { adapter, calls: () => calls };
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("T1·T2 완료 기록은 10분 동안만 — 9분 59초 뒤에는 보내지 않고 10분 1초 뒤에는 다시 보낸다", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    const { adapter, calls } = counting();
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels: new Map([["telegram", adapter]]), logger });

    await handlers["send"]!(params("t"));
    vi.setSystemTime(9 * 60_000 + 59_000);
    await handlers["send"]!(params("t"));
    expect(calls()).toBe(1);
    vi.setSystemTime(9 * 60_000 + 59_000 + 10 * 60_000 + 1_000);
    await handlers["send"]!(params("t"));
    expect(calls()).toBe(2);
  });

  it("T3 완료 기록은 1000건까지 — 1001번째가 들어오면 가장 오래된 key 를 잊는다", async () => {
    const { adapter, calls } = counting();
    const handlers = buildSendHandler({ agentService: makeAgentService(), channels: new Map([["telegram", adapter]]), logger });

    for (let i = 1; i <= 1001; i += 1) await handlers["send"]!(params(`k${String(i)}`));
    expect(calls()).toBe(1001);
    await handlers["send"]!(params("k1001"));
    expect(calls()).toBe(1001);
    await handlers["send"]!(params("k1"));
    expect(calls()).toBe(1002);
  });

  it("T5 기록은 핸들러마다 따로다 — 전역 상태가 아니다", async () => {
    const { adapter, calls } = counting();
    const channels = new Map([["telegram", adapter]]);
    const a = buildSendHandler({ agentService: makeAgentService(), channels, logger });
    const b = buildSendHandler({ agentService: makeAgentService(), channels, logger });

    await a["send"]!(params("shared"));
    await b["send"]!(params("shared"));
    expect(calls()).toBe(2);
  });
});
