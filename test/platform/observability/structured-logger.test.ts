import { describe, expect, it, vi } from "vitest";
import v8 from "node:v8";
import vm from "node:vm";
import {
  InMemoryStructuredLogger,
  SinkStructuredLogger,
  type LogEntry,
  type LogSink,
} from "../../../src/platform/observability/structured-logger.js";

const NOW = () => "2026-03-15T12:00:00.000Z";

/** GC 를 강제로 돌린다 — 테스트 프로세스가 `--expose-gc` 없이 떠도 쓸 수 있게 플래그를 켜고 새 컨텍스트에서 `gc` 를 꺼낸다. */
function forceGc(): void {
  v8.setFlagsFromString("--expose_gc");
  const gc = vm.runInNewContext("gc") as () => void;
  gc();
  gc();
}

describe("구조화 로거 — 메모리 로거(테스트용)", () => {
  it("자식 로거는 상태 공유, 스냅샷은 복사", () => {
    const logger = new InMemoryStructuredLogger({ now: NOW });
    const child = logger.child({ component: "runtime" });

    child.info("agent.run.started", { runId: "run-1" });

    const entries = logger.snapshot();
    entries[0]!["component"] = "mutated";

    expect(logger.snapshot()).toEqual([
      {
        at: "2026-03-15T12:00:00.000Z",
        level: "info",
        event: "agent.run.started",
        component: "runtime",
        runId: "run-1",
      },
    ]);
  });

  it("sink 미지정 시 기존과 동일하게 예외 없이 동작한다", () => {
    const logger = new InMemoryStructuredLogger();
    expect(() => logger.error("some.error", { detail: "x" })).not.toThrow();
    expect(logger.snapshot()).toHaveLength(1);
  });

  it("T-495 메모리 로거는 sink 를 받지 않는다", () => {
    const sink: LogSink = { write: vi.fn() };
    // @ts-expect-error — the in-memory logger has no sink option
    const logger = new InMemoryStructuredLogger({ sink });
    logger.info("x");
    expect(sink.write).not.toHaveBeenCalled();
  });
});

describe("구조화 로거 — sink 로거(운영용)", () => {
  it("sink 주입 시 log() 호출이 sink.write()를 트리거한다", () => {
    const sink: LogSink = { write: vi.fn() };
    const logger = new SinkStructuredLogger({ sink });

    logger.info("gateway.started", { port: 3000 });

    expect(sink.write).toHaveBeenCalledTimes(1);
    expect(sink.write).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", event: "gateway.started", port: 3000 }),
    );
  });

  it("child()로 파생된 로거도 루트의 sink를 공유한다", () => {
    const sink: LogSink = { write: vi.fn() };
    const logger = new SinkStructuredLogger({ sink });
    const child = logger.child({ component: "cron" });

    child.warn("cron.job.failed", { jobId: "job-1" });

    expect(sink.write).toHaveBeenCalledTimes(1);
    expect(sink.write).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", event: "cron.job.failed", component: "cron", jobId: "job-1" }),
    );
  });

  it("T-495 2단 child 까지 루트의 sink 로 가고 바인딩이 합쳐진다", () => {
    const received: LogEntry[] = [];
    const root = new SinkStructuredLogger({ sink: { write: (entry) => void received.push(entry) } });
    const child = root.child({ a: 1 });
    const grandchild = child.child({ b: 2 });

    root.info("root.event");
    child.info("child.event");
    grandchild.info("grandchild.event");

    expect(received.map((entry) => entry.event)).toEqual(["root.event", "child.event", "grandchild.event"]);
    expect(received[2]).toMatchObject({ a: 1, b: 2 });
  });

  it("T-495 sink 로거에는 snapshot 이 없다", () => {
    const logger = new SinkStructuredLogger({ sink: { write: () => undefined } });
    expect("snapshot" in logger).toBe(false);
    // @ts-expect-error — the sink logger exposes no record reader
    expect(() => logger.snapshot()).toThrow(TypeError);
  });

  it("T-495 sink 로거는 sink 가 필수다", () => {
    // @ts-expect-error — sink is required
    expect(() => new SinkStructuredLogger()).toThrow(TypeError);
  });

  it("T-495 두 로거는 같은 모양의 기록을 만든다", () => {
    const received: LogEntry[] = [];
    const sinkLogger = new SinkStructuredLogger({ sink: { write: (entry) => void received.push(entry) }, now: NOW });
    const memoryLogger = new InMemoryStructuredLogger({ now: NOW });

    sinkLogger.child({ component: "c" }).warn("same.event", { detail: { n: 1 } });
    memoryLogger.child({ component: "c" }).warn("same.event", { detail: { n: 1 } });

    expect(received[0]).toEqual(memoryLogger.snapshot()[0]);
  });

  it("T-495 sink 에 넘긴 기록은 호출자 객체와 분리된다", () => {
    const received: LogEntry[] = [];
    const logger = new SinkStructuredLogger({ sink: { write: (entry) => void received.push(entry) } });
    const fields = { detail: { n: 1 } };

    logger.info("x", fields);
    fields.detail.n = 2;

    expect(received[0]).toMatchObject({ detail: { n: 1 } });
  });

  it("T-495 sink 로거는 sink 로 보낸 기록을 보관하지 않는다", async () => {
    let last: WeakRef<LogEntry> | undefined;
    const logger = new SinkStructuredLogger({ sink: { write: (entry) => void (last = new WeakRef(entry)) } });

    forceGc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 20_000; i += 1) {
      logger.info("bulk.event", { payload: `${i}:`.padEnd(1024, "x") });
    }
    // A WeakRef target stays alive until the current job ends, so yield before collecting.
    await new Promise((resolve) => setImmediate(resolve));
    forceGc();
    const growth = process.memoryUsage().heapUsed - before;

    // Retaining 20,000 records of ~1KB would grow the heap by at least ~20MB.
    expect(growth).toBeLessThan(5 * 1024 * 1024);
    expect(last?.deref()).toBeUndefined();
  });
});
