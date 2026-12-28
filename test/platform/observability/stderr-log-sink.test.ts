import { describe, expect, it } from "vitest";
import { StderrLogSink } from "../../../src/platform/observability/stderr-log-sink.js";
import { SinkStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

describe("StderrLogSink", () => {
  it("warn 이상을 JSON 한 줄로 쓴다", () => {
    const lines: string[] = [];
    const logger = new SinkStructuredLogger({ sink: new StderrLogSink({ write: (l) => lines.push(l) }) });
    logger.warn("cli.rpc_oneshot.frame_rejected", { reason: "not_json", length: 3 });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith("\n")).toBe(true);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: "warn", event: "cli.rpc_oneshot.frame_rejected", reason: "not_json", length: 3 });
  });

  it("기본 임계값 아래(info)는 쓰지 않는다", () => {
    const lines: string[] = [];
    const logger = new SinkStructuredLogger({ sink: new StderrLogSink({ write: (l) => lines.push(l) }) });
    logger.info("x");
    expect(lines).toEqual([]);
  });

  it("writer 가 던져도 호출자는 실패하지 않는다", () => {
    const logger = new SinkStructuredLogger({
      sink: new StderrLogSink({ write: () => { throw new Error("EPIPE"); } }),
    });
    expect(() => logger.error("x")).not.toThrow();
  });
});

describe("StderrLogSink — 받는 레벨 (T-2264)", () => {
  it.each([["debug", false], ["info", false], ["warn", true], ["error", true]] as const)("LV-1 %s → %s", (level, expected) => {
    const lines: string[] = [];
    const sink = new StderrLogSink({ write: (line) => lines.push(line) });
    sink.write({ at: "2026-12-25T00:00:00.000Z", level, event: "e" });
    expect(sink.accepts(level)).toBe(expected);
    expect(lines).toHaveLength(expected ? 1 : 0);
  });
});
