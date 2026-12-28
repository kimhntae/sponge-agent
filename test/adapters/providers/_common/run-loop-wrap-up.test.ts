import { describe, it, expect, vi } from "vitest";
import { runToolLoop, type ToolLoopExecutedResult, type ToolLoopTurn } from "../../../../src/adapters/providers/_common/run-loop.js";
import { PictureRefusalMemory } from "../../../../src/adapters/providers/_common/picture-refusal.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { UsageAggregator } from "../../../../src/platform/observability/usage.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { httpError, NO_PICTURES_MESSAGES } from "../../../helpers/picture-refusal-errors.js";
import { turnOf, type TurnSpec } from "../../../helpers/tool-loop-turn.js";

// T-1978 — 턴 상한에 닿으면 도구 없이 모델을 한 번 더 불러 본 값을 글로 남긴다. 그 호출이 어떻게 끝나도
// cutOff 는 turn-limit 이고 run 은 실패하지 않는다. 중단만 다른 턴처럼 던진다.

const MAX_TURNS = 40;
const WRAP_UP = MODEL_COPY.messages.turnLimit.wrapUp;

type Step = TurnSpec | Error | (() => ToolLoopTurn);

const call = (id: string) => ({ id, name: "bash", input: {} });
const toolTurn = (turn: number, extra: Partial<TurnSpec> = {}): TurnSpec => ({ text: "", toolCalls: [call(`c${String(turn)}`)], ...extra });

/** `script(i)` 는 i 번째 모델 호출(0부터)의 답. 상한 뒤 첫 마무리 호출이 40번이다. */
function start(script: (index: number) => Step, options: { picturesAt?: number; abort?: AbortController; onExecute?: (n: number) => void } = {}) {
  const logger = new InMemoryStructuredLogger();
  const usage = new UsageAggregator();
  const recorded = vi.spyOn(usage, "record");
  const memory = new PictureRefusalMemory();
  const abort = options.abort ?? new AbortController();
  const events: string[] = [];
  const wrapUps: Array<string | undefined> = [];
  const submitted: ToolLoopExecutedResult[][] = [];
  const started: string[] = [];
  const finished: string[] = [];
  let executed = 0;
  const registry: ToolRegistry = {
    listTools: listKnownTools,
    executeTool: async () => {
      executed += 1;
      options.onExecute?.(executed);
      return executed === options.picturesAt
        ? new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QQ==" }], async () => "PAGE-AS-TEXT")
        : "ok";
    },
  };
  const input: AttemptInput = {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "fake",
    model: "m1",
    history: [],
    turn: "hi",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: abort.signal,
    workingDir: "/tmp",
    onToolCall: (id: string) => {
      started.push(id);
    },
    onToolResult: (id: string) => {
      finished.push(id);
    },
  };
  const run = runToolLoop({
    input,
    deps: { model: "m1", toolPolicy: allowAllPolicy(), toolRegistry: registry },
    model: "m1",
    providerName: "fake",
    logger,
    usageAggregator: usage,
    pictureRefusals: memory,
    callModel: async (_turn, wrapUp) => {
      const step = script(wrapUps.length);
      wrapUps.push(wrapUp);
      events.push("call");
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step() : turnOf(step);
    },
    submitToolResults: (results) => {
      events.push("submit");
      submitted.push(results);
    },
    replaceTurn: () => undefined,
    withdrawToolResults: () => {
      events.push("withdraw");
      submitted.pop();
    },
  });
  const logs = (event: string) => logger.snapshot().filter((e) => e.event === event);
  return { run, events, wrapUps, submitted, started, finished, executed: () => executed, recorded, memory, logs };
}

/** 40턴을 도구로 채우고 그 뒤는 `after` 로 답한다. 첫 턴에만 글 "A" 를 쓴다. */
const atLimit = (...after: Step[]) => (index: number): Step =>
  index < MAX_TURNS ? toolTurn(index, index === 0 ? { text: "A" } : {}) : (after[index - MAX_TURNS] ?? new Error("script ran out"));

describe("runToolLoop — 턴 상한의 마무리 호출 (T-1978)", () => {
  it("C1 청하는 글은 영어 한 문단", () => {
    expect(WRAP_UP.trim()).not.toBe("");
    expect(WRAP_UP).not.toMatch(/\n|[가-힣]/);
  });

  it("L1 상한 → 마지막 결과를 제출한 뒤 한 번 더 부르고, 그 글이 답 끝에 붙는다", async () => {
    const h = start(atLimit({ text: "W", toolCalls: [] }));
    const result = await h.run;
    expect(h.wrapUps).toEqual([...Array.from({ length: MAX_TURNS }, () => undefined), WRAP_UP]);
    expect(h.executed()).toBe(MAX_TURNS);
    expect(h.submitted).toHaveLength(MAX_TURNS);
    expect(h.events.slice(-3)).toEqual(["call", "submit", "call"]);
    expect(result.assistantText).toBe("A\n\nW");
    expect(result.cutOff).toBe("turn-limit");
    expect(h.logs("fake.executor.turn-limit")).toHaveLength(1);
    const ends = h.logs("provider.turn_end");
    expect(ends).toHaveLength(MAX_TURNS + 1);
    expect(ends.at(-1)!["wrapUp"]).toBe(true);
    expect(ends.slice(0, -1).some((e) => "wrapUp" in e)).toBe(false);
    expect(h.logs("fake.executor.wrap-up-failed")).toHaveLength(0);
  });

  it("L2 40번째 턴이 글로 끝나면 마무리 호출이 없다", async () => {
    const h = start((i) => (i < MAX_TURNS - 1 ? toolTurn(i) : { text: "fin", toolCalls: [] }));
    const result = await h.run;
    expect(h.wrapUps).toEqual(Array.from({ length: MAX_TURNS }, () => undefined));
    expect(result.cutOff).toBeUndefined();
  });

  it.each(["output-limit", "refusal", "incomplete-stream"] as const)("L3 40번째 턴이 %s 로 잘리면 마무리 호출이 없고 이유도 그대로", async (cutOff) => {
    const h = start((i) => (i < MAX_TURNS - 1 ? toolTurn(i) : toolTurn(i, { cutOff })));
    const result = await h.run;
    expect(h.wrapUps).toHaveLength(MAX_TURNS);
    expect(result.cutOff).toBe(cutOff);
  });

  it("L4 첫 턴에 끝나면 한 번만, 청하는 글 없이", async () => {
    const h = start(() => ({ text: "done", toolCalls: [] }));
    await h.run;
    expect(h.wrapUps).toEqual([undefined]);
  });

  it("L5 마무리에서 도구를 불러도 실행하지 않고, 글은 남기고, 버린 수를 로그에 적는다", async () => {
    const h = start(atLimit({ text: "W", toolCalls: [call("x1"), call("x2")] }));
    const result = await h.run;
    expect(h.executed()).toBe(MAX_TURNS);
    expect([...h.started, ...h.finished].filter((id) => id.startsWith("x"))).toEqual([]);
    expect(h.submitted).toHaveLength(MAX_TURNS);
    expect(h.wrapUps).toHaveLength(MAX_TURNS + 1);
    expect(result.assistantText).toBe("A\n\nW");
    expect(result.cutOff).toBe("turn-limit");
    expect(h.logs("fake.executor.wrap-up-tools-dropped").map((e) => e["droppedToolCalls"])).toEqual([2]);
  });

  it.each([
    ["500", Object.assign(new Error("server"), { status: 500 })],
    ["네트워크", new Error("socket hang up")],
    ["컨텍스트 초과", Object.assign(new Error("context too long"), { name: "ContextOverflowError" })],
    ["조각을 흘린 뒤 끊김", new Error("stream closed mid-way")],
  ])("L6 마무리가 %s 로 던져도 run 은 앞 글과 turn-limit 으로 끝난다", async (_label, error) => {
    const h = start(atLimit(error, { text: "never", toolCalls: [] }));
    const result = await h.run;
    expect(result.assistantText).toBe("A");
    expect(result.cutOff).toBe("turn-limit");
    expect(h.wrapUps).toHaveLength(MAX_TURNS + 1);
    const failed = h.logs("fake.executor.wrap-up-failed");
    expect(failed.map((e) => [e.level, e["reason"], e["message"]])).toEqual([["warn", "error", error.message]]);
  });

  it.each<[string, TurnSpec, string]>([
    ["빈 글", { text: "", toolCalls: [] }, "final"],
    ["공백만", { text: " \n", toolCalls: [] }, "final"],
    ["도구만", { text: "", toolCalls: [call("x")] }, "tools"],
    ["refusal", { text: "", toolCalls: [], cutOff: "refusal" }, "cut"],
    ["output-limit", { text: "", toolCalls: [], cutOff: "output-limit" }, "cut"],
  ])("L7 마무리가 %s 이면 앞 글로 끝나고 cutOff 는 turn-limit 그대로", async (_label, spec, kind) => {
    const h = start(atLimit(spec));
    const result = await h.run;
    expect(result.assistantText!.trim()).toBe("A");
    expect(result.cutOff).toBe("turn-limit");
    expect(h.wrapUps).toHaveLength(MAX_TURNS + 1);
    expect(h.logs("fake.executor.wrap-up-failed").map((e) => [e["reason"], e["kind"]])).toEqual([["empty", kind]]);
  });

  it("L8 마무리 글이 출력 한도로 잘려도 글은 남고 cutOff 는 turn-limit", async () => {
    const result = await start(atLimit({ text: "W", toolCalls: [], cutOff: "output-limit" })).run;
    expect(result.assistantText).toBe("A\n\nW");
    expect(result.cutOff).toBe("turn-limit");
  });

  it("L9 마지막 도구가 도는 중 중단되면 마무리를 부르지 않고 중단으로 던진다", async () => {
    const abort = new AbortController();
    const h = start(atLimit({ text: "W", toolCalls: [] }), {
      abort,
      onExecute: (n) => {
        if (n === MAX_TURNS) abort.abort("aborted");
      },
    });
    await expect(h.run).rejects.toMatchObject({ name: "AbortError" });
    expect(h.wrapUps).toHaveLength(MAX_TURNS);
    expect(h.logs("fake.executor.wrap-up-failed")).toHaveLength(0);
  });

  it.each(["aborted", "timeout"])("L10 마무리 호출 중 %s → 던진 것을 삼키지 않는다", async (reason) => {
    const abort = new AbortController();
    const thrown = new DOMException("Stream aborted", "AbortError");
    const h = start(
      atLimit(() => {
        abort.abort(reason);
        throw thrown;
      }),
      { abort },
    );
    await expect(h.run).rejects.toBe(thrown);
    expect(h.logs("fake.executor.wrap-up-failed")).toHaveLength(0);
  });

  const metered = (i: number) => toolTurn(i, { usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 5 } });

  it("L11 마무리의 사용량이 합계·점유·집계 기록에 든다", async () => {
    const h = start((i) =>
      i < MAX_TURNS ? metered(i) : { text: "W", toolCalls: [], usage: { inputTokens: 100, outputTokens: 7, cacheReadTokens: 50 } },
    );
    const { usage } = await h.run;
    expect(usage).toMatchObject({ inputTokens: 500, outputTokens: 47, cacheReadTokens: 250, contextOccupiedTokens: 150 });
    expect(h.recorded).toHaveBeenCalledTimes(MAX_TURNS + 1);
  });

  it("L12 마무리가 던지면 앞 40턴의 사용량이 그대로 남는다", async () => {
    const h = start((i) => (i < MAX_TURNS ? metered(i) : new Error("down")));
    const { usage } = await h.run;
    expect(usage).toMatchObject({ inputTokens: 400, outputTokens: 40, cacheReadTokens: 200, contextOccupiedTokens: 15 });
  });

  it("L13 마지막 그림을 거절(400)하면 걷고 글로 넣어 같은 청으로 다시 부른다", async () => {
    const refused = httpError(400, NO_PICTURES_MESSAGES.fireworks);
    const h = start(atLimit(refused, { text: "W", toolCalls: [] }), { picturesAt: MAX_TURNS });
    const result = await h.run;
    expect(h.events.slice(-5)).toEqual(["submit", "call", "withdraw", "submit", "call"]);
    expect(h.wrapUps.slice(-2)).toEqual([WRAP_UP, WRAP_UP]);
    expect(h.submitted.at(-1)![0]!.pictures).toEqual([]);
    expect(h.submitted.at(-1)![0]!.content).toContain("PAGE-AS-TEXT");
    expect(h.memory.refuses("fake", "m1")).toBe(true);
    expect(result.assistantText).toBe("A\n\nW");
    expect(h.logs("fake.executor.wrap-up-failed")).toHaveLength(0);
  });

  it("L14 글로 바꿔도 400 이면 앞 글로 끝나고 모델을 그림 거절로 기억하지 않는다", async () => {
    const bad = (label: string) => httpError(400, `${label}: ${NO_PICTURES_MESSAGES.fireworks}`);
    const h = start(atLimit(bad("first"), bad("second")), { picturesAt: MAX_TURNS });
    const result = await h.run;
    expect(result.assistantText).toBe("A");
    expect(result.cutOff).toBe("turn-limit");
    expect(h.logs("fake.executor.wrap-up-failed")).toHaveLength(1);
    expect(h.memory.refuses("fake", "m1")).toBe(false);
  });
});
