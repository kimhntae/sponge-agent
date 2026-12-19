/**
 * D18 (T-576) — 세 API 실행기가 함께 쓰는 뼈대: 공통 옵션에서 만든 도구 실행 deps, 컨텍스트 초과 변환.
 */
import { describe, expect, it } from "vitest";
import { buildDeps, requestSignal, resolveTools, type ApiExecutorOptions } from "../../../../src/adapters/providers/_common/api-executor.js";
import {
  ANTHROPIC_OVERFLOW_PATTERNS,
  GEMINI_OVERFLOW_PATTERNS,
  OPENAI_OVERFLOW_PATTERNS,
  throwIfContextOverflow,
} from "../../../../src/adapters/providers/_common/overflow-utils.js";
import { ContextOverflowError } from "../../../../src/contracts/compaction/context-overflow.js";
import { emptyToolRegistry } from "../../../../src/core/tools/empty-registry.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";

describe("buildDeps (D18)", () => {
  it("공통 옵션의 도구 실행 필드를 같은 참조로, model 은 인자로 넘긴다 — toolRegistry 는 조립 시 레지스트리", () => {
    const options: ApiExecutorOptions = {
      apiKey: "k",
      model: "configured-model",
      toolRegistry: emptyToolRegistry(),
      toolPolicy: allowAllPolicy(),
      logger: new InMemoryStructuredLogger(),
      hookRegistry: { emit: async () => undefined } as never,
      injectionScan: { enabled: false } as never,
    };
    const deps = buildDeps(options, "run-model");
    expect(deps.model).toBe("run-model");
    expect(deps.toolRegistry).toBe(options.toolRegistry);
    expect(deps.toolPolicy).toBe(options.toolPolicy);
    expect(deps.logger).toBe(options.logger);
    expect(deps.hookRegistry).toBe(options.hookRegistry);
    expect(deps.injectionScan).toBe(options.injectionScan);
  });
});

describe("resolveTools·requestSignal (T-1218)", () => {
  const assembled = emptyToolRegistry();
  const perRun = emptyToolRegistry();

  it("toolsDisabled 면 등록부가 있어도 도구가 없다", () => {
    expect(resolveTools({ toolRegistry: perRun, toolsDisabled: true }, { toolRegistry: assembled })).toBeUndefined();
  });

  it("run 단위 등록부가 조립 시점 등록부보다 앞선다", () => {
    expect(resolveTools({ toolRegistry: perRun }, { toolRegistry: assembled })).toBe(perRun);
    expect(resolveTools({}, { toolRegistry: assembled })).toBe(assembled);
  });

  it("요청 옵션에 시도의 abortSignal 을 실어 SDK 호출에 넘긴다", () => {
    const abortSignal = new AbortController().signal;
    expect(requestSignal({ abortSignal }).signal).toBe(abortSignal);
  });
});

describe("throwIfContextOverflow (D18)", () => {
  it.each([
    ["anthropic", ANTHROPIC_OVERFLOW_PATTERNS, "prompt is too long: 300000 tokens"],
    ["openai", OPENAI_OVERFLOW_PATTERNS, "context_length_exceeded"],
    ["gemini", GEMINI_OVERFLOW_PATTERNS, "input token count exceeds the maximum number of tokens"],
  ])("%s 초과 문구는 정본 ContextOverflowError 로 바뀐다", (_label, patterns, message) => {
    let thrown: unknown;
    try {
      throwIfContextOverflow(new Error(message), patterns);
    } catch (e: unknown) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ContextOverflowError);
    expect((thrown as Error).message).toBe(message);
  });

  it("초과가 아닌 오류·Error 가 아닌 값은 던지지 않고 돌아온다", () => {
    expect(() => throwIfContextOverflow(new Error("rate limited"), OPENAI_OVERFLOW_PATTERNS)).not.toThrow();
    expect(() => throwIfContextOverflow("context_length_exceeded", OPENAI_OVERFLOW_PATTERNS)).not.toThrow();
  });
});
