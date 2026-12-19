/**
 * E2E #3 — Per-Session Serialization (P5)
 *
 * Completion criteria:
 *   - Same sessionKey: concurrent runs execute one-at-a-time (no overlap)
 *   - Different sessionKeys: runs execute in parallel
 */

import { describe, it, expect } from "vitest";
import { createSpongeApp } from "../helpers/create-app.js";
import { delay } from "../helpers/async.js";

describe("E2E: 세션별 직렬화", () => {
  it("동일 sessionKey의 두 실행은 순차적으로 실행됨 (겹침 없음)", async () => {
    const executionLog: string[] = [];

    const app = createSpongeApp({
      attemptExecutor: async ({ turn }) => {
        executionLog.push(`start:${turn}`);
        await delay(30);
        executionLog.push(`end:${turn}`);
        return { assistantText: "ok" };
      },
    });

    await app.client.connect();

    // Submit sequentially — the client does not support concurrent requests on the
    // same connection (concurrent drainOutbox() calls interleave and drop frames).
    const a1 = await app.client.request("agent", { message: "first", sessionKey: "serial" }) as Record<string, unknown>;
    const a2 = await app.client.request("agent", { message: "second", sessionKey: "serial" }) as Record<string, unknown>;

    await Promise.all([
      app.runtime.wait(a1["runId"] as string, { timeoutMs: 5_000 }),
      app.runtime.wait(a2["runId"] as string, { timeoutMs: 5_000 }),
    ]);

    // Execution must not overlap: end of first before start of second
    const startSecond = executionLog.indexOf("start:second");
    const endFirst = executionLog.indexOf("end:first");
    expect(endFirst).toBeLessThan(startSecond);
  });

  it("다른 sessionKey의 실행은 병렬로 실행됨", async () => {
    const startTimes: Record<string, number> = {};
    const endTimes: Record<string, number> = {};

    // Test parallelism at the runtime level (client doesn't support concurrent requests)
    const app = createSpongeApp({
      attemptExecutor: async ({ turn }) => {
        startTimes[turn] = Date.now();
        await delay(50);
        endTimes[turn] = Date.now();
        return { assistantText: "ok" };
      },
    });

    const r1 = app.runtime.run({ sessionKey: "lane-a", message: "a" });
    const r2 = app.runtime.run({ sessionKey: "lane-b", message: "b" });

    await Promise.all([
      app.runtime.wait(r1.runId, { timeoutMs: 5_000 }),
      app.runtime.wait(r2.runId, { timeoutMs: 5_000 }),
    ]);

    // Both started before either ended (overlapping execution)
    expect(startTimes["a"]).toBeDefined();
    expect(startTimes["b"]).toBeDefined();
    // Start of b should be before end of a (they overlapped)
    expect(startTimes["b"]).toBeLessThan(endTimes["a"]!);
  });

  it("세션 사용량이 두 완료된 실행을 올바르게 반영함", async () => {
    const app = createSpongeApp({ attemptExecutor: async () => ({ assistantText: "done" }) });

    await app.client.request("agent", { message: "run1", sessionKey: "usage-test" }, { expectFinal: true });
    await app.client.request("agent", { message: "run2", sessionKey: "usage-test" }, { expectFinal: true });

    const res = await app.client.request("sessions.get", { sessionKey: "usage-test" }) as Record<string, unknown>;
    const usage = ((res["session"] as Record<string, unknown>)["usage"] as Record<string, unknown>);

    expect(usage["totalRuns"]).toBe(2);
    expect(usage["completedRuns"]).toBe(2);
    expect(usage["failedRuns"]).toBe(0);
  });

  it("두 순차 실행 후 트랜스크립트가 올바르게 증가함", async () => {
    const app = createSpongeApp({
      attemptExecutor: async ({ turn }) => ({ assistantText: `reply:${turn}` }),
    });

    await app.client.request("agent", { message: "hello", sessionKey: "transcript-test" }, { expectFinal: true });
    await app.client.request("agent", { message: "world", sessionKey: "transcript-test" }, { expectFinal: true });

    const history = await app.client.request("chat.history", { sessionKey: "transcript-test" }) as Record<string, unknown>;
    const messages = history["messages"] as Array<Record<string, unknown>>;

    const userMessages = messages.filter((m) => m["role"] === "user");
    const assistantMessages = messages.filter((m) => m["role"] === "assistant");

    expect(userMessages.length).toBe(2);
    expect(assistantMessages.length).toBe(2);
  });

  it("동일 세션의 세 대기 실행이 순서대로 모두 완료됨", async () => {
    const order: number[] = [];
    let counter = 0;

    const app = createSpongeApp({
      attemptExecutor: async () => {
        counter += 1;
        const n = counter;
        await delay(20);
        order.push(n);
        return { assistantText: `${n}` };
      },
    });

    await app.client.connect();

    // Submit sequentially (each awaited) to guarantee queue insertion order.
    // The client does not support concurrent sendFrameAndWaitForResponse calls —
    // concurrent drainOutbox() calls can interleave and drop frames.
    // Use runtime.wait() in parallel to avoid blocking the whole test on each run.
    const accepted1 = await app.client.request("agent", { message: "m1", sessionKey: "ordered" }) as Record<string, unknown>;
    const accepted2 = await app.client.request("agent", { message: "m2", sessionKey: "ordered" }) as Record<string, unknown>;
    const accepted3 = await app.client.request("agent", { message: "m3", sessionKey: "ordered" }) as Record<string, unknown>;

    await Promise.all([
      app.runtime.wait(accepted1["runId"] as string, { timeoutMs: 5_000 }),
      app.runtime.wait(accepted2["runId"] as string, { timeoutMs: 5_000 }),
      app.runtime.wait(accepted3["runId"] as string, { timeoutMs: 5_000 }),
    ]);

    expect(order).toEqual([1, 2, 3]);
  });
});
