/**
 * T-1208 — a run records each tool the moment it ends, so an attempt that is aborted, times out or throws still
 * leaves what it executed for the next turn; the failover carryover reads the same lines from the record.
 */
import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime, toolCutOffOf } from "../../../src/app/agent/runtime.js";
import type { TranscriptEntry } from "../../../src/app/agent/run-store.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const logger = new InMemoryStructuredLogger();

function makeRuntime(): SpongeAgentRuntime {
  return new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger });
}

function toolLines(runtime: SpongeAgentRuntime, key: string): Array<Extract<TranscriptEntry, { role: "tool" }>> {
  return runtime
    .getSessionTranscript(normalizeStoreSessionKey(key))
    .filter((e): e is Extract<TranscriptEntry, { role: "tool" }> => e.role === "tool");
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The history the next run of `key` sends, joined. */
async function nextTurnHistory(runtime: SpongeAgentRuntime, key: string): Promise<string> {
  let seen = "";
  const { runId } = runtime.run({
    sessionKey: key,
    message: "다음",
    models: ["model-a"],
    runAttempt(input: AttemptInput): AttemptOutput {
      seen = (input.history ?? []).map((m) => m.content).join("\n");
      return { assistantText: "ok" };
    },
  });
  await runtime.wait(runId, { timeoutMs: 2_000 });
  return seen;
}

describe("도구 줄은 도구가 끝날 때 기록된다 (T-1208)", () => {
  it("K1 성공한 run 의 도구 둘은 한 번씩만 기록된다", async () => {
    const runtime = makeRuntime();
    const key = "project:main:k1";
    const { runId } = runtime.run({
      sessionKey: key,
      message: "둘 다",
      models: ["model-a"],
      runAttempt({ onToolCall, onToolResult }): AttemptOutput {
        onToolCall?.("c1", "read", { path: "a" });
        onToolResult?.("c1", "A", false);
        onToolCall?.("c2", "grep", { q: "b" });
        onToolResult?.("c2", "B", false);
        return { assistantText: "끝" };
      },
    });
    const finished = await runtime.wait(runId, { timeoutMs: 2_000 });
    expect(toolLines(runtime, key).map((e) => [e.toolName, e.input, e.result])).toEqual([
      ["read", { path: "a" }, "A"],
      ["grep", { q: "b" }, "B"],
    ]);
    expect(runtime.getSession(normalizeStoreSessionKey(key))?.usage.toolCalls).toBe(2);
    expect((finished as Record<string, unknown>)["status"]).toBe("complete");
  });

  it("K2 도구 A 의 줄은 B 가 끝나기 전에 이미 기록돼 있다", async () => {
    const runtime = makeRuntime();
    const key = "project:main:k2";
    const midway = deferred();
    const release = deferred();
    const { runId } = runtime.run({
      sessionKey: key,
      message: "천천히",
      models: ["model-a"],
      async runAttempt({ onToolCall, onToolResult }): Promise<AttemptOutput> {
        onToolCall?.("a", "read", {});
        onToolResult?.("a", "A", false);
        onToolCall?.("b", "bash", { command: "sleep" });
        midway.resolve();
        await release.promise;
        onToolResult?.("b", "B", false);
        return { assistantText: "끝" };
      },
    });
    await midway.promise;
    expect(toolLines(runtime, key).map((e) => e.toolName)).toEqual(["read"]);
    release.resolve();
    await runtime.wait(runId, { timeoutMs: 2_000 });
    expect(toolLines(runtime, key).map((e) => e.toolName)).toEqual(["read", "bash"]);
  });

  it("K3 중단된 run 과 예외로 끝난 run 도 끝난 도구를 남기고, 다음 턴 기록에 실린다", async () => {
    const runtime = makeRuntime();
    // Aborted by the user after one tool ended.
    const abortedKey = "project:main:k3-abort";
    const toolDone = deferred();
    const aborted = runtime.run({
      sessionKey: abortedKey,
      message: "쓰고 기다려",
      models: ["model-a"],
      async runAttempt({ onToolCall, onToolResult, abortSignal }): Promise<AttemptOutput> {
        onToolCall?.("w1", "write_file", { path: "x" });
        onToolResult?.("w1", "written", false);
        toolDone.resolve();
        return await new Promise<never>((_resolve, reject) => {
          abortSignal?.addEventListener("abort", () => reject(abortSignal.reason ?? new Error("aborted")));
        });
      },
    });
    await toolDone.promise;
    runtime.abort(aborted.runId);
    const abortedResult = await runtime.wait(aborted.runId, { timeoutMs: 2_000 });
    expect((abortedResult as Record<string, unknown>)["status"]).toBe("aborted");
    expect(toolLines(runtime, abortedKey).map((e) => [e.toolName, e.result])).toEqual([["write_file", "written"]]);
    expect(await nextTurnHistory(runtime, abortedKey)).toContain("[tool use: write_file(");

    // Thrown by the provider after one tool ended, with no other candidate.
    const failedKey = "project:main:k3-fail";
    const failed = runtime.run({
      sessionKey: failedKey,
      message: "쓰고 실패",
      models: ["model-a"],
      maxAttempts: 1,
      runAttempt({ onToolCall, onToolResult }): AttemptOutput {
        onToolCall?.("w1", "write_file", { path: "y" });
        onToolResult?.("w1", "written", false);
        throw new Error("provider overloaded");
      },
    });
    const failedResult = await runtime.wait(failed.runId, { timeoutMs: 2_000 });
    expect((failedResult as Record<string, unknown>)["status"]).toBe("error");
    expect(toolLines(runtime, failedKey)).toHaveLength(1);
    expect(await nextTurnHistory(runtime, failedKey)).toContain("[tool use: write_file(");
  });

  it("K8 시간 초과로 끝난 run 의 도구 줄이 다음 턴 기록에 있다", async () => {
    const runtime = makeRuntime();
    const key = "project:main:k8";
    const { runId } = runtime.run({
      sessionKey: key,
      message: "오래 걸림",
      models: ["model-a"],
      timeoutMs: 30,
      async runAttempt({ onToolCall, onToolResult }): Promise<AttemptOutput> {
        onToolCall?.("s1", "schedule", { at: "09:00" });
        onToolResult?.("s1", "scheduled", false);
        return await new Promise<never>(() => {});
      },
    });
    const finished = await runtime.wait(runId, { timeoutMs: 2_000 });
    expect((finished as Record<string, unknown>)["abortReason"]).toBe("timeout");
    expect(toolLines(runtime, key).map((e) => e.toolName)).toEqual(["schedule"]);
    expect(await nextTurnHistory(runtime, key)).toContain("[tool use: schedule(");
  });

  it("K16 시작 없이 온 결과는 줄을 만들지 않는다", async () => {
    const runtime = makeRuntime();
    const key = "project:main:k16";
    const { runId } = runtime.run({
      sessionKey: key,
      message: "짝 없음",
      models: ["model-a"],
      runAttempt({ onToolResult }): AttemptOutput {
        onToolResult?.("unknown-id", "stray", false);
        return { assistantText: "끝" };
      },
    });
    await runtime.wait(runId, { timeoutMs: 2_000 });
    expect(toolLines(runtime, key)).toEqual([]);
  });
});

describe("결과 없이 끝난 시도의 도구 (T-1208 D6)", () => {
  it("K10·K11 onToolCall 만 부르고 던진 시도의 도구는 빈 결과로 기록되고 다음 후보 안내에 실린다", async () => {
    const runtime = makeRuntime();
    const key = "project:main:k10";
    const messages: string[] = [];
    const histories: string[] = [];
    const { runId } = runtime.run({
      sessionKey: key,
      message: "원래 요청",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      runAttempt({ model, turn, history, onToolCall }): AttemptOutput {
        messages.push(turn);
        histories.push((history ?? []).map((m) => `${m.role}:${m.content}`).join("\n"));
        if (model === "model-a") {
          onToolCall?.("t1", "bash", { command: "date" });
          throw new Error("provider overloaded");
        }
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId, { timeoutMs: 2_000 });
    const lines = toolLines(runtime, key);
    expect(lines.map((e) => [e.toolName, e.input, e.result])).toEqual([["bash", { command: "date" }, ""]]);
    expect(runtime.getSession(normalizeStoreSessionKey(key))?.usage.toolCalls).toBe(1);
    // K11: the next candidate is told about it; K7: and the user's words still go once, as the last line.
    expect(messages[1]).toContain('bash {"command":"date"}');
    expect(histories[1]).not.toContain("[tool use: bash(");
  });

  it("K7 실패한 시도가 도구 줄을 남긴 뒤 재시도 — 사용자 말은 한 번, 안내에 이름·인자만", async () => {
    const runtime = makeRuntime();
    const key = "project:main:k7";
    const sent: Array<{ message: string; transcript: ReadonlyArray<{ role: string; content: string }> }> = [];
    const { runId } = runtime.run({
      sessionKey: key,
      message: "원래 요청",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      runAttempt({ model, turn, history, onToolCall, onToolResult }): AttemptOutput {
        sent.push({ message: turn, transcript: history ?? [] });
        if (model === "model-a") {
          onToolCall?.("t1", "bash", { command: "date" });
          onToolResult?.("t1", "SECRET-RESULT", false);
          throw new Error("provider overloaded");
        }
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId, { timeoutMs: 2_000 });
    const second = sent[1]!;
    // The executor appends `message` unless the history already ends with it.
    const last = second.transcript.at(-1);
    const turns = last?.role === "user" && last.content === second.message
      ? second.transcript
      : [...second.transcript, { role: "user", content: second.message }];
    expect(turns.filter((t) => t.role === "user" && t.content.includes("원래 요청"))).toHaveLength(1);
    expect(turns.at(-1)!.content).toBe(second.message);
    expect(second.message).toContain('bash {"command":"date"}');
    expect(second.message).not.toContain("SECRET-RESULT");
    expect(turns.map((t) => t.content).join("\n")).not.toContain("SECRET-RESULT");
  });

  it("K14 빈 결과로 기록된 도구의 실제 결과가 나중에 와도 줄은 늘지 않고 tool.done 은 나간다", async () => {
    const runtime = makeRuntime();
    const key = "project:main:k14";
    const events: RuntimeEvent[] = [];
    runtime.onEvent((event) => {
      events.push(event);
    });
    let lateResult: (() => void) | undefined;
    const lateDelivered = deferred();
    const secondStarted = deferred();
    const finishSecond = deferred();
    const { runId } = runtime.run({
      sessionKey: key,
      message: "늦은 결과",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      async runAttempt({ model, onToolCall, onToolResult }): Promise<AttemptOutput> {
        if (model === "model-a") {
          onToolCall?.("slow", "bash", { command: "sleep" });
          lateResult = () => {
            onToolResult?.("slow", "real result", false);
            lateDelivered.resolve();
          };
          throw new Error("provider overloaded");
        }
        secondStarted.resolve();
        await finishSecond.promise;
        return { assistantText: "ok" };
      },
    });
    await secondStarted.promise;
    lateResult!();
    await lateDelivered.promise;
    finishSecond.resolve();
    await runtime.wait(runId, { timeoutMs: 2_000 });
    expect(toolLines(runtime, key).map((e) => e.result)).toEqual([""]);
    expect(events.some((e) => e.runId === runId && e.stream === "tool.done")).toBe(true);
  });
});

describe("결과 없이 끊긴 도구 줄의 이유 (T-1275)", () => {
  it("TL6·TL9 사용자 중단 — 실행 중이던 도구는 cutOff aborted·빈 결과, 먼저 끝난 도구에는 칸이 없다", async () => {
    const runtime = makeRuntime();
    const key = "project:main:tl6";
    const started = deferred();
    const { runId } = runtime.run({
      sessionKey: key,
      message: "쓰고 오래 걸리는 것",
      models: ["model-a"],
      async runAttempt({ onToolCall, onToolResult, abortSignal }): Promise<AttemptOutput> {
        onToolCall?.("w1", "write_file", { path: "x" });
        onToolResult?.("w1", "written", false);
        onToolCall?.("b1", "bash", { command: "sleep 99" });
        started.resolve();
        return await new Promise<never>((_resolve, reject) => {
          abortSignal?.addEventListener("abort", () => reject(abortSignal.reason ?? new Error("aborted")));
        });
      },
    });
    await started.promise;
    runtime.abort(runId);
    const finished = await runtime.wait(runId, { timeoutMs: 2_000 });
    expect((finished as Record<string, unknown>)["status"]).toBe("aborted");
    const lines = toolLines(runtime, key);
    expect(lines.map((e) => [e.toolName, e.result, e.cutOff])).toEqual([
      ["write_file", "written", undefined],
      ["bash", "", "aborted"],
    ]);
    expect("cutOff" in lines[0]!).toBe(false);
  });

  it("TL7·TL9 run 시간 초과 — 실행 중이던 도구는 cutOff timeout, 먼저 끝난 도구에는 칸이 없다", async () => {
    const runtime = makeRuntime();
    const key = "project:main:tl7";
    const { runId } = runtime.run({
      sessionKey: key,
      message: "오래 걸림",
      models: ["model-a"],
      timeoutMs: 30,
      async runAttempt({ onToolCall, onToolResult }): Promise<AttemptOutput> {
        onToolCall?.("s1", "schedule", { at: "09:00" });
        onToolResult?.("s1", "scheduled", false);
        onToolCall?.("b1", "bash", { command: "sleep 99" });
        return await new Promise<never>(() => {});
      },
    });
    const finished = await runtime.wait(runId, { timeoutMs: 2_000 });
    expect((finished as Record<string, unknown>)["abortReason"]).toBe("timeout");
    const lines = toolLines(runtime, key);
    expect(lines.map((e) => [e.toolName, e.result, e.cutOff])).toEqual([
      ["schedule", "scheduled", undefined],
      ["bash", "", "timeout"],
    ]);
    expect("cutOff" in lines[0]!).toBe(false);
  });

  it("TL8·TL9 시도가 오류로 끝남 — 실행 중이던 도구는 cutOff error, 먼저 끝난 도구에는 칸이 없다", async () => {
    const runtime = makeRuntime();
    const key = "project:main:tl8";
    const { runId } = runtime.run({
      sessionKey: key,
      message: "쓰고 실패",
      models: ["model-a"],
      maxAttempts: 1,
      runAttempt({ onToolCall, onToolResult }): AttemptOutput {
        onToolCall?.("w1", "write_file", { path: "y" });
        onToolResult?.("w1", "written", false);
        onToolCall?.("b1", "bash", { command: "make" });
        throw new Error("provider overloaded");
      },
    });
    const finished = await runtime.wait(runId, { timeoutMs: 2_000 });
    expect((finished as Record<string, unknown>)["status"]).toBe("error");
    const lines = toolLines(runtime, key);
    expect(lines.map((e) => [e.toolName, e.result, e.cutOff])).toEqual([
      ["write_file", "written", undefined],
      ["bash", "", "error"],
    ]);
    expect("cutOff" in lines[0]!).toBe(false);
  });

  it("TL10 결과 보고 없이 정상 반환한 시도의 도구는 cutOff error", async () => {
    const runtime = makeRuntime();
    const key = "project:main:tl10";
    const { runId } = runtime.run({
      sessionKey: key,
      message: "보고 누락",
      models: ["model-a"],
      runAttempt({ onToolCall }): AttemptOutput {
        onToolCall?.("b1", "bash", { command: "date" });
        return { assistantText: "끝" };
      },
    });
    const finished = await runtime.wait(runId, { timeoutMs: 2_000 });
    expect((finished as Record<string, unknown>)["status"]).toBe("complete");
    expect(toolLines(runtime, key).map((e) => [e.toolName, e.result, e.cutOff])).toEqual([["bash", "", "error"]]);
  });

  it("TL13 다음 턴 모델 맥락에 끊김 문장이 보이고 빈 결과(result:)와 다르다", async () => {
    const runtime = makeRuntime();
    const key = "project:main:tl13";
    const { runId } = runtime.run({
      sessionKey: key,
      message: "쓰고 실패",
      models: ["model-a"],
      maxAttempts: 1,
      runAttempt({ onToolCall }): AttemptOutput {
        onToolCall?.("b1", "bash", { command: "make" });
        throw new Error("provider overloaded");
      },
    });
    await runtime.wait(runId, { timeoutMs: 2_000 });
    const history = await nextTurnHistory(runtime, key);
    expect(history).toContain("[tool use: bash(");
    expect(history).toContain("cut off");
    expect(history).toContain("(error)");
    expect(history).not.toContain("→ result: ]");
  });
});

describe("toolCutOffOf — 던진 시도의 끊긴 이유 판정 (T-1275 TL11 대체)", () => {
  // The preparation-stage branch runs before the attempt's executor, so no tool of that attempt can have started;
  // it passes "error" literally. The attempt catch's judgement is checked here instead.
  it("TL11 run 중단·run 시간 초과·provider 시간 초과·중단 뒤 다른 예외·그 밖", () => {
    const abortError = (reason: string): Error => Object.assign(new Error(reason === "timeout" ? "run timed out" : "run aborted"), { name: "AbortError", abortReason: reason });
    expect(toolCutOffOf(abortError("aborted"), "aborted")).toBe("aborted");
    expect(toolCutOffOf(abortError("timeout"), "timeout")).toBe("timeout");
    expect(toolCutOffOf(Object.assign(new Error("request timeout"), { name: "TimeoutError" }), null)).toBe("timeout");
    expect(toolCutOffOf(new Error("compaction failed"), "aborted")).toBe("aborted");
    expect(toolCutOffOf(new Error("provider overloaded"), null)).toBe("error");
  });
});

describe("기록 줄의 시도 번호 (T-1350)", () => {
  it("T-1350 FR5 1시도의 끝난 도구·끊긴 도구는 attempt:1, 2시도의 답은 attempt:2", async () => {
    const runtime = makeRuntime();
    const key = "project:main:fr5";
    const { runId } = runtime.run({
      sessionKey: key,
      message: "요청",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      runAttempt({ model, onToolCall, onToolResult }): AttemptOutput {
        if (model === "model-a") {
          onToolCall?.("t1", "bash", { command: "date" });
          onToolResult?.("t1", "done", false);
          onToolCall?.("t2", "bash", { command: "sleep 20" });
          throw new Error("provider overloaded");
        }
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(runId, { timeoutMs: 2_000 });
    const lines = runtime.getSessionTranscript(normalizeStoreSessionKey(key)).filter((e) => e.role !== "user");
    expect(lines.map((e) => [e.role, e.role === "tool" ? e.cutOff : undefined, e.attempt])).toEqual([
      ["tool", undefined, 1],
      ["tool", "error", 1],
      ["assistant", undefined, 2],
    ]);
  });
});
