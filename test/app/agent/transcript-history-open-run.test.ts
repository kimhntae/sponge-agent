/**
 * T-1208·T-1224 — the run in progress has its user line and tool lines left out of the history until it answers (its
 * turn goes as `AttemptInput.turn`); its tools reach the model only through the failover carryover (`toolCallsOfRun`).
 */
import { describe, expect, it } from "vitest";
import { buildContextEntries, buildHistoryMessages, toolCallsOfRun } from "../../../src/app/agent/transcript-history.js";
import type { TranscriptEntry } from "../../../src/app/agent/run-store.js";

const RUN_OLD = "1a1a1a1a-1111-4222-8333-444455556666";
const RUN_NOW = "2b2b2b2b-1111-4222-8333-444455556666";
const long = (tag: string): string => `${tag}:` + "x".repeat(3000);

function user(text: string, runId: string): TranscriptEntry {
  return { role: "user", text, runId };
}
function assistant(text: string, runId: string): TranscriptEntry {
  return { role: "assistant", text, runId };
}
function tool(toolName: string, input: unknown, result: unknown, runId: string, callNo?: number): TranscriptEntry {
  return { role: "tool", toolName, input, result, runId, ...(callNo !== undefined ? { callNo } : {}) };
}

describe("buildHistoryMessages — 진행 중 run 의 도구 줄 (T-1208)", () => {
  it("K4 (T-1224) 답이 아직 없는 활성 run 의 user 줄·도구 줄은 렌더하지 않아 history 가 이전 답으로 끝난다", () => {
    const entries = [
      user("이전", RUN_OLD),
      assistant("이전 답", RUN_OLD),
      user("지금 요청", RUN_NOW),
      tool("bash", { command: "date" }, "SECRET", RUN_NOW),
    ];
    const history = buildHistoryMessages(entries, RUN_NOW);
    expect(history).toEqual([
      { role: "user", content: "이전" },
      { role: "assistant", content: "이전 답" },
    ]);
    expect(history.map((m) => m.content).join("\n")).not.toContain("bash");
  });

  it("K5 답을 마친 활성 run(자동 압축 경로)의 도구 줄은 그대로 렌더된다", () => {
    const entries = [
      user("지금 요청", RUN_NOW),
      tool("bash", { command: "date" }, "결과", RUN_NOW),
      assistant("답", RUN_NOW),
    ];
    const content = buildContextEntries(entries, RUN_NOW).map((m) => String(m.content)).join("\n");
    expect(content).toContain("[tool use: bash(");
    expect(content).toContain("결과");
  });

  it("K6 빠진 도구 줄이 있어도 뒤 줄의 참조는 제외 없을 때와 같다", () => {
    const entries = [
      user("이전", RUN_OLD),
      tool("read", {}, long("A"), RUN_OLD, 1),
      assistant("이전 답", RUN_OLD),
      user("지금 요청", RUN_NOW),
      tool("read", {}, long("B"), RUN_NOW, 1),
      tool("read", {}, long("C"), RUN_NOW, 2),
    ];
    const refs = (history: ReadonlyArray<{ content: string }>) =>
      history.flatMap((m) => [...m.content.matchAll(/ref ([A-Za-z0-9_-]+#\d+)(?:\)|, offset )/g)].map((match) => match[1]!));
    // The same record once the run has answered: B and C render, numbered #1 and #2 of their run.
    const answered = buildHistoryMessages([...entries, assistant("답", RUN_NOW)], null);
    expect(refs(answered)).toEqual([`${RUN_OLD.slice(0, 8)}#1`, `${RUN_NOW.slice(0, 8)}#1`, `${RUN_NOW.slice(0, 8)}#2`]);
    // While it runs, only the older run's line renders and keeps its number.
    expect(refs(buildHistoryMessages(entries, RUN_NOW))).toEqual([`${RUN_OLD.slice(0, 8)}#1`]);
  });
});

describe("toolCallsOfRun (T-1208)", () => {
  it("K12 그 run 의 도구 줄만 이름·인자로 — 결과는 싣지 않는다", () => {
    const entries = [
      user("이전", RUN_OLD),
      tool("read", { path: "a" }, "old", RUN_OLD),
      assistant("이전 답", RUN_OLD),
      user("지금", RUN_NOW),
      tool("bash", { command: "date" }, "SECRET", RUN_NOW),
      tool("write", { path: "b" }, "", RUN_NOW),
    ];
    expect(toolCallsOfRun(entries, RUN_NOW)).toEqual([
      { toolName: "bash", args: { command: "date" } },
      { toolName: "write", args: { path: "b" } },
    ]);
    expect(JSON.stringify(toolCallsOfRun(entries, RUN_NOW))).not.toContain("SECRET");
    expect(toolCallsOfRun(entries, "no-such-run")).toEqual([]);
  });
});
