import { chmodSync, mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileLogSink } from "../../../src/platform/observability/file-log-sink.js";
import { SinkStructuredLogger, type LogEntry, type LogLevel } from "../../../src/platform/observability/structured-logger.js";
import { WriteFailureCount } from "../../../src/platform/observability/write-failure-count.js";

let dir: string;
let logPath: string;

function makeEntry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    at: "2026-08-04T00:00:00.000Z",
    level: "info",
    event: "test.event",
    ...overrides,
  };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "sponge-log-sink-"));
  logPath = path.join(dir, "gateway.log");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("FileLogSink rotation", () => {
  it("maxBytes 초과 시 .1 파일로 밀림", () => {
    const sink = new FileLogSink({ path: logPath, maxBytes: 100 });
    for (let i = 0; i < 5; i++) {
      sink.write(makeEntry({ event: `event-${i}`, payload: "x".repeat(20) }));
    }
    expect(existsSync(`${logPath}.1`)).toBe(true);
  });

  it("maxBackups 초과분은 삭제되고 총 파일 수가 상한을 넘지 않음", () => {
    const sink = new FileLogSink({ path: logPath, maxBytes: 50, maxBackups: 2 });
    for (let i = 0; i < 20; i++) {
      sink.write(makeEntry({ event: `event-${i}`, payload: "x".repeat(20) }));
    }
    expect(existsSync(logPath)).toBe(true);
    expect(existsSync(`${logPath}.1`)).toBe(true);
    expect(existsSync(`${logPath}.2`)).toBe(true);
    expect(existsSync(`${logPath}.3`)).toBe(false);
  });

  it("rotation 직후 새 파일에는 그 이후 쓴 라인만 남는다", () => {
    const sink = new FileLogSink({ path: logPath, maxBytes: 60 });
    sink.write(makeEntry({ event: "before-rotate", payload: "x".repeat(30) }));
    sink.write(makeEntry({ event: "trigger-rotate", payload: "x".repeat(30) }));
    sink.write(makeEntry({ event: "after-rotate" }));

    const currentContent = readFileSync(logPath, "utf8");
    const lines = currentContent.trim().split("\n").filter(Boolean);
    for (const line of lines) {
      const parsed = JSON.parse(line) as LogEntry;
      expect(parsed.event).not.toBe("before-rotate");
    }
  });
});

describe("FileLogSink fail-soft", () => {
  it("쓰기 불가능한 경로에서도 write()가 예외를 던지지 않는다", () => {
    // logPath 자체를 디렉토리로 만들어 appendFileSync가 실패하도록 유도한다.
    const conflictPath = path.join(dir, "not-a-file");
    const sink = new FileLogSink({ path: conflictPath });
    rmSync(conflictPath, { recursive: true, force: true });
    mkdirSync(conflictPath);

    expect(() => sink.write(makeEntry())).not.toThrow();
    expect(sink.getWriteErrorCount()).toBeGreaterThan(0);
  });

  it("LW-01 쓸 수 없는 경로에서 두 번 쓰면 던지지 않고 셈이 정확히 2", () => {
    const conflictPath = path.join(dir, "not-a-file-2");
    const sink = new FileLogSink({ path: conflictPath });
    rmSync(conflictPath, { recursive: true, force: true });
    mkdirSync(conflictPath);

    expect(() => {
      sink.write(makeEntry());
      sink.write(makeEntry());
    }).not.toThrow();
    expect(sink.getWriteErrorCount()).toBe(2);
  });
});

describe("FileLogSink 첫 쓰기 실패 콜백 (T-525)", () => {
  function unwritableSink(onFirstWriteError: () => void, name: string): FileLogSink {
    const conflictPath = path.join(dir, name);
    const sink = new FileLogSink({ path: conflictPath, onFirstWriteError });
    rmSync(conflictPath, { recursive: true, force: true });
    mkdirSync(conflictPath);
    return sink;
  }

  it("S1 쓸 수 없는 경로에서 세 번 써도 콜백은 첫 write 안에서 한 번, 셈은 3", () => {
    const spy = vi.fn();
    const sink = unwritableSink(spy, "cb-1");
    expect(() => sink.write(makeEntry())).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
    sink.write(makeEntry());
    sink.write(makeEntry());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(sink.getWriteErrorCount()).toBe(3);
  });

  it("S2 쓰기가 성공하면 콜백을 부르지 않는다", () => {
    const spy = vi.fn();
    const sink = new FileLogSink({ path: logPath, onFirstWriteError: spy });
    sink.write(makeEntry({ event: "a" }));
    sink.write(makeEntry({ event: "b" }));
    expect(spy).not.toHaveBeenCalled();
    const content = readFileSync(logPath, "utf8");
    expect(content).toContain("\"a\"");
    expect(content).toContain("\"b\"");
  });

  it("S3 minLevel 로 걸러진 줄은 실패로 세지 않고 콜백도 부르지 않는다", () => {
    const spy = vi.fn();
    const sink = unwritableSink(spy, "cb-3");
    sink.write(makeEntry({ level: "debug" }));
    sink.write(makeEntry({ level: "debug" }));
    expect(spy).not.toHaveBeenCalled();
    expect(sink.getWriteErrorCount()).toBe(0);
    sink.write(makeEntry({ level: "info" }));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(sink.getWriteErrorCount()).toBe(1);
  });
});

describe("FileLogSink 레벨 필터", () => {
  it("기본값(info)에서는 debug 엔트리를 기록하지 않는다", () => {
    const sink = new FileLogSink({ path: logPath });
    sink.write(makeEntry({ level: "debug", event: "debug.event" }));
    expect(existsSync(logPath)).toBe(false);
  });

  it("minLevel을 debug로 지정하면 debug 엔트리도 기록된다", () => {
    const sink = new FileLogSink({ path: logPath, minLevel: "debug" });
    sink.write(makeEntry({ level: "debug", event: "debug.event" }));
    expect(existsSync(logPath)).toBe(true);
    expect(readFileSync(logPath, "utf8")).toContain("debug.event");
  });

  it("info 이상은 기본값에서도 기록된다", () => {
    const sink = new FileLogSink({ path: logPath });
    sink.write(makeEntry({ level: "warn", event: "warn.event" }));
    expect(readFileSync(logPath, "utf8")).toContain("warn.event");
  });
});

describe("FileLogSink 동기 flush", () => {
  it("write() 호출 직후 별도 대기 없이 readFileSync로 즉시 확인 가능하다", () => {
    const sink = new FileLogSink({ path: logPath });
    sink.write(makeEntry({ event: "crash.marker" }));
    const content = readFileSync(logPath, "utf8");
    expect(content).toContain("crash.marker");
  });
});

describe("FileLogSink 다중 연속 write 무결성", () => {
  it("연속 write 후 모든 라인이 유효한 JSON으로 파싱된다", () => {
    const sink = new FileLogSink({ path: logPath, maxBytes: 200 });
    for (let i = 0; i < 30; i++) {
      sink.write(makeEntry({ event: `event-${i}` }));
    }
    const files = [logPath, `${logPath}.1`, `${logPath}.2`].filter(existsSync);
    for (const file of files) {
      const lines = readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
      for (const line of lines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    }
  });
});

// T-476: every CLI window appends to one cli.log through its own sink, so each sink's size counter
// can be stale. These cases stand in for several processes by using several sinks on one path.
describe("FileLogSink rotation — 여러 sink 한 파일 (T-476)", () => {
  const entry = (event: string): LogEntry => makeEntry({ event, payload: "x".repeat(60) });
  const lineBytes = (e: LogEntry): number => Buffer.byteLength(`${JSON.stringify(e)}\n`, "utf8");
  const events = (file: string): string[] =>
    readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => (JSON.parse(line) as LogEntry).event);

  it("A 가 회전한 뒤 B 가 쓰면 방금 비운 파일을 다시 밀지 않는다", () => {
    const maxBytes = lineBytes(entry("a-0")) * 2 + 10;
    const a = new FileLogSink({ path: logPath, maxBytes, maxBackups: 2 });
    a.write(entry("a-0"));
    a.write(entry("a-1"));
    // B opens a file that is nearly full, so its counter starts high.
    const b = new FileLogSink({ path: logPath, maxBytes, maxBackups: 2 });
    a.write(entry("a-2")); // A rotates: .1 = a-0, a-1 · current = a-2
    b.write(makeEntry({ event: "b-0" })); // B's counter still says "nearly full"

    expect(events(`${logPath}.1`)).toEqual(["a-0", "a-1"]);
    expect(existsSync(`${logPath}.2`)).toBe(false);
    expect(events(logPath)).toEqual(["a-2", "b-0"]);
  });

  it("sink 여러 개가 번갈아 써도 보관 파일 수·총량이 상한 안이고 최근 줄을 잃지 않는다", () => {
    const line = lineBytes(entry("s0-00"));
    const maxBytes = line * 4 + 10;
    const sinks = [0, 1, 2].map(() => new FileLogSink({ path: logPath, maxBytes, maxBackups: 2 }));
    let last = "";
    for (let i = 0; i < 30; i++) {
      const idx = i % sinks.length;
      last = `s${idx}-${String(i).padStart(2, "0")}`;
      sinks[idx]!.write(entry(last));
    }
    expect(existsSync(`${logPath}.3`)).toBe(false);
    expect(events(logPath)).toContain(last);
    for (const file of [logPath, `${logPath}.1`, `${logPath}.2`].filter(existsSync)) {
      expect(statSync(file).size).toBeLessThanOrEqual(maxBytes);
      for (const raw of readFileSync(file, "utf8").trim().split("\n").filter(Boolean)) {
        expect(() => JSON.parse(raw)).not.toThrow();
      }
    }
    // A backup is made only when the file was really full — a stale counter would push out a near-empty file.
    for (const backup of [`${logPath}.1`, `${logPath}.2`].filter(existsSync)) {
      expect(statSync(backup).size).toBeGreaterThan(maxBytes - line);
    }
    expect(sinks.every((s) => s.getWriteErrorCount() === 0)).toBe(true);
  });

  it("바깥에서 파일이 지워지거나 비워져도 크기를 실제 값으로 센다", () => {
    const maxBytes = lineBytes(entry("e-0")) * 2 + 10;
    const sink = new FileLogSink({ path: logPath, maxBytes, maxBackups: 2 });
    sink.write(entry("e-0"));
    sink.write(entry("e-1"));
    writeFileSync(logPath, "", "utf8"); // emptied from outside
    sink.write(entry("e-2"));
    expect(existsSync(`${logPath}.1`)).toBe(false);
    expect(events(logPath)).toEqual(["e-2"]);
  });

  it("회전 판단 때 파일이 없어도 던지지 않는다", () => {
    const maxBytes = lineBytes(entry("m-0")) * 2 + 10;
    const sink = new FileLogSink({ path: logPath, maxBytes, maxBackups: 2 });
    sink.write(entry("m-0"));
    sink.write(entry("m-1"));
    unlinkSync(logPath); // e.g. another process rotated it away and nothing was written yet
    expect(() => sink.write(entry("m-2"))).not.toThrow();
    expect(sink.getWriteErrorCount()).toBe(0);
    expect(existsSync(`${logPath}.1`)).toBe(false);
    expect(events(logPath)).toEqual(["m-2"]);
  });
});

describe("FileLogSink — 건넨 쓰기 실패 수 (T-1824)", () => {
  it("SN-S1 건넨 WriteFailureCount 에 세고 getWriteErrorCount 가 같은 값이다 — 첫 실패 콜백도 그대로", () => {
    const conflictPath = path.join(dir, "not-a-file-sn");
    const failures = new WriteFailureCount();
    const first = vi.fn();
    const sink = new FileLogSink({ path: conflictPath, writeFailures: failures, onFirstWriteError: first });
    rmSync(conflictPath, { recursive: true, force: true });
    mkdirSync(conflictPath);
    sink.write(makeEntry());
    sink.write(makeEntry());
    expect(failures.count()).toBe(2);
    expect(sink.getWriteErrorCount()).toBe(2);
    expect(first).toHaveBeenCalledTimes(1);
  });
});

describe("FileLogSink — 로거와 함께 (T-2264)", () => {
  const LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];
  const lines = (): LogEntry[] => readFileSync(logPath, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as LogEntry);

  it.each(LEVELS)("LV-1 minLevel %s — accepts 가 기준 이상인지와 실제로 적었는지와 같다", (minLevel) => {
    for (const level of LEVELS) {
      rmSync(logPath, { force: true });
      const sink = new FileLogSink({ path: logPath, minLevel });
      sink.write(makeEntry({ level }));
      const expected = LEVELS.indexOf(level) >= LEVELS.indexOf(minLevel);
      expect(sink.accepts(level), level).toBe(expected);
      expect(existsSync(logPath), level).toBe(expected);
    }
  });

  it("LV-5 로거로 네 레벨을 적으면 info 이상 세 줄이 남는다", () => {
    const logger = new SinkStructuredLogger({ sink: new FileLogSink({ path: logPath }) });
    for (const level of LEVELS) logger.log(level, "e");
    expect(lines().map((entry) => entry.level)).toEqual(["info", "warn", "error"]);
  });

  it("FS-1 Error 의 내용이 파일에 남고 키·토큰은 남지 않는다", () => {
    const key = "sk" + "-" + "a".repeat(24);
    const token = `123456789:${"bC3-x".repeat(7)}`;
    const logger = new SinkStructuredLogger({ sink: new FileLogSink({ path: logPath }) });
    logger.error("e", { error: new Error(`401 ${key}`, { cause: new Error(`GET /file/bot${token}/a.jpg`) }) });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]!["error"]).toMatchObject({
      message: "401 [REDACTED:openai_api_key]",
      cause: { message: "GET /file/bot[REDACTED:telegram_bot_token]/a.jpg" },
    });
    const text = readFileSync(logPath, "utf8");
    expect(text).not.toContain(key);
    expect(text).not.toContain(token);
  });

  it("FS-2 줄로 적을 수 없는 cause 도 던지지 않고 한 줄씩 남는다", () => {
    const logger = new SinkStructuredLogger({ sink: new FileLogSink({ path: logPath }) });
    const looped = new Error("순환");
    looped.cause = looped;
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const errors = [looped, ...[() => 1, 10n, cyclic].map((cause) => new Error("m", { cause }))];
    for (const error of errors) expect(() => logger.error("e", { error })).not.toThrow();
    expect(lines()).toHaveLength(4);
  });
});

describe("데이터 폴더를 처음 만드는 자리 — 로그 파일 (T-2337)", () => {
  const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);
  let umask: number;
  beforeEach(() => {
    umask = process.umask();
  });
  afterEach(() => {
    process.umask(umask);
  });

  it.each([0o022, 0o002])("SA-14·SA-15 umask %o — 만든 폴더는 700, 있던 폴더는 그대로", (mask) => {
    process.umask(mask);
    chmodSync(dir, 0o755);
    new FileLogSink({ path: path.join(dir, "data", "logs", "gateway.log") });
    expect([dir, path.join(dir, "data"), path.join(dir, "data", "logs")].map(mode)).toEqual(["755", "700", "700"]);
  });
});
