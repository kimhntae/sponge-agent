/**
 * T-1224 — an attempt hands its executor the conversation before this turn (`history`) and this turn (`turn`) apart.
 * The user's words go out exactly once whatever the transcript's last line is, the notes ride on the turn only, and
 * the catch-up note is used up once a run completes with it.
 */
import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import type { ContextEntry } from "../../../src/core/compaction/types.js";
import { COMPACTION_CHAR_WINDOW } from "../../../src/app/compaction/compaction-manager.js";
import { composeTurn } from "../../../src/core/sessions/turn-input.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

type Seen = { history: AttemptInput["history"]; turn: string };

const TELEGRAM_SEAT = { trust: { reach: "owner-only", trust: "live-owner" }, pinned: false, redraws: false } as const;
const CATCH_UP = "could not see the last";

function makeRuntime(extra: Partial<ConstructorParameters<typeof SpongeAgentRuntime>[0]> = {}): SpongeAgentRuntime {
  return new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger: new InMemoryStructuredLogger(),
    ...extra,
  });
}

/** How many times `text` goes out as user content in what the executor sends: history then turn. */
function sentCount(seen: Seen, text: string): number {
  const users = [...seen.history.filter((m) => m.role === "user").map((m) => m.content), seen.turn];
  return users.filter((content) => content.includes(text)).length;
}

async function answerOnCli(runtime: SpongeAgentRuntime, sessionKey: string): Promise<void> {
  const { runId } = runtime.run({
    sessionKey,
    channel: "cli",
    message: "cli 에서 한 말",
    models: ["model-a"],
    runAttempt: async () => ({ assistantText: "cli 답" }),
  });
  await runtime.wait(runId);
}

describe("이번 턴 입력 — history 와 turn (T-1224)", () => {
  it("RT-T1 실행 중 chat.inject 는 run 뒤에 붙고, 재시도의 사용자 말은 history 에 없고 turn 에 한 번 (T-1531)", async () => {
    const runtime = makeRuntime();
    const sessionKey = "project:main:inject-mid-run";
    const seen: Seen[] = [];
    let injected: Promise<void> | undefined;
    const { runId } = runtime.run({
      sessionKey,
      message: "원래 요청",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      async runAttempt({ model, history, turn }): Promise<AttemptOutput> {
        seen.push({ history, turn });
        if (model === "model-a") {
          // An operator line injected while the run is in progress: it waits behind the run (T-1531),
          // so it is not awaited here — the lane is busy with this very run.
          injected = runtime.appendUserMessage(normalizeStoreSessionKey(sessionKey), "끼어든 말");
          throw new Error("provider overloaded");
        }
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);
    await injected;

    const retry = seen[1]!;
    expect(retry.history.some((m) => m.content.includes("끼어든 말"))).toBe(false);
    expect(retry.history.some((m) => m.content.includes("원래 요청"))).toBe(false);
    expect(retry.turn.startsWith("원래 요청")).toBe(true);
    expect(sentCount(retry, "원래 요청")).toBe(1);
    const texts = runtime.getSessionTranscript(normalizeStoreSessionKey(sessionKey)).map((e) => ("text" in e ? e.text : e.role));
    expect(texts).toEqual(["원래 요청", "ok", "끼어든 말"]);
  });

  it("RT-T2 이어받기 안내가 붙은 run 이 failover 로 다시 시도돼도 두 시도 모두 사용자 말은 한 번, 기록은 원문", async () => {
    const runtime = makeRuntime();
    const sessionKey = "project:main:catch-up-failover";
    await answerOnCli(runtime, sessionKey);
    const seen: Seen[] = [];
    const { runId } = runtime.run({
      sessionKey,
      channel: "telegram",
      seat: TELEGRAM_SEAT,
      message: "텔레그램 질문",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      async runAttempt({ model, history, turn, onToolCall }): Promise<AttemptOutput> {
        seen.push({ history, turn });
        if (model === "model-a") {
          onToolCall?.("t1", "bash", { command: "date" });
          throw new Error("provider overloaded");
        }
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);

    expect(seen).toHaveLength(2);
    for (const attempt of seen) expect(sentCount(attempt, "텔레그램 질문")).toBe(1);
    expect(seen[0]!.turn).toContain(CATCH_UP);
    const [said, catchUp] = seen[0]!.turn.split("\n\n");
    expect(said).toBe("텔레그램 질문");
    expect(seen[1]!.turn.startsWith(composeTurn({ said: said!, catchUp: catchUp! }))).toBe(true);
    expect(seen[1]!.turn).toContain('bash {"command":"date"}');
    const userLines = runtime.getSessionTranscript(normalizeStoreSessionKey(sessionKey)).filter((e) => e.role === "user");
    expect(userLines.at(-1)).toMatchObject({ text: "텔레그램 질문" });
  });

  it("RT-T3 안내가 붙은 run 이 답 없이 실패하면 다음 run 에 같은 안내가 다시 붙고, 그 run 이 완료되면 소진된다 (T-1260)", async () => {
    const runtime = makeRuntime();
    const sessionKey = "project:main:catch-up-after-failure";
    await answerOnCli(runtime, sessionKey);
    const turns: string[] = [];
    const runOnTelegram = async (message: string, fail: boolean): Promise<void> => {
      const { runId } = runtime.run({
        sessionKey,
        channel: "telegram",
        seat: TELEGRAM_SEAT,
        message,
        models: ["model-a"],
        async runAttempt(input) {
          turns.push(input.turn);
          if (fail) throw new Error("provider overloaded");
          return { assistantText: "ok" };
        },
      });
      await runtime.wait(runId);
    };
    await runOnTelegram("실패할 질문", true);
    await runOnTelegram("다시 묻기", false);
    await runOnTelegram("그다음 질문", false);

    expect(turns).toHaveLength(3);
    const [failedSaid, failedNote] = turns[0]!.split("\n\n");
    expect(failedSaid).toBe("실패할 질문");
    expect(failedNote).toContain(CATCH_UP);
    expect(turns[1]).toBe(composeTurn({ said: "다시 묻기", catchUp: failedNote! }));
    expect(turns[2]).toBe("그다음 질문");
    const userLines = runtime.getSessionTranscript(normalizeStoreSessionKey(sessionKey)).filter((e) => e.role === "user");
    expect(userLines.map((e) => e.text)).toContain("실패할 질문");
  });

  it("RT-T4 안내가 붙은 run 이 완료되면 다음 run 에는 안내가 없다 — 한 번만", async () => {
    const runtime = makeRuntime();
    const sessionKey = "project:main:catch-up-once-told";
    await answerOnCli(runtime, sessionKey);
    const turns: string[] = [];
    for (const message of ["첫 질문", "둘째 질문"]) {
      const { runId } = runtime.run({
        sessionKey,
        channel: "telegram",
        seat: TELEGRAM_SEAT,
        message,
        models: ["model-a"],
        async runAttempt(input) {
          turns.push(input.turn);
          return { assistantText: "ok" };
        },
      });
      await runtime.wait(runId);
    }
    expect(turns[0]).toContain(CATCH_UP);
    expect(turns[1]).toBe("둘째 질문");
  });

  it("RT-T5 overflow 압축의 입력과 재시도 history 에 이번 턴이 없고, 재시도 turn 은 첫 시도와 같다", async () => {
    const summarised: ContextEntry[][] = [];
    const manager = new CompactionManager({
      strategy: {
        summarise: async (entries) => {
          summarised.push(entries);
          return [{ role: "assistant", content: "요약" }];
        },
      },
    });
    const seen: Seen[] = [];
    const runtime = makeRuntime({
      compactionManager: manager,
      attemptExecutor: async ({ history, turn }) => {
        seen.push({ history, turn });
        if (seen.length === 1) throw new Error("context length exceeded");
        return { assistantText: "retry ok" };
      },
    });
    const sessionKey = "project:main:overflow-turn";
    const before = runtime.run({ sessionKey, message: "앞 질문", models: ["model-a"], runAttempt: async () => ({ assistantText: "앞 답" }) });
    await runtime.wait(before.runId);
    const { runId } = runtime.run({ sessionKey, message: "지금 질문", models: ["model-a"] });
    await runtime.wait(runId);

    expect(seen).toHaveLength(2);
    expect(summarised).toHaveLength(1);
    expect(summarised[0]!.some((e) => String(e.content).includes("지금 질문"))).toBe(false);
    expect(seen[1]!.history.some((m) => m.content.includes("지금 질문"))).toBe(false);
    expect(seen[1]!.turn).toBe(seen[0]!.turn);
    expect(seen[1]!.turn).toBe("지금 질문");
  });

  it("RT-T6 auto 압축의 요약 입력에 답한 run 의 user 줄·도구 줄이 있고 답 없음 알림은 없다", async () => {
    const summarised: ContextEntry[][] = [];
    const manager = new CompactionManager({
      strategy: {
        summarise: async (entries) => {
          summarised.push(entries);
          return [{ role: "assistant", content: "요약" }];
        },
      },
    });
    const runtime = makeRuntime({
      compactionManager: manager,
      resolveContextWindow: () => 1_000,
    });
    const { runId } = runtime.run({
      sessionKey: "project:main:auto-compact-turn",
      message: "도구 쓰는 요청",
      models: ["model-a"],
      async runAttempt({ onToolCall, onToolResult }): Promise<AttemptOutput> {
        onToolCall?.("t1", "bash", { command: "date" });
        onToolResult?.("t1", "오늘", false);
        return { assistantText: "답", usage: { inputTokens: 1, outputTokens: 1, model: "model-a", contextOccupiedTokens: 990 } };
      },
    });
    await runtime.wait(runId);

    expect(summarised).toHaveLength(1);
    const text = summarised[0]!.map((e) => String(e.content)).join("\n");
    expect(text).toContain("도구 쓰는 요청");
    expect(text).toContain("[tool use: bash(");
    expect(text).not.toContain(MODEL_COPY.messages.unansweredRun.notice);
  });

  it("RT-T7 안내만 붙은 단일 시도 — turn 은 원문 뒤에 안내, history 끝은 이전 run 의 답", async () => {
    const runtime = makeRuntime();
    const sessionKey = "project:main:catch-up-single";
    await answerOnCli(runtime, sessionKey);
    let seen: Seen | undefined;
    const { runId } = runtime.run({
      sessionKey,
      channel: "telegram",
      seat: TELEGRAM_SEAT,
      message: "텔레그램 질문",
      models: ["model-a"],
      async runAttempt({ history, turn }) {
        seen = { history, turn };
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);
    expect(seen!.turn).toMatch(/^텔레그램 질문\n\n.*could not see/s);
    expect(seen!.history.at(-1)).toEqual({ role: "assistant", content: "cli 답" });
  });
});

describe("실행의 날짜는 모든 시도에 같은 값으로 간다 (T-2027)", () => {
  const dates: ReadonlyArray<NonNullable<AttemptInput["runDate"]>> = [{ atMs: 1_797_000_000_000 }, "in-message"];

  it.each([...dates, undefined].map((runDate) => ({ runDate })))("CD-11 다른 모델로 넘어간 시도에도 — $runDate", async ({ runDate }) => {
    const runtime = makeRuntime();
    const seen: Array<AttemptInput["runDate"]> = [];
    const { runId } = runtime.run({
      sessionKey: "project:main:run-date-failover",
      message: "질문",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      ...(runDate !== undefined ? { runDate } : {}),
      async runAttempt(input): Promise<AttemptOutput> {
        seen.push(input.runDate);
        if (input.model === "model-a") throw new Error("provider overloaded");
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId);
    expect(seen).toEqual([runDate, runDate]);
  });

  it.each(dates.flatMap((runDate) => [{ runDate, summary: "요약" }, { runDate, summary: null }]))(
    "CD-12 압축하고 다시 보내는 시도에도 — 요약 $summary(없으면 hardClear) · $runDate",
    async ({ runDate, summary }) => {
      const manager = new CompactionManager({
        strategy: {
          summarise: async () => (summary === null ? null : [{ role: "assistant", content: summary }]),
        },
      });
      const seen: Array<AttemptInput["runDate"]> = [];
      const runtime = makeRuntime({
        compactionManager: manager,
        attemptExecutor: async (input) => {
          seen.push(input.runDate);
          if (seen.length === 1) throw new Error("context length exceeded");
          return { assistantText: "retry ok" };
        },
      });
      const sessionKey = "project:main:run-date-overflow";
      // Long enough for hard clear to drop something when there is no summary.
      for (const i of [1, 2, 3, 4]) {
        await runtime.appendUserMessage(normalizeStoreSessionKey(sessionKey), `q${i} ${"x".repeat(COMPACTION_CHAR_WINDOW / 6)}`);
        await runtime.appendAssistantMessage(normalizeStoreSessionKey(sessionKey), `a${i}`);
      }
      const { runId } = runtime.run({ sessionKey, message: "지금 질문", models: ["model-a"], runDate });
      await runtime.wait(runId);
      expect(seen).toEqual([runDate, runDate]);
    },
  );
});
