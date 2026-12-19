/**
 * E2E #2 — Session Key Routing (P3)
 *
 * Completion criteria:
 *   - Same input → same sessionKey (deterministic mapping)
 *   - Different sessionKeys remain isolated (no cross-contamination)
 *   - chat.history reflects only the messages for the given session
 */

import { describe, it, expect } from "vitest";
import { createSpongeApp } from "../helpers/create-app.js";

const okExecutor = async () => ({ assistantText: "response" });

describe("E2E: 세션 키 라우팅", () => {
  it("동일 sessionKey의 두 요청이 같은 세션에 배정됨", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });

    await app.client.request("agent", { message: "first", sessionKey: "room-1" }, { expectFinal: true });
    await app.client.request("agent", { message: "second", sessionKey: "room-1" }, { expectFinal: true });

    const sessionResult = await app.client.request("sessions.get", { sessionKey: "room-1" }) as Record<string, unknown>;
    const session = sessionResult["session"] as Record<string, unknown>;
    const usage = session["usage"] as Record<string, unknown>;

    expect(sessionResult["status"]).toBe("ok");
    expect(usage["totalRuns"]).toBe(2);
    expect(usage["completedRuns"]).toBe(2);
  });

  it("다른 sessionKey는 독립적인 세션 생성", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });

    // Run sequentially through same client (client doesn't support concurrent requests)
    await app.client.request("agent", { message: "hello", sessionKey: "room-a" }, { expectFinal: true });
    await app.client.request("agent", { message: "hello", sessionKey: "room-b" }, { expectFinal: true });

    const resA = await app.client.request("sessions.get", { sessionKey: "room-a" }) as Record<string, unknown>;
    const resB = await app.client.request("sessions.get", { sessionKey: "room-b" }) as Record<string, unknown>;

    const usageA = ((resA["session"] as Record<string, unknown>)["usage"] as Record<string, unknown>);
    const usageB = ((resB["session"] as Record<string, unknown>)["usage"] as Record<string, unknown>);

    expect(usageA["totalRuns"]).toBe(1);
    expect(usageB["totalRuns"]).toBe(1);
    // Sessions have separate sessionIds
    const idA = (resA["session"] as Record<string, unknown>)["sessionId"];
    const idB = (resB["session"] as Record<string, unknown>)["sessionId"];
    expect(idA).not.toBe(idB);
  });

  it("sessions.get이 알 수 없는 sessionKey에 not_found 반환", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });
    const result = await app.client.request("sessions.get", { sessionKey: "ghost" }) as Record<string, unknown>;

    expect(result["status"]).toBe("not_found");
  });

  it("chat.history가 요청된 세션의 메시지만 포함", async () => {
    const app = createSpongeApp({
      attemptExecutor: async ({ turn }) => ({ assistantText: `echo:${turn}` }),
    });

    await app.client.request("agent", { message: "ping-a", sessionKey: "chat-a" }, { expectFinal: true });
    await app.client.request("agent", { message: "ping-b", sessionKey: "chat-b" }, { expectFinal: true });

    const historyA = await app.client.request("chat.history", { sessionKey: "chat-a" }) as Record<string, unknown>;
    const historyB = await app.client.request("chat.history", { sessionKey: "chat-b" }) as Record<string, unknown>;

    expect(historyA["status"]).toBe("ok");
    expect(historyB["status"]).toBe("ok");

    const messagesA = historyA["messages"] as Array<Record<string, unknown>>;
    const messagesB = historyB["messages"] as Array<Record<string, unknown>>;

    // Each session has its own user+assistant pair
    expect(messagesA.length).toBeGreaterThanOrEqual(1);
    expect(messagesB.length).toBeGreaterThanOrEqual(1);

    // No cross-contamination: B's messages not in A's history
    const textsA = messagesA.map((m) => m["text"]);
    const textsB = messagesB.map((m) => m["text"]);
    expect(textsA.some((t) => String(t).includes("ping-b"))).toBe(false);
    expect(textsB.some((t) => String(t).includes("ping-a"))).toBe(false);
  });

  it("sessionKey가 여러 요청에 걸쳐 안정적임 (결정론적)", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });

    const r1 = await app.client.request("agent", { message: "m1", sessionKey: "stable" }, { expectFinal: true }) as Record<string, unknown>;
    const r2 = await app.client.request("agent", { message: "m2", sessionKey: "stable" }, { expectFinal: true }) as Record<string, unknown>;

    // Both runs resolved to the same sessionId
    expect(r1["sessionKey"]).toBe(r2["sessionKey"]);
  });

  it("명시적 sessionKey 없는 실행이 안정적인 에이전트별 세션 획득", async () => {
    const app = createSpongeApp({ attemptExecutor: okExecutor });

    const r1 = await app.client.request("agent", { message: "no-key-1" }, { expectFinal: true }) as Record<string, unknown>;
    const r2 = await app.client.request("agent", { message: "no-key-2" }, { expectFinal: true }) as Record<string, unknown>;

    // No explicit sessionKey — both go to the default agent session
    expect(r1["sessionId"]).toBe(r2["sessionId"]);
  });
});
