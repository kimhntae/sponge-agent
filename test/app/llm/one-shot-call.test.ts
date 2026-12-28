import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { callOneShotLlm, ONE_SHOT_LATE_FAILURE_EVENT, type OneShotLlmCall, type OneShotLlmResult } from "../../../src/app/llm/one-shot-call.js";
import { CredentialDetectedError } from "../../../src/contracts/security/monitor.js";
import { makeLogger } from "../../helpers/logger.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";

function base(executor: AttemptExecutor, extra: Partial<OneShotLlmCall> = {}): OneShotLlmCall {
  return {
    executor,
    provider: "anthropic",
    model: "m",
    prompt: "질문",
    sessionKey: normalizeStoreSessionKey("project:p1:distill"),
    runIdPrefix: "distill",
    ...extra,
  };
}

/** 신호를 듣지 않고 영원히 끝나지 않는 실행기 — 신호를 무시하는 업체. */
function ignoring(inputs: AttemptInput[] = []): AttemptExecutor {
  return (input) => {
    inputs.push(input);
    return new Promise<AttemptOutput>(() => undefined);
  };
}

/** 신호가 끊기면 AbortError 로 거절하는 실행기. */
function abortable(inputs: AttemptInput[] = []): AttemptExecutor {
  return (input) => {
    inputs.push(input);
    return new Promise<AttemptOutput>((_resolve, reject) => {
      input.abortSignal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("callOneShotLlm", () => {
  it("T0 답을 돌려주고, 실행기에 도구 없는 단발 호출 필드를 채운다", async () => {
    const inputs: AttemptInput[] = [];
    const history = [{ role: "user" as const, content: "안녕" }];
    const result = await callOneShotLlm(
      base(
        (input) => {
          inputs.push(input);
          return { assistantText: "답" } as AttemptOutput;
        },
        { history, timeoutMs: 1000 },
      ),
    );
    expect(result).toEqual({ kind: "ok", text: "답" });
    const input = inputs[0]!;
    expect(input.runId).toMatch(/^distill-[0-9a-f-]{36}$/);
    expect(input.attempt).toBe(1);
    expect(input.toolsDisabled).toBe(true);
    expect(await input.toolRegistry!.listTools()).toHaveLength(0);
    expect(input.sessionKey).toBe("project:p1:distill");
    expect(input.sessionId).toBe("project:p1:distill");
    expect(input.turn).toBe("질문");
    expect(input.history).toEqual(history);
  });

  it("OS-1 (T-1224) history 를 안 주면 실행기는 빈 history 와 prompt 를 turn 으로 받는다", async () => {
    const inputs: AttemptInput[] = [];
    await callOneShotLlm(base((input) => (inputs.push(input), { assistantText: "답" } as AttemptOutput)));
    expect(inputs[0]!.history).toEqual([]);
    expect(inputs[0]!.turn).toBe("질문");
  });

  it("T0 답 글자가 없으면 빈 문자열이다", async () => {
    expect(await callOneShotLlm(base(() => ({}) as AttemptOutput))).toEqual({ kind: "ok", text: "" });
  });

  it("T4 시계가 이기면 timeout 이고 실행기가 받은 신호는 끊긴다", async () => {
    vi.useFakeTimers();
    const inputs: AttemptInput[] = [];
    const pending = callOneShotLlm(base(ignoring(inputs), { timeoutMs: 1000 }));
    await vi.advanceTimersByTimeAsync(999);
    expect(inputs[0]!.abortSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toEqual({ kind: "failed", reason: "timeout" });
    expect("errorName" in result).toBe(false);
    expect(inputs[0]!.abortSignal.aborted).toBe(true);
  });

  it("T5 timeoutMs 가 없으면 시계를 걸지 않고 호출부 신호만 race 한다", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const inputs: AttemptInput[] = [];
    const pending = callOneShotLlm(base(ignoring(inputs), { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    controller.abort();
    expect(await pending).toEqual({ kind: "failed", reason: "aborted" });
    expect(inputs[0]!.abortSignal.aborted).toBe(true);
  });

  it("T6 이미 끊긴 신호면 실행기를 부르지 않는다", async () => {
    const controller = new AbortController();
    controller.abort();
    const executor = vi.fn(ignoring());
    const result = await callOneShotLlm(base(executor, { signal: controller.signal, timeoutMs: 1000 }));
    expect(result).toEqual({ kind: "failed", reason: "aborted" });
    expect("errorName" in result).toBe(false);
    expect(executor).not.toHaveBeenCalled();
  });

  it("T7 오류는 name 만 넘기고 메시지는 어디에도 남기지 않는다", async () => {
    const logger = makeLogger();
    const result = await callOneShotLlm(
      base(
        async () => {
          throw new TypeError("secret prompt text");
        },
        { logger, timeoutMs: 1000 },
      ),
    );
    expect(result).toEqual({ kind: "failed", reason: "error", errorName: "TypeError", errorKind: "unknown" });
    expect(JSON.stringify(result)).not.toContain("secret prompt text");
    expect(JSON.stringify([logger.debug.mock.calls, logger.warn.mock.calls])).not.toContain("secret prompt text");
  });

  it("T7b 오류 종류는 classifyError 의 고정 단어로 돌려준다(한도·인증·그 밖)", async () => {
    const kinds: Record<string, unknown> = {};
    for (const [label, error] of [
      ["rate", Object.assign(new Error("slow down"), { status: 429 })],
      ["auth", Object.assign(new Error("nope"), { status: 401 })],
      ["plain", new Error("x")],
    ] as const) {
      const result = await callOneShotLlm(
        base(async () => {
          throw error;
        }),
      );
      kinds[label] = result.kind === "failed" && result.reason === "error" ? result.errorKind : undefined;
    }
    expect(kinds).toEqual({ rate: "rate_limit", auth: "auth", plain: "unknown" });
  });

  it("K12 답에서 키 모양이 잡힌 정비 호출은 그 종류로 돌려준다 (T-2267)", async () => {
    const result = await callOneShotLlm(
      base(async () => {
        throw new CredentialDetectedError("aws_access_key");
      }),
    );
    expect(result).toMatchObject({ kind: "failed", reason: "error", errorKind: "credential_in_answer" });
  });

  it("T8 Error 가 아닌 것을 던지면 errorName 은 unknown", async () => {
    const result = await callOneShotLlm(
      base(async () => {
        throw "boom";
      }),
    );
    expect(result).toEqual({ kind: "failed", reason: "error", errorName: "unknown", errorKind: "unknown" });
  });

  it("T9 실행기가 동기로 던져도 한 promise 로 감싸 error 가 된다", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const result = await callOneShotLlm(
        base((() => {
          throw new RangeError("sync");
        }) as unknown as AttemptExecutor),
      );
      expect(result).toEqual({ kind: "failed", reason: "error", errorName: "RangeError", errorKind: "unknown" });
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("T1 race 뒤에 온 거절은 삼키고 debug 로 남긴다", async () => {
    vi.useFakeTimers();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const logger = makeLogger();
      let rejectLate: (error: Error) => void = () => undefined;
      const executor: AttemptExecutor = () =>
        new Promise<AttemptOutput>((_resolve, reject) => {
          rejectLate = reject;
        });
      const pending = callOneShotLlm(base(executor, { timeoutMs: 1000, logger, logFields: { projectId: "p1" } }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toEqual({ kind: "failed", reason: "timeout" });
      rejectLate(new Error("late secret"));
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(logger.debug.mock.calls).toEqual([
        [ONE_SHOT_LATE_FAILURE_EVENT, { projectId: "p1", runIdPrefix: "distill", error: "Error" }],
      ]);
      expect(JSON.stringify(logger.debug.mock.calls)).not.toContain("late secret");
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("T1 호출부가 이벤트 이름을 주면 그 이름으로 남긴다", async () => {
    vi.useFakeTimers();
    const logger = makeLogger();
    const pending = callOneShotLlm(base(abortable(), { timeoutMs: 10, logger, lateFailureEvent: "x.late" }));
    await vi.advanceTimersByTimeAsync(10);
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.debug.mock.calls[0]?.[0]).toBe("x.late");
  });

  it("T2 끊긴 실행기의 거절이 사유를 error 로 바꾸지 않는다", async () => {
    vi.useFakeTimers();
    const timedOut = callOneShotLlm(base(abortable(), { timeoutMs: 100 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(await timedOut).toEqual({ kind: "failed", reason: "timeout" });

    const controller = new AbortController();
    const aborted = callOneShotLlm(base(abortable(), { timeoutMs: 100, signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await aborted).toEqual({ kind: "failed", reason: "aborted" });
  });

  it("T3 어떤 결과로 끝나도 타이머와 호출부 신호의 리스너가 남지 않는다", async () => {
    vi.useFakeTimers();
    const cases: Array<{ executor: AttemptExecutor; abort?: boolean; advance?: number }> = [
      { executor: () => ({ assistantText: "ok" }) as AttemptOutput },
      { executor: async () => { throw new Error("x"); } },
      { executor: ignoring(), advance: 1000 },
      { executor: ignoring(), abort: true },
    ];
    for (const c of cases) {
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, "addEventListener");
      const remove = vi.spyOn(controller.signal, "removeEventListener");
      const pending = callOneShotLlm(base(c.executor, { timeoutMs: 1000, signal: controller.signal }));
      await vi.advanceTimersByTimeAsync(0);
      if (c.abort) controller.abort();
      if (c.advance) await vi.advanceTimersByTimeAsync(c.advance);
      await pending;
      expect(vi.getTimerCount()).toBe(0);
      expect(remove.mock.calls.length).toBe(add.mock.calls.length);
    }
  });

  it("T11 시계와 호출부 신호가 같은 틱이면 먼저 정해진 사유 하나로 끝난다", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = callOneShotLlm(base(abortable(), { timeoutMs: 100, signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(99);
    setTimeout(() => controller.abort(), 1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.kind).toBe("failed");
    expect(["timeout", "aborted"]).toContain((result as { reason: string }).reason);
  });
});

describe("callOneShotLlm — cut-off answers (T-1218)", () => {
  it("실행기가 cutOff 를 주면 ok 가 아니라 cut 으로 돌려준다 — 부분 글과 이유를 함께", async () => {
    const result = await callOneShotLlm(base(() => ({ assistantText: "반쯤", cutOff: "output-limit" }) as AttemptOutput));
    expect(result).toEqual({ kind: "cut", text: "반쯤", why: "output-limit" });
  });

  it("T-2057 C21 대화 공간이 차서 끊긴 답도 글과 이유를 담은 cut 이다", async () => {
    const result = await callOneShotLlm(base(() => ({ assistantText: "반쯤", cutOff: "context-full" }) as AttemptOutput));
    expect(result).toEqual({ kind: "cut", text: "반쯤", why: "context-full" });
  });

  it("안전 거절(refusal)로 빈 글이 와도 cut 이다", async () => {
    const result = await callOneShotLlm(base(() => ({ cutOff: "refusal" }) as AttemptOutput));
    expect(result).toEqual({ kind: "cut", text: "", why: "refusal" });
  });
});

// T-1226 — 빈 답(empty)은 잘림이 아니라 호출자가 읽을 빈 글이다. 끝까지 오지 않은 답은 cut.
describe("callOneShotLlm — empty·incomplete-stream (T-1226)", () => {
  it("OS1 cutOff empty → ok, 글 \"\"", async () => {
    const result = await callOneShotLlm(base(() => ({ assistantText: "", cutOff: "empty" }) as AttemptOutput));
    expect(result).toEqual({ kind: "ok", text: "" });
  });

  it("OS2 cutOff incomplete-stream → cut", async () => {
    const result = await callOneShotLlm(base(() => ({ assistantText: "반", cutOff: "incomplete-stream" }) as AttemptOutput));
    expect(result).toEqual({ kind: "cut", text: "반", why: "incomplete-stream" });
  });

  it("OS4 cut.why 에 empty 는 들어가지 않는다 (typecheck)", () => {
    // @ts-expect-error — empty 는 cut 이 아니다
    const r: OneShotLlmResult = { kind: "cut", text: "", why: "empty" };
    expect(r.kind).toBe("cut");
  });
});

describe("callOneShotLlm — 깨어 있던 시간 제한 (T-1515, design §5 O1~O5)", () => {
  type Armed = { ms: number; fire: () => void; cancelled: number };
  function fakeTimer() {
    const armed: Armed[] = [];
    const timer: AwakeTimer = {
      awakeTimeout(ms, fire) {
        const entry: Armed = { ms, fire, cancelled: 0 };
        armed.push(entry);
        return () => {
          entry.cancelled++;
        };
      },
    };
    return { timer, armed };
  }
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  it("O1 주입한 타이머가 차면 timeout 이고 실행기의 신호가 끊긴다", async () => {
    const { timer, armed } = fakeTimer();
    const inputs: AttemptInput[] = [];
    const pending = callOneShotLlm(base(ignoring(inputs), { timeoutMs: 5000, timer }));
    await settle();
    expect(armed.map((a) => a.ms)).toEqual([5000]);
    armed[0]!.fire();
    expect(await pending).toEqual({ kind: "failed", reason: "timeout" });
    expect(inputs[0]!.abortSignal.aborted).toBe(true);
  });

  it("O2 답이 먼저 오면 타이머를 풀고, 뒤늦게 차도 결과·신호가 그대로다", async () => {
    const { timer, armed } = fakeTimer();
    const inputs: AttemptInput[] = [];
    const result = await callOneShotLlm(
      base((input) => (inputs.push(input), { assistantText: "답" } as AttemptOutput), { timeoutMs: 5000, timer }),
    );
    expect(result).toEqual({ kind: "ok", text: "답" });
    expect(armed[0]!.cancelled).toBe(1);
    armed[0]!.fire();
    await settle();
    expect(inputs[0]!.abortSignal.aborted).toBe(false);
  });

  it("O3 timeoutMs 가 없으면 타이머를 걸지 않는다", async () => {
    const { timer, armed } = fakeTimer();
    const result = await callOneShotLlm(base(() => ({ assistantText: "답" }) as AttemptOutput, { timer }));
    expect(result).toEqual({ kind: "ok", text: "답" });
    expect(armed).toEqual([]);
  });

  it("O4 바깥 신호가 끊기면 aborted 이고 타이머를 푼다", async () => {
    const { timer, armed } = fakeTimer();
    const controller = new AbortController();
    const pending = callOneShotLlm(base(abortable(), { timeoutMs: 5000, timer, signal: controller.signal }));
    await settle();
    controller.abort();
    expect(await pending).toEqual({ kind: "failed", reason: "aborted" });
    expect(armed[0]!.cancelled).toBe(1);
  });

  it("O5 타이머를 주지 않으면 벽시계로 timeout 한다 (회귀)", async () => {
    expect(await callOneShotLlm(base(ignoring(), { timeoutMs: 20 }))).toEqual({ kind: "failed", reason: "timeout" });
  });
});
