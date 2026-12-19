// T-229 — a scheduled result kept in a conversation is written after the work already in that session's lane.
// Pass bar: run 20261028_cron-run-visibility design §5 LR-A1–A3, LR-E5.
import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { buildHistoryMessages } from "../../../src/app/agent/transcript-history.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import type { TranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const KEY = normalizeStoreSessionKey("project:crawl:tg:7:topic:377");
const CRON_TEXT = "[Scheduled run result — job \"수집\" (cron:a), fired …, ended: completed]\n\n⏰ [crawl] 수집\n\n실패";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("SpongeAgentRuntime.appendAfterSessionWork (T-229)", () => {
  it("T-229 LR-A1 진행 중인 run 의 줄(user·tool·assistant) 전부 뒤에 쓰고, 이벤트는 내지 않는다", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: new InMemoryStructuredLogger() });
    const events: string[] = [];
    const eventRunIds: string[] = [];
    runtime.onEvent((e) => {
      events.push(e.stream);
      eventRunIds.push(e.runId);
    });
    const gate = deferred();
    let attempts = 0;
    const { runId } = runtime.run({
      sessionKey: KEY,
      message: "왜 실패했지?",
      models: ["m"],
      maxAttempts: 3,
      async runAttempt({ onToolCall, onToolResult }) {
        attempts += 1;
        if (attempts === 1) {
          await gate.promise;
          // Tool lines are written as each tool ends, through the executor callbacks (T-1208).
          onToolCall?.("read-1", "read_file", { path: "a" });
          onToolResult?.("read-1", "x", false);
          throw new Error("attempt ended without an answer");
        }
        return { assistantText: "답" };
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const before = events.length;
    const appended = runtime.appendAfterSessionWork(KEY, CRON_TEXT, "cron-result-a-1");
    gate.resolve();
    await runtime.wait(runId);
    await appended;

    const roles = runtime.getSessionTranscript(KEY).map((e) => (e.role === "assistant" ? `assistant:${e.text}` : e.role));
    expect(roles).toEqual(["user", "tool", "assistant:답", `assistant:${CRON_TEXT}`]);
    // Only the run's own events: the append itself emits none.
    const runEvents = eventRunIds.filter((id) => id === runId).length;
    expect(events.length).toBe(runEvents);
    expect(before).toBeGreaterThan(0);
  });

  it("T-229 LR-A2 대기 run 이 있으면 넣은 순서대로 — 먼저 넣은 run 이 먼저", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: new InMemoryStructuredLogger() });
    const gate = deferred();
    const first = runtime.run({
      sessionKey: KEY,
      message: "첫째",
      models: ["m"],
      async runAttempt() {
        await gate.promise;
        return { assistantText: "첫 답" };
      },
    });
    const second = runtime.run({
      sessionKey: KEY,
      message: "둘째",
      models: ["m"],
      async runAttempt() {
        return { assistantText: "둘 답" };
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const appended = runtime.appendAfterSessionWork(KEY, CRON_TEXT, "cron-result-a-1");
    gate.resolve();
    await runtime.wait(first.runId);
    await runtime.wait(second.runId);
    await appended;
    const texts = runtime.getSessionTranscript(KEY).map((e) => ("text" in e ? e.text : e.role));
    expect(texts).toEqual(["첫째", "첫 답", "둘째", "둘 답", CRON_TEXT]);
  });

  it("T-229 LR-A3 쓰기가 실패하면 reject + 경고 1건, 같은 lane 의 다음 작업은 그대로 돈다", async () => {
    const logger = new InMemoryStructuredLogger();
    let failNext = true;
    const writer: TranscriptWriter = {
      append: () => {
        if (failNext) {
          failNext = false;
          throw new Error("disk full");
        }
      },
      appendDebugPrompt: () => undefined,
      resolvePath: () => "/dev/null",
      load: () => ({ entries: [], newerLines: 0 }),
    } as unknown as TranscriptWriter;
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger, transcriptWriter: writer });
    await expect(runtime.appendAfterSessionWork(KEY, CRON_TEXT, "cron-result-a-1")).rejects.toThrow("disk full");
    expect(logger.snapshot().filter((e) => e.event === "runtime.append_after_session_work.failed")).toHaveLength(1);
    const { runId } = runtime.run({
      sessionKey: KEY,
      message: "다음",
      models: ["m"],
      async runAttempt() {
        return { assistantText: "됨" };
      },
    });
    const done = (await runtime.wait(runId)) as Record<string, unknown>;
    expect(done["status"]).toBe("complete");
  });

  it("T-229 LR-E5 다음 턴 맥락에 크론 줄이 assistant 메시지로 그대로 남는다 — 앞 run 의 도구 기록에 접히지 않는다", () => {
    const messages = buildHistoryMessages(
      [
        { role: "user", text: "q", runId: "r1", at: "t" },
        { role: "tool", toolName: "read_file", input: {}, result: "x", runId: "r1", at: "t" },
        { role: "assistant", text: "a", runId: "r1", at: "t" },
        { role: "assistant", text: CRON_TEXT, runId: "cron-result-a-1", at: "t" },
      ] as never,
      null,
    );
    expect(messages.at(-1)).toEqual({ role: "assistant", content: CRON_TEXT });
    // T-1497: sponge's notice turn sits between the record and the answer before it; the tool record stays with its request.
    expect(messages.at(-2)).toEqual({ role: "user", content: MODEL_COPY.messages.scheduledResultRecord.notice });
    expect(messages.at(-3)).toEqual({ role: "assistant", content: "a" });
    expect(messages.at(-4)?.content).toContain("read_file");
  });
});
