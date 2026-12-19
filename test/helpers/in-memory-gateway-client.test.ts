import { describe, expect, it } from "vitest";
import { InMemoryGatewayClient } from "./in-memory-gateway-client.js";
import { createAgentGateway } from "./create-app.js";

describe("게이트웨이 클라이언트 — 주입한 시계로 재는 응답 마감 (T-139)", () => {
  // A connection that never answers, or answers the request it received. The gateway is never reached.
  function connectionAnswering(answer: boolean) {
    let lastId: unknown;
    return {
      receive: (frame: { id: unknown }) => {
        lastId = frame.id;
      },
      drainOutbox: () => (answer && lastId !== undefined ? [{ type: "res", id: lastId, ok: true, payload: { ok: 1 } }] : []),
    };
  }
  function steppingClock(stepMs: number) {
    let t = 0;
    return () => (t += stepMs);
  }

  it("응답 없이 timeoutMs 가 지나면 method 를 담아 던진다 — 실제로 기다리지 않는다", async () => {
    const connection = connectionAnswering(false);
    const client = new InMemoryGatewayClient({} as never, { connection: connection as never, nowMs: steppingClock(1_000) });

    await expect(client.connect()).rejects.toThrow("Timed out waiting for response to connect");
  });

  it("마감 안에 응답이 오면 돌려준다", async () => {
    const connection = connectionAnswering(true);
    const client = new InMemoryGatewayClient({} as never, { connection: connection as never, nowMs: steppingClock(1) });

    const hello = await client.connect();

    expect(hello).toEqual({ ok: 1 });
  });

  it("시계를 주지 않아도 마감 안 응답은 그대로 돌려준다", async () => {
    const client = new InMemoryGatewayClient({} as never, { connection: connectionAnswering(true) as never });
    expect(await client.connect()).toEqual({ ok: 1 });
  });
});

describe("게이트웨이 클라이언트", () => {
  it("connect 시 hello payload 반환, connect.challenge를 이벤트로 유지", async () => {
    const { gateway } = createAgentGateway();
    const client = new InMemoryGatewayClient(gateway);

    const hello = await client.connect();
    const challengeEvents = client.takeEvents("connect.challenge");

    expect((hello as Record<string, unknown>)["type"]).toBe("hello-ok");
    expect((hello as Record<string, unknown>)["features"] as Record<string, unknown[]>).toBeTruthy();
    expect(((hello as Record<string, unknown>)["features"] as Record<string, unknown[]>)["methods"]).toContain("agent");
    expect(challengeEvents).toHaveLength(1);
    expect(((challengeEvents[0] as Record<string, unknown>)["payload"] as Record<string, unknown>)).toHaveProperty("nonce");
  });

  it("expectFinal=false 시 agent 요청이 즉시 accepted 반환", async () => {
    const { gateway } = createAgentGateway({
      async runAttempt() {
        return { assistantText: "done" };
      },
    });
    const client = new InMemoryGatewayClient(gateway);

    const accepted = await client.request("agent", {
      message: "hello",
      sessionKey: "project:main:client",
    });

    expect((accepted as Record<string, unknown>)["status"]).toBe("accepted");
    expect((accepted as Record<string, unknown>)["sessionKey"]).toBe("project:main:client");
  });

  it("expectFinal=true 시 agent 요청이 최종 응답 대기", async () => {
    const { gateway } = createAgentGateway({
      async runAttempt() {
        return { assistantText: "final text" };
      },
    });
    const client = new InMemoryGatewayClient(gateway);

    const result = await client.request(
      "agent",
      {
        message: "hello",
        sessionKey: "project:main:client-final",
      },
      {
        expectFinal: true,
      },
    );

    const agentEvents = client.takeEvents("agent");

    expect((result as Record<string, unknown>)["status"]).toBe("ok");
    expect((((result as Record<string, unknown>)["result"] as Record<string, unknown[]>)["payloads"] as Record<string, unknown>[])[0]!["text"]).toBe("final text");
    expect(agentEvents.some((event) => ((event as Record<string, unknown>)["payload"] as Record<string, unknown>)?.["sessionKey"] === "project:main:client-final")).toBe(true);
    expect(agentEvents.some((event) => ((event as Record<string, unknown>)["payload"] as Record<string, unknown>)?.["stream"] === "assistant")).toBe(true);
  });

  it("알 수 없는 run id → agent.wait이 timeout 반환", async () => {
    const { gateway } = createAgentGateway();
    const client = new InMemoryGatewayClient(gateway);

    const result = await client.request("agent.wait", {
      runId: "missing-run",
      timeoutMs: 10,
    });

    expect(result).toEqual({
      runId: "missing-run",
      status: "timeout",
    });
  });

  it("agent.abort가 대기 중인 run 정지, agent.wait이 aborted 보고", async () => {
    const { gateway } = createAgentGateway({
      async runAttempt() {
        return await new Promise<never>(() => {});
      },
    });
    const client = new InMemoryGatewayClient(gateway);

    const accepted = await client.request("agent", {
      message: "hang",
      sessionKey: "project:main:abort-client",
    });

    const aborted = await client.request("agent.abort", {
      runId: (accepted as Record<string, unknown>)["runId"] as string,
    });
    const waited = await client.request("agent.wait", {
      runId: (accepted as Record<string, unknown>)["runId"] as string,
      timeoutMs: 100,
    });

    expect(aborted).toEqual({
      runId: (accepted as Record<string, unknown>)["runId"],
      status: "aborted",
      aborted: true,
      reason: "aborted",
    });
    expect(waited).toEqual({
      runId: (accepted as Record<string, unknown>)["runId"],
      status: "aborted",
      startedAt: expect.any(String),
      endedAt: expect.any(String),
      summary: "run aborted",
    });
  });
});
