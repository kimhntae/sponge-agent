import { describe, it, expect, vi } from "vitest";
import { buildAttemptOnChunk, buildOnChunkWrapper, type AttemptChunkDeps, type TtftContext } from "../../../../src/adapters/providers/_common/chunk-wrapper.js";
import { UsageAggregator } from "../../../../src/platform/observability/usage.js";
import { makeLogger } from "../../../helpers/logger.js";

function ctx(overrides: Partial<TtftContext> = {}): TtftContext {
  return {
    provider: "anthropic",
    model: "claude-sonnet-5",
    granularity: "token",
    startedAt: 1000,
    now: () => 1250,
    usageAggregator: undefined,
    ...overrides,
  };
}

describe("buildOnChunkWrapper — TTFT 계측", () => {
  it("첫 델타에서 provider.ttft를 1회 기록한다", () => {
    const logger = makeLogger();
    const wrapped = buildOnChunkWrapper(undefined, undefined, ctx({ logger }))!;
    wrapped("hello");
    const events = logger.info.mock.calls.filter((c) => c[0] === "provider.ttft");
    expect(events).toHaveLength(1);
    expect(events[0]![1]).toMatchObject({ ttftMs: 250, granularity: "token" });
  });

  it("두 번째 델타부터는 기록하지 않는다 (델타당 비용은 boolean 1회)", () => {
    const logger = makeLogger();
    const wrapped = buildOnChunkWrapper(undefined, undefined, ctx({ logger }))!;
    wrapped("a");
    wrapped("b");
    wrapped("c");
    expect(logger.info.mock.calls.filter((c) => c[0] === "provider.ttft")).toHaveLength(1);
  });

  it("델타가 한 번도 오지 않으면 기록이 없다 (0으로 채우지 않는다)", () => {
    const logger = makeLogger();
    buildOnChunkWrapper(undefined, undefined, ctx({ logger }));
    expect(logger.info.mock.calls.filter((c) => c[0] === "provider.ttft")).toHaveLength(0);
  });

  it("CK-31 ★ executor 가 넘긴 입도로 기록된다 — claudecode block · openai token", () => {
    const cc = makeLogger();
    buildOnChunkWrapper(undefined, undefined, ctx({ provider: "claudecode", granularity: "block", logger: cc }))!("메시지 블록");
    expect(cc.info.mock.calls[0]![1]).toMatchObject({ granularity: "block" });
    const oa = makeLogger();
    buildOnChunkWrapper(undefined, undefined, ctx({ provider: "openai", granularity: "token", logger: oa }))!("tok");
    expect(oa.info.mock.calls[0]![1]).toMatchObject({ granularity: "token" });
  });

  it("CK-30 입도는 provider 이름에서 유도하지 않고 넘긴 값 그대로다 (로그·집계 모두)", () => {
    const logger = makeLogger();
    const usageAggregator = new UsageAggregator();
    const wrapped = buildOnChunkWrapper(
      undefined,
      undefined,
      ctx({ provider: "anthropic", granularity: "block", logger, usageAggregator }),
    )!;
    wrapped("x");
    expect(logger.info.mock.calls.find((c) => c[0] === "provider.ttft")![1]).toMatchObject({ granularity: "block" });
    expect(usageAggregator.listTtft()[0]).toMatchObject({ provider: "anthropic", granularity: "block" });
  });

  it("CK-32 granularity 는 필수다 — 빼면 컴파일 오류", () => {
    // @ts-expect-error — granularity 없이는 TtftContext 가 아니다
    const missing: TtftContext = { provider: "anthropic", model: "m", startedAt: 1 };
    expect(missing.provider).toBe("anthropic");
  });

  it("시계 역행 시 기록하지 않는다", () => {
    const logger = makeLogger();
    const wrapped = buildOnChunkWrapper(undefined, undefined, ctx({ startedAt: 5000, now: () => 1000, logger }))!;
    wrapped("x");
    expect(logger.info.mock.calls.filter((c) => c[0] === "provider.ttft")).toHaveLength(0);
  });

  it("UsageAggregator에도 집계된다", () => {
    const usageAggregator = new UsageAggregator();
    const wrapped = buildOnChunkWrapper(undefined, undefined, ctx({ usageAggregator }))!;
    wrapped("x");
    const ttft = usageAggregator.listTtft();
    expect(ttft).toHaveLength(1);
    expect(ttft[0]).toMatchObject({
      provider: "anthropic",
      granularity: "token",
      sampleCount: 1,
      averageMs: 250,
      minMs: 250,
      maxMs: 250,
    });
  });

  it("계측이 있어도 델타 전달과 크리덴셜 스캔은 그대로다", () => {
    const onChunk = vi.fn();
    const scan = vi.fn();
    const wrapped = buildOnChunkWrapper({ scan } as never, onChunk, ctx())!;
    wrapped("secret-text");
    expect(scan).toHaveBeenCalledWith("secret-text");
    expect(onChunk).toHaveBeenCalledWith("secret-text");
  });

  it("소비자가 없어도 계측 컨텍스트가 있으면 래퍼를 만든다", () => {
    expect(buildOnChunkWrapper(undefined, undefined, ctx())).toBeTypeOf("function");
  });
});

describe("buildOnChunkWrapper — 기존 동작 (계측 없음)", () => {
  it("소비자가 하나도 없으면 undefined (기존 계약)", () => {
    expect(buildOnChunkWrapper(undefined, undefined)).toBeUndefined();
  });

  it("onChunk만 있으면 전달한다", () => {
    const onChunk = vi.fn();
    buildOnChunkWrapper(undefined, onChunk)!("t");
    expect(onChunk).toHaveBeenCalledWith("t");
  });

  it("credentialMonitor만 있으면 스캔한다", () => {
    const scan = vi.fn();
    buildOnChunkWrapper({ scan } as never, undefined)!("t");
    expect(scan).toHaveBeenCalledWith("t");
  });
});

describe("buildAttemptOnChunk — attempt 의 TTFT 맥락을 한 곳에서 조립 (T-1589)", () => {
  function deps(overrides: Partial<AttemptChunkDeps> = {}): AttemptChunkDeps {
    return {
      provider: "openai",
      granularity: "token",
      model: "gpt-5",
      credentialMonitor: undefined,
      logger: undefined,
      usageAggregator: undefined,
      ...overrides,
    };
  }

  it("T-1589 usageAggregator 는 필수 키다 — 빠뜨리면 컴파일 오류 (TtftContext·deps 모두)", () => {
    // @ts-expect-error — usageAggregator key is required (value may be undefined)
    const ctxMissing: TtftContext = { provider: "anthropic", model: "m", granularity: "token", startedAt: 1 };
    // @ts-expect-error — usageAggregator key is required (value may be undefined)
    const depsMissing: AttemptChunkDeps = { provider: "openai", granularity: "token", model: "m", credentialMonitor: undefined, logger: undefined };
    expect(ctxMissing.provider).toBe("anthropic");
    expect(depsMissing.provider).toBe("openai");
  });

  it("T-1589 첫 델타에 deps 의 provider·model·granularity 와 attempt 의 sessionKey·runId 로 기록하고, 호출 시각을 기준으로 잰다", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const logger = makeLogger();
      const usageAggregator = new UsageAggregator();
      const onChunk = vi.fn();
      const scan = vi.fn();
      const wrapped = buildAttemptOnChunk(
        { onChunk, sessionKey: "project:main:cli:main" as never, runId: "run-1" },
        deps({ provider: "claudecode", granularity: "block", model: "sonnet", credentialMonitor: { scan } as never, logger, usageAggregator }),
      )!;
      vi.setSystemTime(10_300);
      wrapped("첫 블록");
      expect(scan).toHaveBeenCalledWith("첫 블록");
      expect(onChunk).toHaveBeenCalledWith("첫 블록");
      expect(logger.info.mock.calls.find((c) => c[0] === "provider.ttft")![1]).toEqual({
        provider: "claudecode",
        model: "sonnet",
        ttftMs: 300,
        granularity: "block",
        sessionKey: "project:main:cli:main",
        runId: "run-1",
      });
      expect(usageAggregator.listTtft()).toHaveLength(1);
      expect(usageAggregator.listTtft()[0]).toMatchObject({ provider: "claudecode", model: "sonnet", granularity: "block", averageMs: 300 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("T-1589 집계기가 없어도 델타는 그대로 전달된다", () => {
    const onChunk = vi.fn();
    const wrapped = buildAttemptOnChunk({ onChunk, sessionKey: undefined as never, runId: "r" }, deps())!;
    expect(() => wrapped("t")).not.toThrow();
    expect(onChunk).toHaveBeenCalledWith("t");
  });
});
