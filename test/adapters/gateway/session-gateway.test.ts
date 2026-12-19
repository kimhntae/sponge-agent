import { describe, expect, it } from "vitest";
import { InMemoryGatewayClient } from "../../helpers/in-memory-gateway-client.js";
import { createAgentGateway } from "../../helpers/create-app.js";

describe("세션 게이트웨이 쿼리", () => {
  it("sessions.get이 usage·마지막 run 메타데이터 반환", async () => {
    let attempts = 0;
    const { gateway } = createAgentGateway({
      async runAttempt({ onToolCall, onToolResult }) {
        attempts += 1;
        if (attempts === 1) {
          // Tool lines are written as each tool ends, through the executor callbacks (T-1208).
          onToolCall?.("probe-1", "read_file", { path: "/tmp/probe.txt" });
          onToolResult?.("probe-1", "nonce=123", false);
          throw new Error("attempt ended without an answer");
        }
        return { assistantText: "nonce is 123" };
      },
    });
    const client = new InMemoryGatewayClient(gateway);

    const result = await client.request(
      "agent",
      {
        message: "read the probe",
        sessionKey: "project:main:status",
        maxAttempts: 2,
      },
      {
        expectFinal: true,
      },
    );

    expect((result as Record<string, unknown>)["status"]).toBe("ok");

    const status = await client.request("sessions.get", {
      sessionKey: "project:main:status",
    });

    expect((status as Record<string, unknown>)["status"]).toBe("ok");
    expect(((status as Record<string, unknown>)["session"] as Record<string, unknown>)["key"]).toBe("project:main:status");
    expect(((status as Record<string, unknown>)["session"] as Record<string, unknown>)["lastRunId"]).toBeTruthy();
    expect(((status as Record<string, unknown>)["session"] as Record<string, unknown>)["usage"]).toMatchObject({
      totalRuns: 1,
      completedRuns: 1,
      toolCalls: 1,
      assistantMessages: 1,
    });
  });

  it("chat.history는 기본적으로 tool 항목 필터링, 포함도 가능", async () => {
    let attempts = 0;
    const { gateway } = createAgentGateway({
      async runAttempt({ onToolCall, onToolResult }) {
        attempts += 1;
        if (attempts === 1) {
          // Tool lines are written as each tool ends, through the executor callbacks (T-1208).
          onToolCall?.("probe-1", "read_file", { path: "/tmp/probe.txt" });
          onToolResult?.("probe-1", "nonce=123", false);
          throw new Error("attempt ended without an answer");
        }
        return { assistantText: "nonce is 123" };
      },
    });
    const client = new InMemoryGatewayClient(gateway);

    await client.request(
      "agent",
      {
        message: "read the probe",
        sessionKey: "project:main:history",
        maxAttempts: 2,
      },
      {
        expectFinal: true,
      },
    );

    const defaultHistory = await client.request("chat.history", {
      sessionKey: "project:main:history",
    });
    const fullHistory = await client.request("chat.history", {
      sessionKey: "project:main:history",
      includeTools: true,
    });
    const limitedHistory = await client.request("chat.history", {
      sessionKey: "project:main:history",
      limit: 1,
    });

    expect((defaultHistory as Record<string, unknown>)["status"]).toBe("ok");
    expect(((defaultHistory as Record<string, unknown>)["messages"] as Record<string, unknown>[]).map((m) => m["role"])).toEqual(["user", "assistant"]);
    expect(((fullHistory as Record<string, unknown>)["messages"] as Record<string, unknown>[]).some((m) => m["role"] === "tool")).toBe(true);
    expect(((fullHistory as Record<string, unknown>)["messages"] as Record<string, unknown>[]).find((m) => m["role"] === "tool")).toMatchObject({
      toolName: "read_file",
      result: "nonce=123",
    });
    expect(((limitedHistory as Record<string, unknown>)["messages"] as unknown[])).toHaveLength(1);
    expect((((limitedHistory as Record<string, unknown>)["messages"] as Record<string, unknown>[])[0]!)["role"]).toBe("assistant");
  });
});
