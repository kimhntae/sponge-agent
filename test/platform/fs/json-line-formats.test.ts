/**
 * 실제 줄 형식 세 개 (T-1755 §5 F1·F2) — 단계가 다 있고, 지금 판의 읽기 결과는 그대로다.
 * 접속 기록은 T-1859 에서 2판(누르기 줄), T-1942 에서 3판(답 없음)으로 올랐다 — 낮은 판 줄은 단계로 올려 읽는다.
 */
import { describe, expect, it } from "vitest";
import { missingLineSteps } from "../../../src/contracts/persisted-format.js";
import { VISIT_LINES } from "../../../src/platform/browser/visit-log-store.js";
import { parseJsonLine, type JsonLineFormat } from "../../../src/platform/fs/json-lines.js";
import { RUN_LINES } from "../../../src/platform/system-jobs/run-history-store.js";
import { TRANSCRIPT_LINES } from "../../../src/platform/transcript/writer.js";

const AT = "2026-11-30T00:00:00.000Z";

const FORMATS: ReadonlyArray<{ name: string; version: number; format: JsonLineFormat<unknown>; line: Record<string, unknown> }> = [
  { name: "TRANSCRIPT_LINES", version: 1, format: TRANSCRIPT_LINES, line: { role: "user", text: "hi", runId: "r1", at: AT } },
  {
    name: "RUN_LINES",
    version: 1,
    format: RUN_LINES,
    line: {
      job: "distill",
      trigger: "scheduled",
      startedAt: AT,
      endedAt: AT,
      outcome: "done",
      llmCalls: 1,
      tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
    },
  },
  {
    name: "VISIT_LINES",
    version: 3,
    format: VISIT_LINES,
    line: {
      at: AT,
      sessionKey: "project:alpha:cli:main",
      window: "anonymous",
      run: "conversation",
      address: "ex.com/p",
      outcome: "opened",
    },
  },
];

describe("실제 줄 형식 (T-1755)", () => {
  it.each(FORMATS)("T-1755 F1 $name 은 1 ~ 판-1 의 단계가 다 있다", ({ format }) => {
    expect(missingLineSteps(format.version, format.steps)).toEqual([]);
  });

  it.each(FORMATS)("T-1755 F2 $name 은 $version판 — v 없음·v:1 은 읽고 그다음 판은 더 새 줄 (T-1942 접속 기록 3판)", ({ version, format, line }) => {
    expect(format.version).toBe(version);
    expect(parseJsonLine(JSON.stringify(line), format)).toMatchObject({ kind: "ok", value: line });
    expect(parseJsonLine(JSON.stringify({ v: 1, ...line }), format)).toMatchObject({ kind: "ok" });
    expect(parseJsonLine(JSON.stringify({ v: version + 1, ...line }), format)).toEqual({ kind: "newer" });
  });

  it("T-1942 N4 접속 기록의 2판 줄은 v 만 바뀌고 나머지 칸은 그대로다", () => {
    const line = {
      at: AT,
      sessionKey: "project:alpha:cli:main",
      window: "anonymous",
      run: "conversation",
      address: "ex.com/p",
      outcome: "blocked",
      reason: "user-denied",
    };
    expect(parseJsonLine(JSON.stringify({ v: 2, ...line }), VISIT_LINES)).toEqual({ kind: "ok", value: { v: 3, ...line } });
  });
});
