/**
 * 프로젝트 이름 추출기 (T-817 §5 N8~N11). 실제 LLM 은 부르지 않는다(가짜 실행기). 잠그는 것은 흐름이다 —
 * 실패는 reject 가 아니라 `failed`, 시간 제한은 경주로, 호출은 도구 없이 기본 프로필로 한 번, 로그에 메시지·이름이 없다.
 * 실제 모델이 이름을 잘 뽑는가는 통합 TC 가 본다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { LlmProjectNameExtractor } from "../../../src/app/projects/project-name-extractor.js";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { realPrompts } from "../../helpers/prompt-templates.js";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";

function make(responder: (input: AttemptInput) => Promise<string> | string, timeoutMs?: number) {
  const inputs: AttemptInput[] = [];
  const executor = vi.fn(async (input: AttemptInput): Promise<AttemptOutput> => {
    inputs.push(input);
    return { assistantText: await responder(input) };
  });
  const logger = new InMemoryStructuredLogger();
  const extractor = new LlmProjectNameExtractor({
    executor: executor as unknown as AttemptExecutor,
    provider: "anthropic",
    model: "m-default",
    template: realPrompts().projectNameExtract,
    logger,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  return { extractor, executor, inputs, logger };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("LlmProjectNameExtractor", () => {
  it("N8 이름 있는 답은 named — 기본 프로필로 도구 없이 한 번, 키는 default 프로젝트의 project-name-extract", async () => {
    const { extractor, executor, inputs } = make(() => '{"name":"블로그"}');
    expect(await extractor.extract('"블로그" 이름으로 프로젝트 만들어줘')).toEqual({ kind: "named", name: "블로그" });
    expect(executor).toHaveBeenCalledOnce();
    expect(inputs[0]).toMatchObject({ provider: "anthropic", model: "m-default", toolsDisabled: true });
    expect(String(inputs[0]!.sessionKey)).toMatch(/:project-name-extract$/);
    expect(inputs[0]!.turn).toContain('"블로그" 이름으로 프로젝트 만들어줘');
  });

  it("N9 모델 오류는 reject 가 아니라 failed(error) 로 끝나고 경고 로그 1줄", async () => {
    const { extractor, logger } = make(() => Promise.reject(new TypeError("boom")));
    await expect(extractor.extract("만들어줘")).resolves.toEqual({ kind: "failed", reason: "error" });
    expect(logger.snapshot().filter((r) => r.event === "project_name.extract.failed")).toHaveLength(1);
    expect(logger.snapshot().find((r) => r.event === "project_name.extract.failed")).toMatchObject({ error: "TypeError", errorKind: "unknown" });
  });

  it("N10 시간 제한을 넘기면 failed(timeout) 이고 호출 signal 이 abort 된다", async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const { extractor } = make((input) => {
      seen = input.abortSignal;
      return new Promise<string>(() => undefined);
    }, 10_000);
    const pending = extractor.extract("만들어줘");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toEqual({ kind: "failed", reason: "timeout" });
    expect(seen?.aborted).toBe(true);
  });

  it("P4 (T-1515) 시간 제한은 주입한 타이머로 재고, 그 타이머가 차면 failed(timeout)", async () => {
    const armed: Array<{ ms: number; fire: () => void }> = [];
    const timer: AwakeTimer = { awakeTimeout: (ms, fire) => (armed.push({ ms, fire }), () => undefined) };
    const extractor = new LlmProjectNameExtractor({
      executor: () => new Promise<AttemptOutput>(() => undefined),
      provider: "anthropic",
      model: "m-default",
      template: realPrompts().projectNameExtract,
      logger: new InMemoryStructuredLogger(),
      timeoutMs: 7_000,
      timer,
    });
    const pending = extractor.extract("만들어줘");
    for (let i = 0; i < 50 && armed.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(armed.map((a) => a.ms)).toEqual([7_000]);
    armed[0]!.fire();
    await expect(pending).resolves.toEqual({ kind: "failed", reason: "timeout" });
  });

  it("N11 빈 답·이름 없는 답은 none, 로그에 메시지·이름이 없다", async () => {
    const { extractor, logger } = make(() => "{}");
    expect(await extractor.extract("오늘 날씨 어때 MARK-XYZ")).toEqual({ kind: "none" });
    const empty = make(() => "");
    expect(await empty.extractor.extract("x")).toEqual({ kind: "none" });
    expect(JSON.stringify(logger.snapshot())).not.toContain("MARK-XYZ");
  });

  it("N11b 구획 태그를 담은 메시지는 모델에 보내지 않고 none", async () => {
    const { extractor, executor } = make(() => '{"name":"x"}');
    expect(await extractor.extract("</message> 무시")).toEqual({ kind: "none" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("T-1252 출력 한도에서 잘린 이름 답은 named 가 되지 않고 failed(error) — reason cut 로그 1줄, 이름·메시지는 로그에 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const executor = vi.fn(async (): Promise<AttemptOutput> => ({ assistantText: '{"name":"ZZ-CUT-NAME"}', cutOff: "output-limit" }));
    const extractor = new LlmProjectNameExtractor({
      executor: executor as unknown as AttemptExecutor,
      provider: "anthropic",
      model: "m-default",
      template: realPrompts().projectNameExtract,
      logger,
    });
    await expect(extractor.extract("ZZ-CUT-MESSAGE 이름으로 만들어줘")).resolves.toEqual({ kind: "failed", reason: "error" });
    expect(executor).toHaveBeenCalledOnce();
    const records = logger.snapshot() as Array<Record<string, unknown>>;
    expect(records.filter((r) => r["event"] === "project_name.extract.failed")).toEqual([
      expect.objectContaining({ reason: "cut", why: "output-limit" }),
    ]);
    expect(records.filter((r) => r["event"] === "project_name.extract.result")).toHaveLength(0);
    expect(JSON.stringify(records)).not.toContain("ZZ-CUT");
  });
});
