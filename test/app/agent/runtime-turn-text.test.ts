import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { runToolLoop } from "../../../src/adapters/providers/_common/run-loop.js";
import type { AttemptExecutor, AttemptInput } from "../../../src/contracts/execution.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import { allowAllPolicy } from "../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../helpers/listed-tools.js";
import { turnOf } from "../../helpers/tool-loop-turn.js";

// T-1995 — 화면 조각·답 이벤트(예약 결과가 읽는다)·기록·다음 실행의 문맥이 같은 글이다.

/** 첫 턴은 `said` 와 도구, 둘째 턴은 `answer`(오류면 던진다). */
const twoTurns = (said: string, answer: string | Error): AttemptExecutor => (input) =>
  runToolLoop({
    input,
    deps: { model: "m1", toolPolicy: allowAllPolicy(), toolRegistry: { listTools: listKnownTools, executeTool: async () => "ok" } },
    model: "m1",
    providerName: "fake",
    onChunk: input.onChunk,
    callModel: async (turn, _wrapUp, onText) => {
      const text = turn === 0 ? said : answer;
      if (text instanceof Error) throw text;
      onText(text);
      return turnOf({ text, toolCalls: turn === 0 ? [{ id: "c0", name: "bash", input: {} }] : [] });
    },
    submitToolResults: () => undefined,
    replaceTurn: () => undefined,
    withdrawToolResults: () => undefined,
  });

function setup() {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: new InMemoryStructuredLogger() });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));
  const textsOf = (stream: string, key: string) =>
    events.filter((e) => e.stream === stream).map((e) => (e.data as Record<string, unknown>)[key]);
  return { runtime, textsOf };
}

describe("runtime — 턴 사이의 글 (T-1995)", () => {
  const sessionKey = "project:main:turn-text";

  it("네 곳의 글이 같다", async () => {
    const { runtime, textsOf } = setup();
    const whole = "내려보겠습니다.\n\n## 21쪽";
    const first = runtime.run({ sessionKey, message: "q", models: ["m1"], runAttempt: twoTurns("내려보겠습니다.", "## 21쪽") });
    await runtime.wait(first.runId);
    expect(textsOf("chunk", "delta").join("")).toBe(whole);
    expect(textsOf("assistant", "text")).toEqual([whole]);
    expect(runtime.runStore.getSessionTranscript(first.sessionId).find((e) => e.role === "assistant")).toMatchObject({ text: whole });

    let next: AttemptInput | undefined;
    const second = runtime.run({
      sessionKey, message: "계속", models: ["m1"],
      runAttempt: async (input) => {
        next = input;
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(second.runId);
    expect(next!.history.some((h) => h.role === "assistant" && h.content.includes(whole))).toBe(true);
  });

  it("다른 모델로 넘어가면 그 답은 구분 없이 새로 시작한다", async () => {
    const { runtime, textsOf } = setup();
    const run = runtime.run({
      sessionKey, message: "q", models: ["m1", "m2"],
      runAttempt: (input) => (input.attempt === 1 ? twoTurns("버린 글", new Error("overloaded")) : twoTurns("A", "B"))(input),
    });
    await runtime.wait(run.runId);
    expect(textsOf("chunk", "delta")).toEqual(["버린 글", "A", "\n\nB"]);
    expect(textsOf("assistant", "text")).toEqual(["A\n\nB"]);
  });
});
