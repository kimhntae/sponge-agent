/** T-240 TL — wire 대화 줄 스키마·리더: 지금 wire 에 실리는 줄을 거부하지 않고, 모양이 틀린 줄만 하나씩 버린다. */
import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import { readTranscriptLines, TranscriptLineSchema } from "../../../src/contracts/gateway/transcript-line.js";

const USER_FULL = { role: "user", text: "안녕", runId: "r1", at: "2026-11-13T00:00:00.000Z", channel: "telegram" };
const ASSISTANT_FULL = {
  role: "assistant",
  text: "네",
  runId: "r1",
  model: "claude-sonnet",
  at: "2026-11-13T00:00:01.000Z",
  channel: "cli",
  cutOff: "refusal",
};
const TOOL_FULL = {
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
const USER_MIN = { role: "user", text: "안녕", runId: "r1" };
const ASSISTANT_MIN = { role: "assistant", text: "네", runId: "r1" };
const TOOL_MIN = { role: "tool", toolName: "bash", runId: "r1" };

describe("TL-1 선택 필드를 모두 채운 세 줄", () => {
  it("값 그대로 통과하고 버린 줄이 없다", () => {
    expect(readTranscriptLines([USER_FULL, ASSISTANT_FULL, TOOL_FULL])).toEqual({
      messages: [USER_FULL, ASSISTANT_FULL, TOOL_FULL],
      dropped: 0,
    });
  });
});

describe("TL-2 필수 필드만 있는 세 줄", () => {
  it("통과한다", () => {
    expect(readTranscriptLines([USER_MIN, ASSISTANT_MIN, TOOL_MIN])).toEqual({
      messages: [USER_MIN, ASSISTANT_MIN, TOOL_MIN],
      dropped: 0,
    });
  });
});

describe("TL-3 모양이 틀린 줄이 섞임", () => {
  it("정상 줄만 원래 순서로 남고 버린 수를 센다", () => {
    expect(readTranscriptLines([USER_MIN, { text: "역할 없음", runId: "r1" }, 3, TOOL_MIN])).toEqual({
      messages: [USER_MIN, TOOL_MIN],
      dropped: 2,
    });
  });
});

describe("TL-4 스키마에 없는 필드", () => {
  it("새 서버가 더한 필드가 있어도 줄을 거부하지 않는다", () => {
    const line = { ...ASSISTANT_MIN, futureField: { a: 1 } };
    expect(Value.Check(TranscriptLineSchema, line)).toBe(true);
    expect(readTranscriptLines([line]).dropped).toBe(0);
  });
});

describe("TL-5 cutOff 는 평문 문자열", () => {
  it("이 빌드가 모르는 끊김 값도 받는다", () => {
    expect(Value.Check(TranscriptLineSchema, { ...ASSISTANT_MIN, cutOff: "some-later-reason" })).toBe(true);
    expect(Value.Check(TranscriptLineSchema, { ...TOOL_MIN, cutOff: "timed-out" })).toBe(true);
  });
});

describe("TL-6 배열이 아닌 값", () => {
  it("빈 목록으로 읽고 버린 수는 0", () => {
    expect(readTranscriptLines(undefined)).toEqual({ messages: [], dropped: 0 });
    expect(readTranscriptLines({ role: "user" })).toEqual({ messages: [], dropped: 0 });
  });
});

describe("attempt 칸 (T-1350)", () => {
  it("T-1350 FR2 attempt 없는 줄과 attempt:2 줄은 통과하고, 1 미만·정수 아님·문자열은 거부한다", () => {
    for (const line of [TOOL_MIN, ASSISTANT_MIN, { ...TOOL_MIN, attempt: 2 }, { ...ASSISTANT_MIN, attempt: 2 }]) {
      expect(Value.Check(TranscriptLineSchema, line)).toBe(true);
    }
    for (const attempt of [0, -1, 1.5, "2"]) {
      expect(Value.Check(TranscriptLineSchema, { ...TOOL_MIN, attempt })).toBe(false);
      expect(Value.Check(TranscriptLineSchema, { ...ASSISTANT_MIN, attempt })).toBe(false);
    }
  });
});
