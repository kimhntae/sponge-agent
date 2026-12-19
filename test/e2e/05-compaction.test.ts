/**
 * E2E #5 — Compaction / Overflow Recovery (P9)
 *
 * Completion criteria:
 *   - Context overflow errors are correctly detected
 *   - A run that hits overflow on attempt 1 can recover on attempt 2
 *   (token estimates and pruning are unit-tested in test/core/compaction/)
 */

import { describe, it, expect } from "vitest";
import { createSpongeApp } from "../helpers/create-app.js";
import { isContextOverflowError } from "../../src/core/compaction/overflow.js";
import { SpongeAgentRuntime } from "../../src/app/agent/runtime.js";
import { COMPACTION_CHAR_WINDOW, CompactionManager } from "../../src/app/compaction/compaction-manager.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import { InMemorySessionStore } from "../helpers/in-memory-session-store.js";

describe("E2E: 컴팩션 / 오버플로우 복구", () => {
  // ── overflow error detection ──────────────────────────────────────────────

  it("isContextOverflowError가 알려진 오버플로우 메시지를 감지", () => {
    const patterns = [
      "context length exceeded",
      "context_length_exceeded",
      "context window is too large",
      "too many tokens in the input",
      "maximum context reached",
      "prompt is too long",
      "tokens exceed the limit",
      "reduce the length of your input",
      "input too large",
    ];

    for (const msg of patterns) {
      expect(isContextOverflowError(new Error(msg))).toBe(true);
    }
  });

  // ── runtime overflow recovery ─────────────────────────────────────────────

  it("run이 오버플로우에서 복구: 1번 시도 실패, 2번 시도 성공", async () => {
    const app = createSpongeApp({
      attemptExecutor: async ({ attempt }) => {
        if (attempt === 1) {
          throw new Error("context length exceeded — please reduce your input");
        }
        return { assistantText: "recovered" };
      },
    });

    const { runId } = app.runtime.run({
      sessionKey: "overflow-recovery",
      message: "big context",
      maxAttempts: 2,
    });

    const result = await app.runtime.wait(runId, { timeoutMs: 5_000 });
    expect(result.status).toBe("complete");
  });

  it("T13 (T-136) 압축 뒤 overflow + 요약 실패 → hardClear 재시도 사본에 요약 seed 가 남고 run 이 완료된다", async () => {
    const KEY = "project:cli:hardclear-seed-e2e";
    const summaries: Array<string | null> = ["이전 대화 요약", null];
    const transcripts: Array<ReadonlyArray<{ role: string; content: string }> | undefined> = [];
    let attempts = 0;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: new InMemoryStructuredLogger(),
      compactionManager: new CompactionManager({
        strategy: {
          summarise: async () => {
            const next = summaries.shift() ?? null;
            return next === null ? null : [{ role: "assistant", content: next }];
          },
        },
      }),
      attemptExecutor: async (params) => {
        attempts += 1;
        transcripts.push(params.history);
        if (attempts === 1) throw new Error("context length exceeded");
        return { assistantText: "recovered" };
      },
    });
    const app = createSpongeApp({ runtime });

    app.runtime.appendUserMessage(normalizeStoreSessionKey(KEY), "q0");
    app.runtime.appendAssistantMessage(normalizeStoreSessionKey(KEY), "a0");
    expect(await app.runtime.compactSession(normalizeStoreSessionKey(KEY))).toMatchObject({ ok: true, compacted: true });
    // Long questions push the copy past half the fixed char window, so the retry hard-clears.
    for (const i of [1, 2, 3, 4]) {
      app.runtime.appendUserMessage(normalizeStoreSessionKey(KEY), `q${i} ${"x".repeat(COMPACTION_CHAR_WINDOW / 6)}`);
      app.runtime.appendAssistantMessage(normalizeStoreSessionKey(KEY), `a${i}`);
    }

    const events: Array<{ runId: string; phase: unknown }> = [];
    // Run phases span several streams (`lifecycle`, `run.started`, `run.completed`); keep every event with a phase.
    app.runtime.onEvent((event) => {
      const phase = (event.data as { phase?: unknown }).phase;
      if (phase !== undefined) events.push({ runId: event.runId, phase });
    });

    const { runId } = app.runtime.run({ sessionKey: KEY, message: "새 질문" });
    const result = await app.runtime.wait(runId, { timeoutMs: 5_000 });

    expect(result.status).toBe("complete");
    expect(transcripts[1]?.slice(0, 2).map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(transcripts[1]?.[1]?.content).toBe("이전 대화 요약");
    // Lifecycle stays on one runId and ends in complete (CLAUDE.md failure condition).
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.runId === runId)).toBe(true);
    expect(events.at(-1)?.phase).toBe("complete");
  });

  it("모든 시도에서 오버플로우 시 run이 오류 상태로 실패", async () => {
    const app = createSpongeApp({
      attemptExecutor: async () => {
        throw new Error("context length exceeded");
      },
    });

    const { runId } = app.runtime.run({
      sessionKey: "overflow-exhaust",
      message: "too big",
      maxAttempts: 2,
    });

    const result = await app.runtime.wait(runId, { timeoutMs: 5_000 });
    expect(result.status).toBe("error");
  });

  it("완료된 run 후 세션 사용량이 업데이트됨", async () => {
    const app = createSpongeApp({
      attemptExecutor: async () => ({ assistantText: "hello world" }),
    });

    await app.client.request("agent", { message: "count tokens", sessionKey: "token-track" }, { expectFinal: true });

    const res = await app.client.request("sessions.get", { sessionKey: "token-track" }) as Record<string, unknown>;
    expect(res["status"]).toBe("ok");
    const usage = ((res["session"] as Record<string, unknown>)["usage"] as Record<string, unknown>);
    expect(usage["assistantMessages"]).toBeGreaterThan(0);
  });
});
