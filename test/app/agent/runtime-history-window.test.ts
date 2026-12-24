/**
 * T-1862 — the runtime cuts the history window `historyStep` turns at a time, and the attempt path and the compaction
 * manager's path render the same window (design 20261204_t1862-resume-history-window §5 R1).
 */
import { describe, expect, it, onTestFinished } from "vitest";
import { AgentService } from "../../../src/app/agent/agent-service.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { planCliSession, recordAfterSuccess, type CliSessionRecord } from "../../../src/adapters/providers/claudecode/cli-session.js";
import { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { AttemptInput } from "../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../helpers/temp-dir.js";
import { splitToolRecord } from "../../helpers/tool-record.js";

type History = AttemptInput["history"];

/** Runs `turns` conversation turns and returns the history each attempt was given, in order. */
async function converse(runtime: SpongeAgentRuntime, turns: number): Promise<History[]> {
  const seen: History[] = [];
  for (let i = 0; i < turns; i++) {
    const { runId } = runtime.run({
      sessionKey: "project:main:window",
      message: `q${i}`,
      models: ["model-a"],
      runAttempt: async ({ history }) => {
        seen.push(history);
        return { assistantText: `a${i}` };
      },
    });
    await runtime.wait(runId);
  }
  return seen;
}

function makeRuntime(withCompaction: boolean): SpongeAgentRuntime {
  return new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger: new InMemoryStructuredLogger(),
    historyLimit: 20,
    historyStep: 5,
    ...(withCompaction
      ? { compactionManager: new CompactionManager({ strategy: { summarise: async () => [{ role: "assistant", content: "요약" }] } }) }
      : {}),
  });
}

describe("기록 창을 묶음으로 자른다 — runtime (T-1862)", () => {
  it("R1 압축 관리자를 거친 attempt 와 거치지 않은 attempt 가 같은 창을 받는다 — 한도를 넘으면 5턴씩", async () => {
    const plain = await converse(makeRuntime(false), 26);
    const viaCompaction = await converse(makeRuntime(true), 26);
    expect(viaCompaction).toEqual(plain);

    const firstUser = (h: History) => h.find((m) => m.role === "user")?.content;
    // Turn 21 (index 20): 21 user lines with this one, 5 dropped → the history starts at q5 and holds q5..q19.
    expect(firstUser(plain[20]!)).toBe("q5");
    expect(plain[20]).toHaveLength(30);
    // Turns 22..25 keep that start and grow by two each.
    for (let i = 21; i <= 24; i++) {
      expect(firstUser(plain[i]!)).toBe("q5");
      expect(plain[i]!.slice(0, plain[i - 1]!.length)).toEqual(plain[i - 1]);
      expect(plain[i]).toHaveLength(plain[i - 1]!.length + 2);
    }
    // Turn 26 cuts the next five.
    expect(firstUser(plain[25]!)).toBe("q10");
  });
});

describe("예약 run 은 지난 회차의 도구 줄을 흔적으로 싣는다 — runtime (T-1920·T-2020)", () => {
  /** Two runs in one session, the first running a tool; returns the history the second run's attempt was given. */
  async function secondRunHistory(runtime: SpongeAgentRuntime, pastToolLines: "trace" | undefined, pastResult = "지난 도구 결과"): Promise<History> {
    const sessionKey = "project:main:cron:daily";
    const first = runtime.run({
      sessionKey,
      message: "어제 요청",
      models: ["model-a"],
      ...(pastToolLines !== undefined ? { pastToolLines } : {}),
      runAttempt: async ({ onToolCall, onToolResult }) => {
        onToolCall?.("c1", "web_fetch", { url: "https://example.test/past" });
        onToolResult?.("c1", pastResult, false);
        return { assistantText: "어제 답" };
      },
    });
    await runtime.wait(first.runId);
    let seen: History = [];
    const second = runtime.run({
      sessionKey,
      message: "오늘 요청",
      models: ["model-a"],
      ...(pastToolLines !== undefined ? { pastToolLines } : {}),
      runAttempt: async ({ history }) => {
        seen = history;
        return { assistantText: "오늘 답" };
      },
    });
    await runtime.wait(second.runId);
    return seen;
  }

  it("C5 pastToolLines 없이 낸 run 은 지난 run 의 도구 줄을 그대로 싣는다", async () => {
    const text = JSON.stringify(await secondRunHistory(makeRuntime(false), undefined));
    expect(text).toContain("web_fetch");
    expect(text).toContain("지난 도구 결과");
  });

  it("C6 TR-14 \"trace\" run 은 압축 경로와 아닌 경로가 같은 기록을 받고, 지난 도구 줄은 흔적이다", async () => {
    const plain = await secondRunHistory(makeRuntime(false), "trace", "지난 결과 ".repeat(200));
    const viaCompaction = await secondRunHistory(makeRuntime(true), "trace", "지난 결과 ".repeat(200));
    const withoutRef = (history: History) => JSON.stringify(history).replace(/ref [A-Za-z0-9_-]{8}#/g, "ref R#");
    expect(withoutRef(viaCompaction)).toEqual(withoutRef(plain));
    expect(plain.map((m) => m.role)).toEqual(["user", "assistant"]);
    const { text, lines } = splitToolRecord(plain[0]!.content);
    expect(text).toBe("어제 요청");
    expect(lines).toMatch(/^\[tool use: web_fetch\(\{"url":"https:\/\/example\.test\/past"\}\) → result: \(1200 chars, .* ref \S+#1\)\]$/);
    expect(plain[0]!.content).not.toContain("지난 결과");
    expect(plain[1]!.content).toBe("어제 답");
  });
});

describe("sponge 기록 줄은 턴과 따로 최근 것만 모델에 간다 — runtime (T-1934)", () => {
  const SESSION = "project:main:records";
  const NOTICE_PREFIX = "[System notice]";

  function recordRuntime(options: { records: boolean; compaction?: boolean }): SpongeAgentRuntime {
    return new SpongeAgentRuntime({
      sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: new InMemoryStructuredLogger(),
      historyLimit: 20,
      historyStep: 5,
      ...(options.records ? { recordedLineLimit: 10, recordedLineStep: 5 } : {}),
      ...(options.compaction
        ? { compactionManager: new CompactionManager({ strategy: { summarise: async () => [{ role: "assistant", content: "요약" }] } }) }
        : {}),
    });
  }

  async function ask(runtime: SpongeAgentRuntime, sessionKey: string, message: string): Promise<History> {
    let seen: History = [];
    const { runId } = runtime.run({
      sessionKey,
      message,
      models: ["model-a"],
      runAttempt: async ({ history }) => {
        seen = history;
        return { assistantText: `답 ${message}` };
      },
    });
    await runtime.wait(runId);
    return seen;
  }

  async function record(runtime: SpongeAgentRuntime, sessionKey: string, i: number): Promise<void> {
    await runtime.appendAssistantMessage(normalizeStoreSessionKey(sessionKey), `예약 결과 ${i}`, {
      idempotencyKey: `cron-result-cron:j1-${i}`,
    });
  }

  /** One turn, then `count` scheduled results sponge records, then one more turn; returns that last attempt's history. */
  async function historyAfterRecords(runtime: SpongeAgentRuntime, count: number): Promise<History> {
    await ask(runtime, SESSION, "처음");
    for (let i = 0; i < count; i++) await record(runtime, SESSION, i);
    return ask(runtime, SESSION, "마지막");
  }

  const recordsIn = (history: History): string[] =>
    history.filter((m) => m.role === "assistant" && m.content.startsWith("예약 결과")).map((m) => m.content);

  it("W1 기록 줄 16개가 든 대화 — attempt 에는 최근 6줄만 간다", async () => {
    const history = await historyAfterRecords(recordRuntime({ records: true }), 16);
    expect(recordsIn(history)).toEqual(Array.from({ length: 6 }, (_, i) => `예약 결과 ${10 + i}`));
    expect(history.filter((m) => m.content.startsWith(NOTICE_PREFIX))).toHaveLength(6);
  });

  it("W2 압축 관리자를 거친 attempt 도 같은 기록 줄을 받는다", async () => {
    const plain = await historyAfterRecords(recordRuntime({ records: true }), 16);
    const viaCompaction = await historyAfterRecords(recordRuntime({ records: true, compaction: true }), 16);
    expect(viaCompaction).toEqual(plain);
  });

  it("W3 옵션이 없으면 기록 줄을 전부 보낸다 (지금 동작)", async () => {
    const history = await historyAfterRecords(recordRuntime({ records: false }), 40);
    expect(recordsIn(history)).toHaveLength(40);
  });

  it("W4 기록 줄 한도는 턴 창을 바꾸지 않는다 — 25턴에서 실린 사용자 턴이 같다", async () => {
    const converseWithRecords = async (runtime: SpongeAgentRuntime): Promise<History> => {
      let last: History = [];
      for (let i = 0; i < 25; i++) {
        last = await ask(runtime, SESSION, `q${i}`);
        await record(runtime, SESSION, i);
      }
      return last;
    };
    const on = await converseWithRecords(recordRuntime({ records: true }));
    const off = await converseWithRecords(recordRuntime({ records: false }));
    const userTurns = (h: History) => h.filter((m) => m.role === "user" && !m.content.startsWith(NOTICE_PREFIX)).map((m) => m.content);
    expect(userTurns(on)).toEqual(userTurns(off));
    expect(recordsIn(on).length).toBeLessThanOrEqual(10);
    expect(recordsIn(off).length).toBeGreaterThan(10);
  });

  it("W5 예약 run 은 기록 줄을 자른 뒤에도 지난 도구 줄을 흔적으로만 싣는다", async () => {
    const runtime = recordRuntime({ records: true });
    const sessionKey = "project:main:cron:daily";
    const first = runtime.run({
      sessionKey,
      message: "어제 요청",
      models: ["model-a"],
      pastToolLines: "trace",
      runAttempt: async ({ onToolCall, onToolResult }) => {
        onToolCall?.("c1", "web_fetch", { url: "https://example.test/past" });
        onToolResult?.("c1", "지난 도구 결과 ".repeat(100), false);
        return { assistantText: "어제 답" };
      },
    });
    await runtime.wait(first.runId);
    for (let i = 0; i < 16; i++) await record(runtime, sessionKey, i);
    let seen: History = [];
    const second = runtime.run({
      sessionKey,
      message: "오늘 요청",
      models: ["model-a"],
      pastToolLines: "trace",
      runAttempt: async ({ history }) => {
        seen = history;
        return { assistantText: "오늘 답" };
      },
    });
    await runtime.wait(second.runId);
    expect(JSON.stringify(seen)).not.toContain("지난 도구 결과");
    expect(JSON.stringify(seen)).toContain("[tool use: web_fetch(");
    expect(recordsIn(seen)).toHaveLength(6);
  });

  it("W6 자른 뒤에도 기록(transcript)은 그대로다", async () => {
    const runtime = recordRuntime({ records: true });
    await historyAfterRecords(runtime, 16);
    const transcript = runtime.getSessionTranscript(normalizeStoreSessionKey(SESSION));
    expect(transcript.filter((e) => e.runId.startsWith("cron-result-"))).toHaveLength(16);
  });

  it("W7 화면 복원 조회(getChatHistory turns)는 기록 줄을 자르지 않는다", async () => {
    const runtime = recordRuntime({ records: true });
    await historyAfterRecords(runtime, 16);
    const service = new AgentService({ logger: new InMemoryStructuredLogger(), runtime });
    const result = service.getChatHistory(SESSION, { includeTools: true, turns: 20 });
    expect(result.messages.filter((e) => e.runId.startsWith("cron-result-"))).toHaveLength(16);
  });
});

describe("오래된 턴의 도구 줄은 흔적으로 간다 — runtime (T-2022)", () => {
  const RESULT = "결과 본문 ".repeat(200);

  function traceRuntime(compaction: boolean, stored: { sessions: InMemorySessionStore; record?: JsonlTranscriptWriter } = { sessions: new InMemorySessionStore() }): SpongeAgentRuntime {
    return new SpongeAgentRuntime({
      sessionStore: stored.sessions,
      ...(stored.record ? { transcriptWriter: stored.record } : {}),
      locale: "ko",
      logger: new InMemoryStructuredLogger(),
      historyLimit: 20,
      historyStep: 5,
      wholeToolTurns: 10,
      ...(compaction
        ? { compactionManager: new CompactionManager({ strategy: { summarise: async () => [{ role: "assistant", content: "요약" }] } }) }
        : {}),
    });
  }

  async function toolTurns(runtime: SpongeAgentRuntime, turns: number, options: { tools?: boolean; trace?: boolean; from?: number } = {}): Promise<History[]> {
    const seen: History[] = [];
    const from = options.from ?? 0;
    for (let i = from; i < from + turns; i++) {
      const { runId } = runtime.run({
        sessionKey: "project:main:traces",
        message: `q${i}`,
        models: ["model-a"],
        ...(options.trace === true ? { pastToolLines: "trace" as const } : {}),
        runAttempt: async ({ history, onToolCall, onToolResult }) => {
          seen.push(history);
          if (options.tools !== false) {
            onToolCall?.(`c${i}`, "bash", { i });
            onToolResult?.(`c${i}`, RESULT, false);
          }
          return { assistantText: `a${i}` };
        },
      });
      await runtime.wait(runId);
    }
    return seen;
  }
  const tracesIn = (history: History): number => history.filter((m) => m.content.includes("left out here to save space")).length;
  const wholeIn = (history: History): number => history.filter((m) => m.content.includes("결과 본문")).length;
  const withoutRefs = (histories: History[]): string => JSON.stringify(histories).replace(/ref [A-Za-z0-9_-]{8}#/g, "ref R#");

  it("TR-13 압축 경로와 아닌 경로가 턴마다 같은 기록을 받고, 다시 뜬 runtime 도 같은 경계다", async () => {
    const dataDir = await makeTempDirAsync("sponge-trace-window-");
    onTestFinished(() => cleanupDirAsync(dataDir));
    const sessions = new InMemorySessionStore();
    const writer = () => new JsonlTranscriptWriter({ dataDir, logger: new InMemoryStructuredLogger(), debugEnabled: false });
    const firstWriter = writer();
    const plain = await toolTurns(traceRuntime(false, { sessions, record: firstWriter }), 26);
    await firstWriter.settle();
    expect(withoutRefs(await toolTurns(traceRuntime(true), 26))).toEqual(withoutRefs(plain));
    expect([9, 10, 15, 20, 25].map((i) => [tracesIn(plain[i]!), wholeIn(plain[i]!)])).toEqual([[0, 9], [5, 5], [10, 5], [10, 5], [10, 5]]);

    const secondWriter = writer();
    const restarted = traceRuntime(false, { sessions, record: secondWriter });
    const transcript = restarted.getSessionTranscript(normalizeStoreSessionKey("project:main:traces"));
    const toolLines = transcript.filter((e) => e.role === "tool");
    expect(toolLines).toHaveLength(26);
    for (const line of toolLines) {
      expect(line).not.toHaveProperty("asTrace");
      expect(line).toMatchObject({ result: RESULT });
    }
    const [next] = await toolTurns(restarted, 1, { from: 26 });
    await secondWriter.settle();
    expect(next!.slice(0, plain[25]!.length)).toEqual(plain[25]);
  });

  it("TR-15 예약은 12회차에서도 지난 회차의 도구 줄이 전부 흔적이고 두 경로가 같다", async () => {
    const plain = await toolTurns(traceRuntime(false), 12, { trace: true });
    expect(withoutRefs(await toolTurns(traceRuntime(true), 12, { trace: true }))).toEqual(withoutRefs(plain));
    expect(plain.map(wholeIn)).toEqual(Array.from({ length: 12 }, () => 0));
    expect(plain.map(tracesIn)).toEqual(Array.from({ length: 12 }, (_, i) => i));
  });

  it("TR-12 경계가 움직이지 않는 턴에서 claudecode CLI 세션을 이어 간다 — 도구가 없는 대화는 11·16턴도 이어 간다", async () => {
    const reasonsOf = (histories: History[]): Record<number, string> => {
      const fresh: Record<number, string> = {};
      let record: CliSessionRecord | undefined;
      histories.forEach((history, index) => {
        const input = { sessionId: "s", workingDir: "/w", history };
        const plan = planCliSession(record, input, `new-${index}`);
        if (plan.mode === "fresh") fresh[index + 1] = plan.reason;
        record = recordAfterSuccess(plan.id, input);
      });
      return fresh;
    };
    expect(reasonsOf(await toolTurns(traceRuntime(false), 26))).toEqual({
      1: "no-record",
      11: "fingerprint-mismatch",
      16: "fingerprint-mismatch",
      21: "length-mismatch",
      26: "length-mismatch",
    });
    expect(reasonsOf(await toolTurns(traceRuntime(false), 26, { tools: false }))).toEqual({
      1: "no-record",
      21: "length-mismatch",
      26: "length-mismatch",
    });
  });
});

describe("예약 run 은 지난 실행을 최근 5건만 싣는다 — runtime (T-2153)", () => {
  const RESULT = "결과 본문 ".repeat(200);
  const SESSION = "project:main:cron:past";
  const SCHEDULED = { pastToolLines: "trace", pastRunLimit: 5 } as const;

  function pastRuntime(options: { historyLimit?: number | null; compaction?: CompactionManager } = {}): SpongeAgentRuntime {
    const historyLimit = options.historyLimit === undefined ? 20 : options.historyLimit;
    return new SpongeAgentRuntime({
      sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: new InMemoryStructuredLogger(),
      ...(historyLimit !== null ? { historyLimit } : {}),
      historyStep: 5,
      wholeToolTurns: 10,
      ...(options.compaction ? { compactionManager: options.compaction } : {}),
    });
  }

  /** Runs q`from`..q`from + count - 1`, each calling one tool; returns the history each attempt was given. */
  async function runs(
    runtime: SpongeAgentRuntime,
    count: number,
    options: { from?: number; params?: Partial<typeof SCHEDULED> } = {},
  ): Promise<History[]> {
    const seen: History[] = [];
    const from = options.from ?? 0;
    for (let i = from; i < from + count; i++) {
      const { runId } = runtime.run({
        sessionKey: SESSION,
        message: `q${i}`,
        models: ["model-a"],
        ...(options.params ?? SCHEDULED),
        runAttempt: async ({ history, onToolCall, onToolResult }) => {
          seen.push(history);
          onToolCall?.(`c${i}`, "bash", { i });
          onToolResult?.(`c${i}`, RESULT, false);
          return { assistantText: `a${i}` };
        },
      });
      await runtime.wait(runId);
    }
    return seen;
  }

  const requestsIn = (history: History): string[] =>
    history.filter((m) => m.role === "user").map((m) => splitToolRecord(m.content).text);
  const withoutRefs = (value: unknown): string => JSON.stringify(value).replace(/ref [A-Za-z0-9_-]{8}#/g, "ref R#");
  const q = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => `q${from + i}`);

  it("PL-6 5건이 쌓이면 늘 5건이다 — 1건까지 줄어드는 때가 없고, 도구 줄은 흔적뿐이다", async () => {
    const seen = await runs(pastRuntime(), 12);
    expect(seen.map((h) => requestsIn(h).length)).toEqual([0, 1, 2, 3, 4, 5, 5, 5, 5, 5, 5, 5]);
    expect(requestsIn(seen[11]!)).toEqual(q(6, 10));
    for (const history of seen) {
      expect(history.filter((m) => m.content.includes("결과 본문"))).toHaveLength(0);
      expect(history.filter((m) => m.content.includes("left out here to save space"))).toHaveLength(requestsIn(history).length);
    }
  });

  it("PL-7 historyLimit 이 더 작으면 작은 쪽, 없으면 5건이다", async () => {
    expect(requestsIn((await runs(pastRuntime({ historyLimit: 3 }), 8))[7]!)).toEqual(q(5, 6));
    expect(requestsIn((await runs(pastRuntime({ historyLimit: null }), 8))[7]!)).toEqual(q(2, 6));
  });

  it("PL-8 압축 경로가 읽는 줄이 모델에 가는 기록과 회차마다 같다", async () => {
    const read: unknown[] = [];
    class ReadingManager extends CompactionManager {
      override async runWithCompaction<T>(...args: Parameters<CompactionManager["runWithCompaction"]>): Promise<T> {
        const [, getMessages, run] = args;
        const messages = getMessages();
        read.push(messages.map((m) => ({ role: m.role, content: m.content })));
        return (await run(messages)) as T;
      }
    }
    const plain = await runs(pastRuntime(), 12);
    const viaCompaction = await runs(
      pastRuntime({ compaction: new CompactionManager({ strategy: { summarise: async () => [{ role: "assistant", content: "요약" }] } }) }),
      12,
    );
    const viaReader = await runs(pastRuntime({ compaction: new ReadingManager() }), 12);
    expect(withoutRefs(viaCompaction)).toEqual(withoutRefs(plain));
    expect(withoutRefs(viaReader)).toEqual(withoutRefs(plain));
    expect(withoutRefs(read)).toEqual(withoutRefs(plain));
  });

  it("PL-9 기록은 줄지 않고, 칸 없이 낸 다음 run 은 전부 받는다", async () => {
    const runtime = pastRuntime();
    await runs(runtime, 12);
    const transcript = runtime.getSessionTranscript(normalizeStoreSessionKey(SESSION));
    for (const role of ["user", "assistant", "tool"]) expect(transcript.filter((e) => e.role === role)).toHaveLength(12);
    for (const line of transcript.filter((e) => e.role === "tool")) expect(line).toMatchObject({ result: RESULT });
    const [next] = await runs(runtime, 1, { from: 12, params: {} });
    expect(requestsIn(next!)).toEqual(q(0, 11));
  });

  it("PL-14 창이 찬 7회차부터 claudecode CLI 세션을 매번 새로 연다", async () => {
    const fresh: Record<number, string> = {};
    let record: CliSessionRecord | undefined;
    (await runs(pastRuntime(), 12)).forEach((history, index) => {
      const input = { sessionId: "s", workingDir: "/w", history };
      const plan = planCliSession(record, input, `new-${index}`);
      if (plan.mode === "fresh") fresh[index + 1] = plan.reason;
      record = recordAfterSuccess(plan.id, input);
    });
    expect(fresh).toEqual({
      1: "no-record",
      ...Object.fromEntries([7, 8, 9, 10, 11, 12].map((n) => [n, "length-mismatch"])),
    });
  });

  it("PL-15 앞 회차와 이어지는 기록은 6회차까지고, 창이 밀리면 없다", async () => {
    const seen = await runs(pastRuntime(), 12);
    const shared = seen.slice(1).map((history, i) => {
      const before = seen[i]!;
      const differs = before.findIndex((m, at) => JSON.stringify(m) !== JSON.stringify(history[at]));
      return differs === -1 ? before.length : differs;
    });
    expect(shared).toEqual([0, 2, 4, 6, 8, 0, 0, 0, 0, 0, 0]);
  });
});
