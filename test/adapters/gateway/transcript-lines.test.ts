/** T-240 TLP — Gateway 가 저장된 대화 줄을 wire 줄로 옮겨 담는다: 선언된 필드만, 값이 있는 선택 필드만. */
import { describe, expect, it } from "vitest";
import { toTranscriptLines } from "../../../src/adapters/gateway/transcript-lines.js";
import { readTranscriptLines } from "../../../src/contracts/gateway/transcript-line.js";
import { parseTranscriptEntry } from "../../../src/contracts/sessions/transcript-entry.js";
import type { TranscriptEntryShape } from "../../../src/contracts/runtime.js";

const USER_FULL: TranscriptEntryShape = { role: "user", text: "안녕", runId: "r1", at: "2026-11-13T00:00:00.000Z", channel: "telegram" };
const ASSISTANT_FULL: TranscriptEntryShape = {
  role: "assistant",
  text: "네",
  runId: "r1",
  model: "claude-sonnet",
  at: "2026-11-13T00:00:01.000Z",
  channel: "cli",
  cutOff: "refusal",
};
const TOOL_FULL: TranscriptEntryShape = {
  role: "tool",
  toolName: "bash",
  input: { command: "ls" },
  result: { stdout: "a" },
  runId: "r1",
  callNo: 2,
  model: "claude-sonnet",
  at: "2026-11-13T00:00:02.000Z",
  cutOff: "aborted",
};
const USER_MIN: TranscriptEntryShape = { role: "user", text: "안녕", runId: "r1" };
const ASSISTANT_MIN: TranscriptEntryShape = { role: "assistant", text: "네", runId: "r1" };
const TOOL_MIN: TranscriptEntryShape = { role: "tool", toolName: "bash", runId: "r1" };

describe("TLP-1 선택 필드를 모두 채운 줄", () => {
  it("모든 필드가 같은 값으로 옮겨진다", () => {
    expect(toTranscriptLines([USER_FULL, ASSISTANT_FULL, TOOL_FULL])).toStrictEqual([USER_FULL, ASSISTANT_FULL, TOOL_FULL]);
  });
});

describe("TLP-2 선택 필드가 없는 줄", () => {
  it("없는 필드는 키 자체가 없다", () => {
    const [user, assistant, tool] = toTranscriptLines([USER_MIN, ASSISTANT_MIN, TOOL_MIN]);
    expect(Object.keys(user!).sort()).toEqual(["role", "runId", "text"]);
    expect(Object.keys(assistant!).sort()).toEqual(["role", "runId", "text"]);
    expect(Object.keys(tool!).sort()).toEqual(["role", "runId", "toolName"]);
  });
});

describe("TLP-3 wire 선언 밖 필드", () => {
  it("저장된 줄에 붙은 필드는 wire 로 나가지 않는다", () => {
    const stored = { ...ASSISTANT_MIN, internalOnly: "x" } as TranscriptEntryShape;
    const [line] = toTranscriptLines([stored]);
    expect(line).not.toHaveProperty("internalOnly");
    expect(line).toStrictEqual(ASSISTANT_MIN);
  });

  it("Y4 직접 친 글 칸(typed)은 wire 로 나가지 않는다 (T-2289)", () => {
    expect(toTranscriptLines([{ ...USER_FULL, typed: true }])).toStrictEqual([USER_FULL]);
  });
});

describe("TLP-4 왕복 — 저장된 줄 → wire → CLI 리더", () => {
  it("내부 파서가 받는 줄은 하나도 버려지지 않고 그대로 읽힌다", () => {
    const stored = [USER_FULL, ASSISTANT_FULL, TOOL_FULL, USER_MIN, ASSISTANT_MIN, TOOL_MIN];
    for (const entry of stored) expect(parseTranscriptEntry(entry).ok).toBe(true);
    const wire = JSON.parse(JSON.stringify(toTranscriptLines(stored))) as unknown;
    expect(readTranscriptLines(wire)).toEqual({ messages: stored, dropped: 0 });
  });
});

describe("TLP-5 빈 목록", () => {
  it("빈 목록", () => {
    expect(toTranscriptLines([])).toEqual([]);
  });
});

describe("attempt 칸 (T-1350)", () => {
  it("T-1350 FR6 저장 줄의 attempt 가 wire 줄로 옮겨지고, 없는 줄에는 키가 없다", () => {
    const lines = toTranscriptLines([
      { ...TOOL_MIN, attempt: 1 },
      { ...ASSISTANT_MIN, attempt: 2 },
      TOOL_MIN,
      ASSISTANT_MIN,
    ]);
    expect(lines[0]).toMatchObject({ role: "tool", attempt: 1 });
    expect(lines[1]).toMatchObject({ role: "assistant", attempt: 2 });
    expect(lines[2]).not.toHaveProperty("attempt");
    expect(lines[3]).not.toHaveProperty("attempt");
    expect(readTranscriptLines(lines).dropped).toBe(0);
  });
});

describe("T-2229 C3 사진이 붙은 사용자 줄", () => {
  it("본문은 그대로 나가고 사진 참조는 나가지 않는다", () => {
    const stored: TranscriptEntryShape = { role: "user", text: "[사진 1장] 뭐야?", runId: "r1", pictures: [{ id: "비밀-id" }] };
    const lines = toTranscriptLines([stored]);
    expect(lines).toStrictEqual([{ role: "user", text: "[사진 1장] 뭐야?", runId: "r1" }]);
    expect(JSON.stringify(lines)).not.toContain("비밀-id");
  });
});
