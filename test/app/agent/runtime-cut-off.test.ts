import { describe, expect, it, vi } from "vitest";
import { executeRunAttempt } from "../../../src/app/agent/attempt-controller.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { ContextEntry } from "../../../src/core/compaction/types.js";
import type { TranscriptEntry } from "../../../src/app/agent/run-store.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import type { AttemptCutOff, AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { ProfileStore } from "../../../src/platform/models/profile-store.js";
import type { Locale } from "../../../src/contracts/config/locale.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { CATALOGS } from "../../../src/contracts/copy/catalogs.js";

// T-538 — 잘린 답은 결과에 실려 올라오고, runtime 이 완료 직전 경고 notice 를 한 번 낸다.

const baseParams = {
  runId: "run-1",
  sessionId: "session-1",
  attempt: 1,
  provider: "anthropic",
  model: "default",
  turn: "hello",
  history: [],
  sessionKey: normalizeStoreSessionKey("project:main:main"),
  abortSignal: new AbortController().signal,
};

describe("executeRunAttempt — cutOff (T-538)", () => {
  it.each<AttemptCutOff>(["output-limit", "turn-limit", "refusal"])("RA1 실행기의 cutOff %s 가 결과에 그대로 실린다", async (cutOff) => {
    const result = await executeRunAttempt({
      ...baseParams,
      runAttempt: async () => ({ assistantText: "x", cutOff }),
    });
    expect(result.cutOff).toBe(cutOff);
  });

  it("RA2 회귀: cutOff 가 없으면 결과에도 없다", async () => {
    const result = await executeRunAttempt({ ...baseParams, runAttempt: async () => ({ assistantText: "x" }) });
    expect(result.cutOff).toBeUndefined();
    expect(result.assistantText).toBe("x");
  });
});

async function runWith(cutOff: AttemptCutOff | undefined, locale: Locale = "ko") {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale, logger: new InMemoryStructuredLogger() });
  const seen: RuntimeEvent[] = [];
  runtime.onEvent((event) => seen.push(event));
  const { runId } = runtime.run({
    sessionKey: `project:main:cutoff-${cutOff ?? "none"}-${locale}`,
    message: "write a long answer",
    models: ["model-a"],
    async runAttempt() {
      return { assistantText: "partial answer", ...(cutOff ? { cutOff } : {}) };
    },
  });
  const finished = (await runtime.wait(runId)) as Record<string, unknown>;
  const events = seen.filter((e) => e.runId === runId);
  const notices = events.filter((e) => e.stream === "notice" && (e.data as Record<string, unknown>)["kind"] === "answer-cut-off");
  return { finished, events, notices };
}

describe("runtime — 잘린 답 알림 (T-538)", () => {
  it("RT1 output-limit → warning notice 1회, 완료 이벤트 앞, run 은 complete", async () => {
    const { finished, events, notices } = await runWith("output-limit");
    expect(finished["status"]).toBe("complete");
    expect(notices).toHaveLength(1);
    expect((notices[0]!.data as Record<string, unknown>)["severity"]).toBe("warning");
    const noticeAt = events.indexOf(notices[0]!);
    const completedAt = events.findIndex((e) => e.stream === "run.completed");
    expect(completedAt).toBeGreaterThan(-1);
    expect(noticeAt).toBeLessThan(completedAt);
  });

  it("RT2 turn-limit → 같은 kind·severity, 메시지 비어 있지 않음", async () => {
    const { notices } = await runWith("turn-limit");
    expect(notices).toHaveLength(1);
    const data = notices[0]!.data as Record<string, unknown>;
    expect(data["severity"]).toBe("warning");
    expect(String(data["message"]).length).toBeGreaterThan(0);
  });

  it("RT3 회귀: cutOff 없으면 answer-cut-off notice 0회", async () => {
    const { notices } = await runWith(undefined);
    expect(notices).toHaveLength(0);
  });

  it("RT4 ko·en 문구가 각각 있고 서로 다르다", async () => {
    const ko = String(((await runWith("output-limit", "ko")).notices[0]!.data as Record<string, unknown>)["message"]);
    const en = String(((await runWith("output-limit", "en")).notices[0]!.data as Record<string, unknown>)["message"]);
    expect(ko).toMatch(/[가-힣]/);
    expect(en.length).toBeGreaterThan(0);
    expect(ko).not.toBe(en);
  });
});

// T-1197 — 안전 거절도 같은 알림 경로로 한 줄 알리고, 완료 로그에 남긴다.
describe("runtime — 안전 거절 알림 (T-1197)", () => {
  const message = async (cutOff: AttemptCutOff, locale: Locale) =>
    String(((await runWith(cutOff, locale)).notices[0]!.data as Record<string, unknown>)["message"]);

  it("RT5 refusal → answer-cut-off warning notice 정확히 1건, 완료 이벤트 앞, 카탈로그 문구", async () => {
    const { finished, events, notices } = await runWith("refusal");
    expect(finished["status"]).toBe("complete");
    expect(notices).toHaveLength(1);
    const data = notices[0]!.data as Record<string, unknown>;
    expect(data["severity"]).toBe("warning");
    expect(data["message"]).toBe(CATALOGS.ko.runtime.answerCutOffRefusal);
    expect(events.indexOf(notices[0]!)).toBeLessThan(events.findIndex((e) => e.stream === "run.completed"));
  });

  it("RT6 en 문구 — ko 와 다르고, 잘림 문구들과도 다르다", async () => {
    const en = await message("refusal", "en");
    expect(en).toBe(CATALOGS.en.runtime.answerCutOffRefusal);
    expect(en).not.toBe(await message("refusal", "ko"));
    expect(en).not.toBe(await message("output-limit", "en"));
    expect(en).not.toBe(await message("turn-limit", "en"));
  });

  it("RT7 agent.run.completed 로그에 cutOff 가 실린다 — refusal·output-limit 같은 필드", async () => {
    for (const cutOff of ["refusal", "output-limit"] as const) {
      const logger = new InMemoryStructuredLogger();
      const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger });
      const { runId } = runtime.run({
        sessionKey: `project:main:log-${cutOff}`,
        message: "x",
        models: ["model-a"],
        async runAttempt() {
          return { assistantText: "", cutOff };
        },
      });
      await runtime.wait(runId);
      const completed = logger.snapshot().filter((e) => e.event === "agent.run.completed");
      expect(completed).toHaveLength(1);
      expect(completed[0]).toMatchObject({ cutOff });
    }
  });
});

// T-1226 — 빈 답·끝까지 오지 않은 답도 failover 없이 완료 + 알림 한 줄, 기록 줄에 cutOff.
describe("runtime — empty·incomplete-stream (T-1226)", () => {
  async function runOnce(cutOff: "empty" | "incomplete-stream", text: string, locale: Locale = "ko") {
    const sessionStore = new InMemorySessionStore();
    const runtime = new SpongeAgentRuntime({ sessionStore, locale, logger: new InMemoryStructuredLogger() });
    const seen: RuntimeEvent[] = [];
    runtime.onEvent((event) => seen.push(event));
    const sessionKey = `project:main:t1226-${cutOff}-${locale}`;
    let attempts = 0;
    const { runId } = runtime.run({
      sessionKey,
      message: "x",
      models: ["model-a", "model-b"],
      async runAttempt() {
        attempts += 1;
        return { assistantText: text, cutOff };
      },
    });
    const finished = (await runtime.wait(runId)) as Record<string, unknown>;
    const notices = seen.filter(
      (e) => e.runId === runId && e.stream === "notice" && (e.data as Record<string, unknown>)["kind"] === "answer-cut-off",
    );
    return { finished, notices, attempts, sessionStore, sessionKey };
  }

  // T-1266 changed: a tool-free empty answer moves on to model-b; model-b's empty answer is the last attempt.
  it("R1 empty → 다음 후보로 한 번 넘어가고(시도 2회) 마지막 시도에서 완료, 알림 1회 = answerCutOffEmpty", async () => {
    const r = await runOnce("empty", "");
    expect(r.finished["status"]).toBe("complete");
    expect(r.attempts).toBe(2);
    expect(r.notices).toHaveLength(1);
    expect((r.notices[0]!.data as Record<string, unknown>)["message"]).toBe(CATALOGS.ko.runtime.answerCutOffEmpty);
  });

  // T-1266 changed: same as R1 — one move to model-b, then complete on the last attempt.
  it("R2 incomplete-stream → 다음 후보로 한 번 넘어가고(시도 2회) 완료, 알림 1회 = answerCutOffIncompleteStream", async () => {
    const r = await runOnce("incomplete-stream", "반쯤");
    expect(r.finished["status"]).toBe("complete");
    expect(r.attempts).toBe(2);
    expect(r.notices).toHaveLength(1);
    expect((r.notices[0]!.data as Record<string, unknown>)["message"]).toBe(CATALOGS.ko.runtime.answerCutOffIncompleteStream);
  });

  it("R4 en 로캘 → en 문구, ko 와 다르다", async () => {
    const r = await runOnce("empty", "", "en");
    const message = (r.notices[0]!.data as Record<string, unknown>)["message"];
    expect(message).toBe(CATALOGS.en.runtime.answerCutOffEmpty);
    expect(message).not.toBe(CATALOGS.ko.runtime.answerCutOffEmpty);
    expect(CATALOGS.en.runtime.answerCutOffIncompleteStream).not.toBe(CATALOGS.ko.runtime.answerCutOffIncompleteStream);
  });
});

// T-1266 — 도구가 안 돈 빈 답·끊긴 답만 다음 후보로, 쿨다운 없음 (design 20261113_t1266-tool-free-failover §5 C1~C12).
describe("runtime — 도구가 안 돈 잘린 답은 다음 모델로 (T-1266)", () => {
  type Step = (input: AttemptInput) => AttemptOutput | Promise<AttemptOutput>;

  function profileStoreSpy() {
    const calls = { markFailure: [] as string[], markSucceeded: [] as string[] };
    const store = {
      sortByAvailability: (ids: string[]) => [...ids],
      markSucceeded: (id: string) => {
        calls.markSucceeded.push(id);
      },
      markFailure: (id: string) => {
        calls.markFailure.push(id);
      },
      isAvailable: () => true,
    } as unknown as ProfileStore;
    return { store, calls };
  }

  const answer = (text: string, cutOff?: AttemptCutOff): Step => () => ({ assistantText: text, ...(cutOff ? { cutOff } : {}) });
  const withTool = (text: string, cutOff: AttemptCutOff, opts: { result: boolean }): Step => (input) => {
    input.onToolCall?.(`t-${input.attempt}`, "write", { path: "x" });
    if (opts.result) input.onToolResult?.(`t-${input.attempt}`, "ok", false);
    return { assistantText: text, cutOff };
  };
  const throws: Step = () => {
    const err = new Error("socket hang up");
    (err as unknown as Record<string, unknown>)["code"] = "ECONNRESET";
    throw err;
  };

  async function runSteps(models: string[], steps: Step[], key: string) {
    const sessionStore = new InMemorySessionStore();
    const usageSpy = vi.spyOn(sessionStore, "recordRunUsage");
    const logger = new InMemoryStructuredLogger();
    const profile = profileStoreSpy();
    const runtime = new SpongeAgentRuntime({ sessionStore, locale: "ko", logger, profileStore: profile.store });
    const seen: RuntimeEvent[] = [];
    runtime.onEvent((event) => seen.push(event));
    const calledModels: string[] = [];
    const sessionKey = `project:main:t1266-${key}`;
    const { runId } = runtime.run({
      sessionKey,
      message: "x",
      models,
      async runAttempt(input) {
        calledModels.push(input.model);
        const step = steps[calledModels.length - 1];
        if (!step) throw new Error(`no step for attempt ${calledModels.length}`);
        return step(input);
      },
    });
    const finished = (await runtime.wait(runId)) as Record<string, unknown>;
    const events = seen.filter((e) => e.runId === runId);
    const data = (e: RuntimeEvent) => e.data as Record<string, unknown>;
    const noticesOf = (kind: string) => events.filter((e) => e.stream === "notice" && data(e)["kind"] === kind);
    // The run's observable shape: attempt phases, failover notices and the terminal event, in order.
    const sequence = events.flatMap((e) => {
      if (e.stream === "lifecycle" && String(data(e)["phase"]).startsWith("attempt.")) return [`${String(data(e)["phase"])}:${String(data(e)["attempt"])}`];
      if (e.stream === "notice" && data(e)["kind"] === "failover") return ["notice:failover"];
      if (e.stream.startsWith("run.") && e.stream !== "run.started") return [e.stream];
      return [];
    });
    const transcript = runtime.getSessionTranscript(normalizeStoreSessionKey(sessionKey)) as TranscriptEntry[];
    return {
      runId, finished, events, sequence, calledModels, profile: profile.calls, logger, usageSpy, transcript,
      failoverNotices: noticesOf("failover"),
      cutOffNotices: noticesOf("answer-cut-off"),
    };
  }

  it("C1 a: 도구 없는 empty → b: 정상 — 시도 2회, b 의 답으로 완료, a 에 쿨다운 없음", async () => {
    const r = await runSteps(["model-a", "model-b"], [answer("", "empty"), answer("b 의 답")], "c1");
    expect(r.finished["status"]).toBe("complete");
    expect(r.calledModels).toEqual(["model-a", "model-b"]);
    expect(r.profile.markFailure).toEqual([]);
    const assistants = r.transcript.filter((e) => e.role === "assistant");
    expect(assistants).toHaveLength(1);
    expect(JSON.stringify(assistants[0])).toContain("b 의 답");
    expect(r.logger.snapshot().filter((e) => e.event === "agent.run.attempt_error")).toEqual([
      expect.objectContaining({ attempt: 1, model: "model-a", reason: "empty" }),
    ]);
  });

  it("C2 넘어간 a 에는 markSucceeded·markFailure 가 없고 b 만 markSucceeded", async () => {
    const r = await runSteps(["model-a", "model-b"], [answer("", "empty"), answer("ok")], "c2");
    expect(r.profile.markFailure).toEqual([]);
    expect(r.profile.markSucceeded).toEqual(["model-b"]);
  });

  it("C3 incomplete-stream → b: 이벤트 순서가 던진 failover 와 같고 runId 하나, notice·로그 사유는 cutOff 코드", async () => {
    const r = await runSteps(["model-a", "model-b"], [answer("", "incomplete-stream"), answer("ok")], "c3");
    expect(r.sequence).toEqual(["attempt.start:1", "attempt.error:1", "notice:failover", "attempt.start:2", "run.completed"]);
    expect(new Set(r.events.map((e) => e.runId))).toEqual(new Set([r.runId]));
    const startModels = r.events
      .filter((e) => e.stream === "lifecycle" && (e.data as Record<string, unknown>)["phase"] === "attempt.start")
      .map((e) => (e.data as Record<string, unknown>)["model"]);
    expect(startModels).toEqual(["model-a", "model-b"]);
    expect(String((r.failoverNotices[0]!.data as Record<string, unknown>)["message"])).toContain("incomplete-stream");
    const failoverLogs = r.logger.snapshot().filter((e) => e.event === "agent.run.failover");
    expect(failoverLogs).toHaveLength(1);
    expect(failoverLogs[0]).toMatchObject({ runId: r.runId, fromModel: "model-a", reason: "incomplete-stream", attempt: 1 });
    expect(r.logger.snapshot().filter((e) => e.event === "agent.run.attempt_error")).toEqual([
      expect.objectContaining({ attempt: 1, model: "model-a", reason: "incomplete-stream" }),
    ]);
  });

  it("C3b 던진 오류 failover 와 phase 순서·notice kind 가 같다", async () => {
    const thrown = await runSteps(["model-a", "model-b"], [throws, answer("ok")], "c3b-thrown");
    const cut = await runSteps(["model-a", "model-b"], [answer("", "empty"), answer("ok")], "c3b-cut");
    expect(cut.sequence).toEqual(thrown.sequence);
    // The reason is a log field only; the wire event keeps its shape (T-2446).
    for (const event of [...thrown.events, ...cut.events]) {
      if ((event.data as Record<string, unknown>)["phase"] === "attempt.error") expect(event.data).not.toHaveProperty("reason");
    }
  });

  it("C4 부분 텍스트 뒤 incomplete-stream → transcript 에 그 텍스트 없음, assistant 줄 1개, 잘림 알림 0건, usage 는 b 것만", async () => {
    const r = await runSteps(
      ["model-a", "model-b"],
      [
        (input) => {
          input.onChunk?.("반쯤 쓰다 만");
          return { assistantText: "반쯤 쓰다 만", cutOff: "incomplete-stream", usage: { inputTokens: 1, outputTokens: 1, model: "model-a" } };
        },
        () => ({ assistantText: "완성된 답", usage: { inputTokens: 2, outputTokens: 2, model: "model-b" } }),
      ],
      "c4",
    );
    expect(JSON.stringify(r.transcript)).not.toContain("반쯤 쓰다 만");
    expect(r.transcript.filter((e) => e.role === "assistant")).toHaveLength(1);
    expect(r.cutOffNotices).toHaveLength(0);
    expect(r.usageSpy).toHaveBeenCalledTimes(1);
    expect(r.usageSpy.mock.calls[0]![2]).toMatchObject({ inputTokens: 2, outputTokens: 2 });
  });

  it("C5 a: 도구가 돌고 empty → 넘어가지 않고 완료 + 잘림 알림", async () => {
    const r = await runSteps(["model-a", "model-b"], [withTool("", "empty", { result: true }), answer("ok")], "c5");
    expect(r.calledModels).toEqual(["model-a"]);
    expect(r.finished["status"]).toBe("complete");
    expect(r.cutOffNotices).toHaveLength(1);
    expect(r.failoverNotices).toHaveLength(0);
  });

  it("C6 a: 도구가 결과 없이 끊긴 채 incomplete-stream → 시작한 도구도 돈 것으로 센다", async () => {
    const r = await runSteps(["model-a", "model-b"], [withTool("", "incomplete-stream", { result: false }), answer("ok")], "c6");
    expect(r.calledModels).toEqual(["model-a"]);
    expect(r.cutOffNotices).toHaveLength(1);
    expect(r.failoverNotices).toHaveLength(0);
  });

  it.each(["output-limit", "context-full", "turn-limit", "refusal"] as const)("C7 %s 는 도구가 없어도 넘어가지 않는다", async (cutOff) => {
    const r = await runSteps(["model-a", "model-b"], [answer("x", cutOff), answer("ok")], `c7-${cutOff}`);
    expect(r.calledModels).toEqual(["model-a"]);
    expect(r.cutOffNotices).toHaveLength(1);
    expect(r.failoverNotices).toHaveLength(0);
  });

  it("C8 후보 하나 — empty 면 지금처럼 완료 + 알림", async () => {
    const r = await runSteps(["model-a"], [answer("", "empty")], "c8");
    expect(r.calledModels).toEqual(["model-a"]);
    expect(r.finished["status"]).toBe("complete");
    expect(r.cutOffNotices).toHaveLength(1);
  });

  it("C9 a: empty(넘어감) → b: empty(마지막) — b 로 완료 + 잘림 알림, 세 번째 시도 없음", async () => {
    const r = await runSteps(["model-a", "model-b"], [answer("", "empty"), answer("b 조각", "empty")], "c9");
    expect(r.calledModels).toEqual(["model-a", "model-b"]);
    expect(r.finished["status"]).toBe("complete");
    expect(r.cutOffNotices).toHaveLength(1);
    expect(r.failoverNotices).toHaveLength(1);
  });

  it("C10 3후보: a: 도구 없는 empty → b: 도구 돈 empty — b 에서 끝난다", async () => {
    const r = await runSteps(
      ["model-a", "model-b", "model-c"],
      [answer("", "empty"), withTool("", "empty", { result: true }), answer("ok")],
      "c10",
    );
    expect(r.calledModels).toEqual(["model-a", "model-b"]);
    expect(r.finished["status"]).toBe("complete");
    expect(r.cutOffNotices).toHaveLength(1);
  });

  it("C11 3후보: a 가 도구를 돌리고 던짐 → b: 도구 없는 empty → c — a 의 도구가 b 판정에 새지 않는다", async () => {
    const r = await runSteps(
      ["model-a", "model-b", "model-c"],
      [
        (input) => {
          input.onToolCall?.("ta", "write", {});
          input.onToolResult?.("ta", "ok", false);
          return throws(input);
        },
        answer("", "empty"),
        answer("c 의 답"),
      ],
      "c11",
    );
    expect(r.calledModels).toEqual(["model-a", "model-b", "model-c"]);
    expect(r.finished["status"]).toBe("complete");
  });

  it("C12 3후보: empty → incomplete-stream → 정상 — 연속 failover, 쿨다운 0건, runId 하나, attempt.start 3회", async () => {
    const r = await runSteps(
      ["model-a", "model-b", "model-c"],
      [answer("", "empty"), answer("", "incomplete-stream"), answer("ok")],
      "c12",
    );
    expect(r.calledModels).toEqual(["model-a", "model-b", "model-c"]);
    expect(r.profile.markFailure).toEqual([]);
    expect(new Set(r.events.map((e) => e.runId)).size).toBe(1);
    expect(r.sequence.filter((s) => s.startsWith("attempt.start"))).toHaveLength(3);
    expect(r.sequence.at(-1)).toBe("run.completed");
  });
});

// T-2044 — run 이 끝나는 길마다 실제 런타임으로 저장하고, 다음 run 이 받은 기록을 본다.
describe("runtime — 글 없이 끝난 run 뒤의 다음 요청 (T-2044)", () => {
  type Attempt = (input: AttemptInput) => Promise<AttemptOutput>;
  const stopped: Attempt = ({ abortSignal }) =>
    new Promise((_resolve, reject) => {
      abortSignal.addEventListener("abort", () => reject(new DOMException("Run aborted", "AbortError")));
    });
  const blank = (cutOff: AttemptCutOff, text = ""): Attempt => async () => ({ assistantText: text, cutOff });

  async function nextHistory(attempt: Attempt, options: { models?: string[]; timeoutMs?: number; abort?: boolean } = {}) {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: new InMemoryStructuredLogger() });
    const sessionKey = "project:main:t2044";
    const started = new Promise<void>((resolve) => {
      const { runId } = runtime.run({
        sessionKey,
        message: "q",
        models: options.models ?? ["model-a"],
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        runAttempt: (input) => {
          if (options.abort) queueMicrotask(() => runtime.abort(runId));
          return attempt(input);
        },
      });
      void runtime.wait(runId).then(() => resolve());
    });
    await started;
    let history: AttemptInput["history"] = [];
    const next = runtime.run({
      sessionKey,
      message: "next",
      models: ["model-a"],
      runAttempt: async (input) => {
        history = input.history;
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(next.runId);
    return history;
  }

  const { emptyAnswer, unansweredRun } = MODEL_COPY.messages;
  it.each<[string, Attempt, Parameters<typeof nextHistory>[1], string]>([
    ["빈 응답", blank("empty"), {}, emptyAnswer.notice],
    ["failover 뒤 빈 응답", async (input) => {
      if (input.model === "model-a") throw new Error("503 overloaded");
      return { assistantText: "", cutOff: "empty" };
    }, { models: ["model-a", "model-b"] }, emptyAnswer.notice],
    ["글 없는 거절", blank("refusal"), {}, emptyAnswer.notice],
    ["공백뿐인 출력 한도", blank("output-limit", " \n"), {}, emptyAnswer.notice],
    ["첫 글 전에 스트림이 끊김", blank("incomplete-stream"), {}, emptyAnswer.notice],
    ["사용자가 끊음", stopped, { abort: true }, unansweredRun.notice],
    ["시간 초과", stopped, { timeoutMs: 20 }, unansweredRun.notice],
    ["예외", async () => { throw new Error("boom"); }, {}, unansweredRun.notice],
  ])("E6 %s — 빈 메시지가 없다", async (_label, attempt, options, notice) => {
    const history = await nextHistory(attempt, options);
    expect(history.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(history[1]?.content).toBe(notice);
    expect(history.every((m) => m.content.trim() !== "")).toBe(true);
  });
});

// T-2057 — 대화 공간이 차서 끊긴 답은 다음 후보로 다시 쓰지 않고, 압축을 권하는 문구로 알린다.
describe("runtime — context-full (T-2057)", () => {
  it("T-2057 C19 후보가 둘이어도 한 번만 돌고, 완료 전 알림 1건과 완료 로그의 cutOff 가 남는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger });
    const events: RuntimeEvent[] = [];
    runtime.onEvent((event) => events.push(event));
    let attempts = 0;
    const { runId } = runtime.run({
      sessionKey: "project:main:t2057",
      message: "x",
      models: ["model-a", "model-b"],
      async runAttempt() {
        attempts += 1;
        return { assistantText: "긴 답의 앞부분", cutOff: "context-full" };
      },
    });
    const finished = (await runtime.wait(runId)) as Record<string, unknown>;
    expect(attempts).toBe(1);
    expect(finished["status"]).toBe("complete");
    const notices = events.filter((e) => e.stream === "notice" && (e.data as Record<string, unknown>)["kind"] === "answer-cut-off");
    expect(notices).toHaveLength(1);
    expect((notices[0]!.data as Record<string, unknown>)["severity"]).toBe("warning");
    expect(events.indexOf(notices[0]!)).toBeLessThan(events.findIndex((e) => e.stream === "run.completed"));
    expect(logger.snapshot().filter((e) => e.event === "agent.run.completed")).toEqual([expect.objectContaining({ cutOff: "context-full" })]);
  });

  it("T-2057 C20 문구는 계속하라고만 하고, 다른 잘림 문구와 겹치지 않는다", () => {
    const { ko, en } = CATALOGS;
    expect(ko.runtime.answerCutOffContextFull).toBe('대화 공간이 가득 차 답이 잘렸습니다 — 이어서 받으려면 "계속"이라고 보내세요');
    expect(en.runtime.answerCutOffContextFull).toBe('The answer was cut off because the conversation filled the context window — send "continue" to get the rest');
    for (const { runtime: r } of [ko, en]) {
      const all = [r.answerCutOffContextFull, r.answerCutOffOutputLimit, r.answerCutOffTurnLimit, r.answerCutOffRefusal, r.answerCutOffEmpty, r.answerCutOffIncompleteStream];
      expect(new Set(all).size).toBe(all.length);
    }
  });
});

// T-2171 — 대화 공간이 차서 잘린 답 뒤에는 80% 판정 없이 바로 압축한다.
describe("runtime — context-full 뒤 자동 압축 (T-2171)", () => {
  function setup(
    cutOff: AttemptCutOff,
    options: { compact?: () => Promise<unknown>; occupied?: number; window?: number } = {},
  ) {
    const compact = vi.fn(
      options.compact ??
        (async () => ({
          ok: true,
          compacted: true,
          entries: [{ role: "assistant", content: "요약본" }],
          tokensBefore: 100,
          tokensAfter: 10,
          entriesRemoved: 1,
          compactionCount: 1,
          summary: "요약본",
        })),
    );
    const manager = {
      compact,
      runWithCompaction: async <T>(
        _session: unknown,
        _getMessages: () => ContextEntry[],
        run: (messages: ContextEntry[]) => Promise<T>,
      ): Promise<T> => run([]),
    } as unknown as CompactionManager;
    const logger = new InMemoryStructuredLogger();
    const window = options.window;
    const occupied = options.occupied;
    const runtime = new SpongeAgentRuntime({
      sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger,
      compactionManager: manager,
      ...(window !== undefined ? { resolveContextWindow: () => window } : {}),
      attemptExecutor: async () => ({
        assistantText: "긴 답의 앞부분",
        cutOff,
        ...(occupied !== undefined
          ? { usage: { inputTokens: 1, outputTokens: 1, model: "m1", contextOccupiedTokens: occupied } }
          : {}),
      }),
    });
    const events: RuntimeEvent[] = [];
    runtime.onEvent((event) => events.push(event));
    const run = async () => {
      const { runId } = runtime.run({ sessionKey: "project:main:t2171", message: "x", models: ["m1"] });
      return (await runtime.wait(runId)) as Record<string, unknown>;
    };
    const kinds = () =>
      events.flatMap((e) =>
        e.stream === "notice"
          ? [String((e.data as Record<string, unknown>)["kind"])]
          : e.stream === "compaction" || e.stream === "run.completed"
            ? [e.stream]
            : [],
      );
    return { compact, events, logger, run, kinds };
  }

  it("A1 사용량도 창 크기도 없어도 압축하고, 잘림 알림 → 압축 → 완료 순서다", async () => {
    const t = setup("context-full");
    expect((await t.run())["status"]).toBe("complete");
    expect(t.compact).toHaveBeenCalledOnce();
    expect(t.kinds()).toEqual(["answer-cut-off", "compaction", "run.completed"]);
    expect(t.events.find((e) => e.stream === "compaction")?.data).toEqual({ trigger: "auto", summary: "요약본" });
  });

  it("A1b 점유가 10% 여도 압축한다", async () => {
    const t = setup("context-full", { occupied: 20_000, window: 200_000 });
    await t.run();
    expect(t.compact).toHaveBeenCalledOnce();
  });

  it.each(["output-limit", "turn-limit", "refusal", "empty", "incomplete-stream"] as const)(
    "A2 %s 는 80%% 아래에서 압축하지 않는다",
    async (cutOff) => {
      for (const options of [{}, { occupied: 100_000, window: 200_000 }]) {
        const t = setup(cutOff, options);
        await t.run();
        expect(t.compact).not.toHaveBeenCalled();
      }
    },
  );

  it('A3 압축 뒤 "계속" 의 실행은 요약과 잘린 답을 이 순서로 받는다', async () => {
    const summarise = vi.fn(async (): Promise<ContextEntry[]> => [
      { role: "user", content: "씨앗" },
      { role: "assistant", content: "요약" },
    ]);
    const inputs: AttemptInput[] = [];
    const runtime = new SpongeAgentRuntime({
      sessionStore: new InMemorySessionStore(),
      locale: "ko",
      logger: new InMemoryStructuredLogger(),
      compactionManager: new CompactionManager({ strategy: { summarise } }),
      attemptExecutor: async (input) => {
        inputs.push(input);
        return inputs.length === 1 ? { assistantText: "긴 답의 앞부분", cutOff: "context-full" } : { assistantText: "뒷부분" };
      },
    });
    for (const message of ["x", "계속"]) {
      const { runId } = runtime.run({ sessionKey: "project:main:t2171-a3", message, models: ["m1"] });
      await runtime.wait(runId);
    }
    expect(summarise).toHaveBeenCalledOnce();
    const history = (inputs[1]?.history ?? []).map((m) => JSON.stringify(m));
    const summaryAt = history.findIndex((line) => line.includes("요약"));
    const cutAt = history.findIndex((line) => line.includes("긴 답의 앞부분"));
    expect(summaryAt).toBeGreaterThanOrEqual(0);
    expect(cutAt).toBeGreaterThanOrEqual(summaryAt);
    expect(inputs[1]?.turn).toContain("계속");
  });

  it.each([
    ["A4 요약 실패(ok:false)", "timeout", async () => ({ ok: false, error: "summary failed: timeout", summaryFailure: "timeout" })],
    [
      "A5 압축이 throw",
      "summarisation exploded",
      async () => {
        throw new Error("summarisation exploded");
      },
    ],
  ])("%s 여도 run 은 완료되고 실패가 알림과 로그에 남는다", async (_name, reason, compact) => {
    const t = setup("context-full", { compact });
    expect((await t.run())["status"]).toBe("complete");
    expect(t.kinds()).toEqual(["answer-cut-off", "compaction.failed", "run.completed"]);
    const failed = t.events.find((e) => e.stream === "notice" && (e.data as Record<string, unknown>)["kind"] === "compaction.failed");
    expect(failed?.data).toEqual({
      kind: "compaction.failed",
      message: `요약 호출이 실패했습니다(${reason}) — 기존 대화를 그대로 두었습니다`,
      severity: "warning",
    });
    expect(t.logger.snapshot().filter((e) => e.event === "runtime.autoCompact.failed")).toHaveLength(1);
  });

  it("A6 로그에 cutOff 가 남고 모르는 숫자는 적지 않는다", async () => {
    const t = setup("context-full");
    await t.run();
    const logs = t.logger.snapshot().filter((e) => e.event === "runtime.autoCompact");
    expect(logs).toHaveLength(1);
    const log = logs[0] as unknown as Record<string, unknown>;
    expect(log["cutOff"]).toBe("context-full");
    expect(log["occupiedTokens"]).toBeUndefined();
    expect(log["windowTokens"]).toBeUndefined();
  });
});
