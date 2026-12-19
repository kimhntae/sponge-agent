import { describe, expect, expectTypeOf, it } from "vitest";
import { executeRunAttempt, type NormalizedAttemptResult } from "../../../src/app/agent/attempt-controller.js";
import type { AttemptOutput } from "../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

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

describe("실행 시도", () => {
  it("E4 runAttempt 가 없으면 스스로 답하지 않고 던진다 — 에코 응답 없음", async () => {
    await expect(executeRunAttempt(baseParams)).rejects.toThrow("no attempt executor is set");
  });

  /**
   * ★ AC-8 — 이 객체는 spread가 아니라 필드를 **한 줄씩 옮겨 적는다**.
   * `onNotice: params.onNotice,` 한 줄을 빠뜨리면 컴파일은 통과하고 이벤트만 조용히 안 온다.
   * 이 테스트가 그 함정을 잡는 유일한 장치다 (2026-08-23).
   */
  it("CT-12 (T-141): 정규화된 결과가 usage 의 캐시 읽기·쓰기를 그대로 싣는다", async () => {
    const usage = { inputTokens: 1, outputTokens: 2, model: "m", cacheReadTokens: 30, cacheWriteTokens: 4 };
    const result = await executeRunAttempt({
      ...baseParams,
      runAttempt: async () => ({ assistantText: "x", usage }),
    });
    expect(result.usage).toEqual(usage);
  });

  it("runAttempt 콜백에 onNotice 전달", async () => {
    const notices: Array<[string, string]> = [];
    await executeRunAttempt({
      ...baseParams,
      onNotice: (kind, message) => notices.push([kind, message]),
      async runAttempt({ onNotice }) {
        onNotice?.("repo_doc", "차단됨");
        return { assistantText: "done" };
      },
    });
    expect(notices).toEqual([["repo_doc", "차단됨"]]);
  });

  it("T-1150 onPromptSent 도 executor 까지 옮겨진다 — 빠뜨리면 debug_prompt 가 조용히 사라진다", async () => {
    const seen: unknown[] = [];
    const sent = { kind: "prompt", systemPrompt: "S", prompt: "Human: hi" } as const;
    await executeRunAttempt({
      ...baseParams,
      onPromptSent: (value) => seen.push(value),
      async runAttempt({ onPromptSent }) {
        expect(onPromptSent).toBeTypeOf("function");
        onPromptSent?.(sent);
        return { assistantText: "done" };
      },
    });
    expect(seen).toEqual([sent]);
  });

  it("P-1 onNotice 의 세 번째 인자(options)도 그대로 전달된다", async () => {
    const seen: unknown[][] = [];
    await executeRunAttempt({
      ...baseParams,
      onNotice: (...args) => seen.push(args),
      async runAttempt({ onNotice }) {
        onNotice?.("k", "m", { toolResultText: "X", severity: "info" });
        return { assistantText: "done" };
      },
    });
    expect(seen).toEqual([["k", "m", { toolResultText: "X", severity: "info" }]]);
  });

  it("runAttempt 콜백에 onChunk 전달", async () => {
    const chunks: string[] = [];
    await executeRunAttempt({
      ...baseParams,
      onChunk: (t) => chunks.push(t),
      async runAttempt({ onChunk }) {
        onChunk?.("part1");
        onChunk?.("part2");
        return { assistantText: "done" };
      },
    });
    expect(chunks).toEqual(["part1", "part2"]);
  });

  it("C7·C8 (T-1224) 시도는 history 와 turn 을 그대로 넘긴다 — historyOverride 가 있으면 그것이 history", async () => {
    const turn = "hello\n\n[catch-up notice]";
    const plain = [{ role: "assistant" as const, content: "prior reply" }];
    const compacted = [{ role: "assistant" as const, content: "summary" }];
    const seen: Array<{ history: ReadonlyArray<{ role: string; content: string }>; turn: string }> = [];
    for (const override of [undefined, compacted]) {
      await executeRunAttempt({
        ...baseParams,
        turn,
        history: plain,
        ...(override !== undefined ? { historyOverride: override } : {}),
        async runAttempt(input) {
          seen.push({ history: input.history, turn: input.turn });
          return { assistantText: "ok" };
        },
      });
    }
    expect(seen).toEqual([
      { history: plain, turn },
      { history: compacted, turn },
    ]);
  });

  it("runAttempt 콜백에 history 전달", async () => {
    const received: unknown[] = [];
    await executeRunAttempt({
      ...baseParams,
      history: [
        { role: "user", content: "prior message" },
        { role: "assistant", content: "prior reply" },
      ],
      async runAttempt({ history }) {
        received.push(...history);
        return { assistantText: "ok" };
      },
    });
    expect(received).toHaveLength(2);
    expect((received[0] as { role: string }).role).toBe("user");
    expect((received[1] as { role: string }).role).toBe("assistant");
  });

  it("N1 (T-1248) assistantText 없이 끝나면 빈 문자열로 정규화된다", async () => {
    const result = await executeRunAttempt({ ...baseParams, runAttempt: async () => ({}) });
    expect(result.assistantText).toBe("");
  });

  it("N2 (T-1248) cutOff 는 값 그대로 실린다", async () => {
    const result = await executeRunAttempt({
      ...baseParams,
      runAttempt: async () => ({ assistantText: "부분", cutOff: "output-limit" }),
    });
    expect(result.cutOff).toBe("output-limit");
  });

  it("N3 (T-1248) assistantText·usage 는 입력 그대로 실린다", async () => {
    const usage = { inputTokens: 3, outputTokens: 4, model: "m" };
    const raw = { assistantText: "답", usage, toolCalls: [{ name: "read_file", input: {}, result: "x" }] };
    const result = await executeRunAttempt({
      ...baseParams,
      // A leftover key from an executor built against the old contract.
      runAttempt: async () => raw as unknown as { assistantText: string; usage: typeof usage },
    });
    expect(result.assistantText).toBe("답");
    expect(result.usage).toEqual(usage);
    expect(result).not.toHaveProperty("toolCalls");
  });

  it("T1 (T-1248) AttemptOutput·NormalizedAttemptResult 에 toolCalls 가 없다 — 도구는 onToolCall·onToolResult 로만 나간다", () => {
    expectTypeOf<AttemptOutput>().not.toHaveProperty("toolCalls");
    expectTypeOf<NormalizedAttemptResult>().not.toHaveProperty("toolCalls");
  });
});
