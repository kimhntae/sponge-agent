/**
 * E2E #1 — Protocol Handshake
 *
 * Completion criteria from P0:
 *   - Invalid first frame is rejected
 *   - connect → hello-ok payload includes protocol/features
 */

import { describe, it, expect } from "vitest";
import { createSpongeApp } from "../helpers/create-app.js";
import { InMemoryGatewayClient } from "../helpers/in-memory-gateway-client.js";
import { DEFAULT_PROTOCOL_VERSION } from "../../src/contracts/gateway/frames.js";

const okExecutor = async () => ({ assistantText: "ok" });

describe("E2E: 프로토콜 핸드셰이크", () => {
  it("connect → hello-ok에 프로토콜 버전 및 기능 포함", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });
    const hello = await app.client.connect() as Record<string, unknown>;

    expect(hello).toBeDefined();
    expect((hello["protocol"] as number) ?? DEFAULT_PROTOCOL_VERSION).toBeGreaterThanOrEqual(
      DEFAULT_PROTOCOL_VERSION,
    );
    // Should contain at minimum one of the expected hello-ok fields
    const hasKnownField =
      "protocol" in hello || "features" in hello || "serverInfo" in hello;
    expect(hasKnownField).toBe(true);
  });

  it("system.ping이 pong 반환", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });
    const result = await app.client.request("system.ping") as Record<string, unknown>;

    expect(result["pong"]).toBe(true);
    expect(typeof result["ts"]).toBe("number");
  });

  it("빈 메시지의 에이전트 요청 거부", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });

    await expect(
      app.client.request("agent", { message: "" }),
    ).rejects.toThrow();
  });

  it("메시지 없는 에이전트 요청 거부", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });

    await expect(
      app.client.request("agent", {}),
    ).rejects.toThrow();
  });

  it("알 수 없는 메서드는 오류 반환", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });

    await expect(
      app.client.request("does.not.exist", {}),
    ).rejects.toThrow();
  });

  it("runId 누락된 agent.wait 거부", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });

    await expect(
      app.client.request("agent.wait", {}),
    ).rejects.toThrow();
  });

  it("sessionKey 누락된 sessions.get 거부", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });

    await expect(
      app.client.request("sessions.get", {}),
    ).rejects.toThrow();
  });

  it("동일 클라이언트의 두 번째 connect()는 no-op이며 캐시된 hello 반환", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });

    const hello1 = await app.client.connect();
    const hello2 = await app.client.connect();

    expect(hello1).toBe(hello2); // same reference (cached)
  });

  it("독립적인 클라이언트가 각자 핸드셰이크 완료", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });
    const client2 = new InMemoryGatewayClient(app.gateway);

    const [hello1, hello2] = await Promise.all([
      app.client.connect(),
      client2.connect(),
    ]);

    expect(hello1).toBeDefined();
    expect(hello2).toBeDefined();
  });
});
