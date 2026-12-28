import { describe, expect, it, vi } from "vitest";
import v8 from "node:v8";
import vm from "node:vm";
import { inspect } from "node:util";
import {
  InMemoryStructuredLogger,
  SinkStructuredLogger,
  type LogEntry,
  type LogSink,
  type StructuredLogger,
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

describe("구조화 로거 — 키 모양 가리기 (T-2262)", () => {
  // 비밀 검사에 걸리지 않게 조각을 이어 만든 지어낸 값이다.
  const O = "sk" + "-" + "a".repeat(24);
  const A = "AKIA" + "IOSFODNN7EXAMPLE";
  const G = "AIza" + "a".repeat(35);
  const O_MARK = "[REDACTED:openai_api_key]";
  const A_MARK = "[REDACTED:aws_access_key]";
  const G_MARK = "[REDACTED:google_api_key]";

  const LOGGERS: [string, () => { logger: StructuredLogger; records: () => LogEntry[] }][] = [
    ["메모리 로거", () => {
      const logger = new InMemoryStructuredLogger({ now: NOW });
      return { logger, records: () => logger.snapshot() };
    }],
    ["sink 로거", () => {
      const received: LogEntry[] = [];
      return { logger: new SinkStructuredLogger({ sink: { write: (entry) => void received.push(entry) }, now: NOW }), records: () => received };
    }],
  ];

  describe.each(LOGGERS)("%s", (_name, make) => {
    it("C1 키가 아닌 값은 그대로다", () => {
      const { logger, records } = make();
      const fields = {
        sessionKey: "telegram:123456789:topic:42",
        runId: "0b9f6c1e-3c55-4a1e-9b0a-5f1d2e3c4b5a",
        sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
        commit: "2f0a9111c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5",
        jobId: "cron-0b9f6c1e-3c55-4a1e-9b0a-5f1d2e3c4b5a",
        path: "/Users/u/.sponge/projects/task-list-review/logs/2026-12-24.jsonl",
        text: "평범한 한글 문장입니다",
        empty: "",
        short: "sk-short123",
        count: 3,
        ok: true,
        none: null,
        nested: { list: ["a", 1, { b: "c" }] },
      };
      logger.info("some.event", fields);
      expect(records()).toEqual([{ at: NOW(), level: "info", event: "some.event", ...fields }]);
    });

    it("C2 맨 위 칸·중첩 객체·배열의 키를 가리고 앞뒤 글은 남긴다", () => {
      const { logger, records } = make();
      logger.warn("e", {
        message: `401 ${O} 끝`,
        error: { body: { text: A } },
        list: [G, [`x ${O}`], { k: A }],
        two: `${O} ${A}`,
      });
      expect(records()[0]).toEqual({
        at: NOW(),
        level: "warn",
        event: "e",
        message: `401 ${O_MARK} 끝`,
        error: { body: { text: A_MARK } },
        list: [G_MARK, [`x ${O_MARK}`], { k: A_MARK }],
        two: `${O_MARK} ${A_MARK}`,
      });
      const line = JSON.stringify(records()[0]);
      for (const key of [O, A, G]) expect(line).not.toContain(key);
    });

    it("C3 child 바인딩도 가리고 되풀이해도 같다", () => {
      const { logger, records } = make();
      const child = logger.child({ a: O }).child({ b: { c: A } });
      child.warn("e", { d: G });
      child.warn("e", { d: G });
      const expected = { at: NOW(), level: "warn", event: "e", a: O_MARK, b: { c: A_MARK }, d: G_MARK };
      expect(records()).toEqual([expected, expected]);
    });

    it("C4 호출자의 객체는 바뀌지 않는다", () => {
      const { logger, records } = make();
      const fields = { detail: { m: O }, list: [A] };
      const bindings = { auth: { k: G } };
      logger.child(bindings).info("e", fields);
      expect(fields).toEqual({ detail: { m: O }, list: [A] });
      expect(bindings).toEqual({ auth: { k: G } });
      expect(records()[0]).toMatchObject({ auth: { k: G_MARK }, detail: { m: O_MARK }, list: [A_MARK] });
    });

    it("C5 순환·공유 참조에서 끝나고 그 안의 글도 가린다", () => {
      const { logger, records } = make();
      const node: Record<string, unknown> = { text: O };
      node["self"] = node;
      node["arr"] = [node];
      const shared = { k: A };
      expect(() => logger.info("e", { node, x: shared, y: shared })).not.toThrow();
      expect(records()[0]).toMatchObject({ node: { text: O_MARK, self: { text: O_MARK } }, x: { k: A_MARK }, y: { k: A_MARK } });
      expect(node["text"]).toBe(O);
    });

    it("C6 10,000자 뒤에 나오는 키도 가린다", () => {
      const { logger, records } = make();
      logger.error("e", { message: `${"x".repeat(20_000)} ${O}` });
      expect(records()[0]!["message"]).toBe(`${"x".repeat(20_000)} ${O_MARK}`);
    });
  });

  it("C3 sink 로거의 생성자에 준 바인딩도 가린다", () => {
    const received: LogEntry[] = [];
    new SinkStructuredLogger({ sink: { write: (entry) => void received.push(entry) }, bindings: { a: O } }).info("e");
    expect(received[0]).toMatchObject({ a: O_MARK });
  });
});

describe("구조화 로거 — Error 펴기 (T-2264)", () => {
  // 지어낸 값이다.
  const KEY = "sk" + "-" + "a".repeat(24);
  const TOKEN = `123456789:${"bC3-x".repeat(7)}`;
  const KEY_MARK = "[REDACTED:openai_api_key]";
  const TOKEN_MARK = "[REDACTED:telegram_bot_token]";
  const RAW = `401 ${KEY} ${TOKEN} 끝`;
  const MASKED = `401 ${KEY_MARK} ${TOKEN_MARK} 끝`;
  const maskKey = (text: string) => text.replaceAll(KEY, KEY_MARK);
  const plainInspect = (value: unknown) => maskKey(inspect(value, { customInspect: false }));

  const LOGGERS: [string, () => { logger: StructuredLogger; records: () => LogEntry[] }][] = [
    ["메모리 로거", () => {
      const logger = new InMemoryStructuredLogger({ now: NOW });
      return { logger, records: () => logger.snapshot() };
    }],
    ["sink 로거", () => {
      const received: LogEntry[] = [];
      return { logger: new SinkStructuredLogger({ sink: { write: (entry) => void received.push(entry) }, now: NOW }), records: () => received };
    }],
  ];

  function expectDescribed(value: unknown): void {
    expect(Object.keys(value as object).sort()).toEqual(["message", "name", "stack"]);
    expect(value).toMatchObject({ name: "Error", message: MASKED, stack: expect.stringContaining(MASKED) as string });
  }

  describe.each(LOGGERS)("%s", (_name, make) => {
    /** 오류 하나를 기록하고 그 칸을 돌려준다. */
    function recordOf(error: unknown): Record<string, unknown> {
      const { logger, records } = make();
      expect(() => logger.error("e", { error })).not.toThrow();
      expect(records()).toHaveLength(1);
      return records()[0]!["error"] as Record<string, unknown>;
    }

    it("ER-1 name·message·stack 만 적고 그 안의 키를 가린다", () => {
      const recorded = recordOf(Object.assign(new Error(RAW), { code: "E401" }));
      expectDescribed(recorded);
      const line = JSON.stringify(recorded);
      expect(line).not.toContain(KEY);
      expect(line).not.toContain(TOKEN);
    });

    it("ER-2 하위 클래스의 이름이 남는다", () => {
      class CustomFailure extends Error {
        override readonly name = "CustomFailure";
      }
      expect(recordOf(new TypeError("m"))["name"]).toBe("TypeError");
      expect(recordOf(new CustomFailure("m"))["name"]).toBe("CustomFailure");
      expect(recordOf(new DOMException("m", "AbortError"))["name"]).toBe("AbortError");
    });

    it("ER-3 중첩 객체·배열·배열 속 객체·child 바인딩에 있어도 같다", () => {
      const { logger, records } = make();
      const error = new Error(RAW);
      logger.child({ bound: error }).warn("e", { nested: { error }, list: [error, { error }] });
      const record = records()[0]! as unknown as { bound: unknown; nested: { error: unknown }; list: [unknown, { error: unknown }] };
      for (const value of [record.bound, record.nested.error, record.list[0], record.list[1].error]) expectDescribed(value);
    });

    it("ER-4 cause 사슬을 같은 모양으로 펴고, 없는 cause 는 칸을 만들지 않는다", () => {
      const deepest = new Error(RAW);
      const recorded = recordOf(new Error("위", { cause: new TypeError("가운데", { cause: deepest }) }));
      const middle = recorded["cause"] as Record<string, unknown>;
      expect(middle).toMatchObject({ name: "TypeError", message: "가운데" });
      expectDescribed(middle["cause"]);
      expect(recordOf(new Error("m", { cause: `x ${KEY}` }))["cause"]).toBe(`x ${KEY_MARK}`);
      expect("cause" in recordOf(new Error("m", { cause: undefined }))).toBe(false);
      expect("cause" in recordOf(new Error("m"))).toBe(false);
    });

    it("ER-5 Error 가 아닌 cause 는 글로 적고 던지지 않는다", () => {
      const cyclic: Record<string, unknown> = {};
      cyclic["self"] = cyclic;
      const refused = { token: KEY, code: "ECONNREFUSED" };
      for (const cause of [refused, cyclic, () => 1, 10n, Symbol("s"), null, 0]) {
        expect(recordOf(new Error("m", { cause }))["cause"]).toBe(plainInspect(cause));
      }
      const text = recordOf(new Error("m", { cause: refused }))["cause"];
      expect(text).toContain("ECONNREFUSED");
      expect(text).not.toContain(KEY);
    });

    it("ER-5b cause 의 사용자 정의 표시 함수를 부르지 않는다", () => {
      let calls = 0;
      const cause = {
        [inspect.custom]: () => {
          calls += 1;
          throw new Error("display");
        },
      };
      expect(typeof recordOf(new Error("m", { cause }))["cause"]).toBe("string");
      expect(calls).toBe(0);
    });

    it("ER-6 돌아온 cause 는 [Circular], 두 칸에 쓴 같은 Error 는 둘 다 편다", () => {
      const self = new Error("self");
      self.cause = self;
      expect(recordOf(self)["cause"]).toBe("[Circular]");
      const a = new Error("a");
      const b = new Error("b", { cause: a });
      a.cause = b;
      expect(recordOf(a)["cause"]).toMatchObject({ message: "b", cause: "[Circular]" });

      const { logger, records } = make();
      const shared = new Error(RAW);
      logger.error("e", { x: shared, y: shared });
      expectDescribed(records()[0]!["x"]);
      expectDescribed(records()[0]!["y"]);
    });

    describe.each(["name", "message", "stack"] as const)("%s", (field) => {
      it("ER-7 문자열이 아니면 글로 적는다", () => {
        for (const value of [{ token: KEY }, () => 1, Symbol("s"), 7]) {
          const recorded = recordOf(Object.defineProperty(new Error("m"), field, { value }));
          expect(recorded[field]).toBe(plainInspect(value));
          for (const other of ["name", "message", "stack"].filter((key) => key !== field)) expect(typeof recorded[other]).toBe("string");
        }
      });

      it("ER-7b undefined 면 그 칸만 없다", () => {
        const recorded = recordOf(Object.defineProperty(new Error("m"), field, { value: undefined }));
        expect(Object.keys(recorded).sort()).toEqual(["message", "name", "stack"].filter((key) => key !== field));
      });
    });

    it("ER-8 Error 가 아닌 값은 복제한 것과 같다", () => {
      class Point {
        readonly x = 1;
        readonly inner = { y: [2] };
      }
      const others = {
        date: new Date(0),
        map: new Map([["a", 1]]),
        set: new Set([1]),
        bytes: new Uint8Array([1, 2]),
        pattern: /a/g,
        point: new Point(),
        missing: undefined,
        none: null,
        big: 10n,
      };
      for (const fields of [others, { ...others, error: new Error("m") }]) {
        const { logger, records } = make();
        logger.info("e", fields);
        const record = records()[0]!;
        for (const [key, value] of Object.entries(others)) expect(record[key], key).toStrictEqual(structuredClone(value));
      }

      const { logger, records } = make();
      const node: Record<string, unknown> = { error: new Error(RAW) };
      node["self"] = node;
      expect(() => logger.info("e", { node })).not.toThrow();
      expectDescribed((records()[0]!["node"] as Record<string, unknown>)["error"]);
    });

    it("ER-9 얼린 필드도 기록하고 호출자의 Error 는 그대로다", () => {
      const cause = new Error("원인");
      const error = new Error(RAW, { cause });
      const { stack } = error;
      const fields = Object.freeze({ error, nested: Object.freeze({ error }) });
      const { logger } = make();
      expect(() => logger.error("e", fields)).not.toThrow();
      expect(fields.error).toBe(error);
      expect(fields.nested.error).toBe(error);
      expect([error.message, error.stack, error.cause]).toEqual([RAW, stack, cause]);
      expect(error.cause).toBe(cause);
    });
  });

  it("ER-3 sink 로거의 생성자에 준 바인딩의 Error 도 편다", () => {
    const received: LogEntry[] = [];
    new SinkStructuredLogger({ sink: { write: (entry) => void received.push(entry) }, bindings: { bound: new Error(RAW) } }).info("e");
    expectDescribed(received[0]!["bound"]);
  });
});

describe("구조화 로거 — 버려질 기록은 가리기 전에 거른다 (T-2264)", () => {
  const LEVELS = ["debug", "info", "warn", "error"] as const;

  it("LV-2 받지 않는 레벨이면 필드를 읽지도 복제하지도 않는다", () => {
    const write = vi.fn();
    const root = new SinkStructuredLogger({ sink: { write, accepts: () => false } });
    let reads = 0;
    const fields = {
      get lazy() {
        reads += 1;
        return "x";
      },
      uncloneable: () => 1,
    };
    for (const logger of [root, root.child({ a: 1 })]) expect(() => logger.debug("e", fields)).not.toThrow();
    expect(reads).toBe(0);
    expect(write).not.toHaveBeenCalled();
  });

  it("LV-3 받는 레벨만 가려서 쓴다", () => {
    const key = "sk" + "-" + "a".repeat(24);
    const received: LogEntry[] = [];
    const accepts = vi.fn((level: string) => level === "warn" || level === "error");
    const logger = new SinkStructuredLogger({ sink: { write: (entry) => void received.push(entry), accepts } });
    for (const level of LEVELS) logger[level]("e", { key });
    expect(accepts.mock.calls.map(([level]) => level)).toEqual([...LEVELS]);
    expect(received.map((entry) => entry.level)).toEqual(["warn", "error"]);
    for (const entry of received) expect(entry["key"]).toBe("[REDACTED:openai_api_key]");
  });

  it("LV-4 accepts 가 없는 싱크는 모든 레벨을 받는다", () => {
    const write = vi.fn();
    const logger = new SinkStructuredLogger({ sink: { write } });
    for (const level of LEVELS) logger[level]("e");
    expect(write).toHaveBeenCalledTimes(4);
  });
});
