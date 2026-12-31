import { describe, expect, it } from "vitest";
import { parseTranscriptEntry, TRANSCRIPT_LINE_VERSION } from "../../../src/contracts/sessions/transcript-entry.js";

describe("parseTranscriptEntry", () => {
  it("S-1: user·assistant·tool 정상 객체는 추가 속성까지 그대로 통과한다", () => {
    const entries = [
      { role: "user", text: "안녕", runId: "r1", at: "2026-10-19T00:00:00.000Z", extra: 1 },
      { role: "assistant", text: "응", runId: "r1", model: "m", at: "2026-10-19T00:00:01.000Z" },
      { role: "tool", toolName: "read", input: { path: "a" }, result: "ok", runId: "r1", model: "m", at: "x" },
    ];
    for (const entry of entries) {
      const parsed = parseTranscriptEntry(entry);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value).toEqual(entry);
    }
  });

  it("S-2: 필수 필드 누락·알 수 없는 role·타입 오류는 throw 없이 실패한다", () => {
    const bad = [
      { role: "user", runId: "r1" },
      { role: "system", text: "x", runId: "r1" },
      { role: "assistant", text: 3, runId: "r1" },
      { role: "tool", runId: "r1" },
    ];
    for (const value of bad) {
      const parsed = parseTranscriptEntry(value);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.issues.length).toBeGreaterThan(0);
    }
  });

  it("S-3: 객체가 아닌 값은 실패한다", () => {
    for (const value of [null, 42, [], "text"]) {
      expect(parseTranscriptEntry(value).ok).toBe(false);
    }
  });
});

describe("parseTranscriptEntry — assistant 줄의 cutOff (T-1198)", () => {
  it("RF1 cutOff 칸이 없는 예전 assistant 줄은 지금처럼 통과한다", () => {
    const entry = { role: "assistant", text: "응", runId: "r1", model: "m", at: "2026-11-01T00:00:00.000Z" };
    const parsed = parseTranscriptEntry(entry);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value).toEqual(entry);
      expect("cutOff" in parsed.value).toBe(false);
    }
  });

  it("RF2 cutOff: \"refusal\" 줄은 통과하고 값이 보존된다", () => {
    const entry = { role: "assistant", text: "", runId: "r1", model: "m", cutOff: "refusal" };
    const parsed = parseTranscriptEntry(entry);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual(entry);
  });

  it("RF3 이 빌드가 모르는 cutOff 값도 줄을 버리지 않는다", () => {
    const parsed = parseTranscriptEntry({ role: "assistant", text: "x", runId: "r1", cutOff: "future-kind" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.role === "assistant") expect(parsed.value.cutOff).toBe("future-kind");
  });

  it("RF4 문자열이 아닌 cutOff 는 검증에 실패한다", () => {
    expect(parseTranscriptEntry({ role: "assistant", text: "x", runId: "r1", cutOff: 123 }).ok).toBe(false);
  });
});

describe("parseTranscriptEntry — tool 줄의 callNo (T-1225)", () => {
  const base = { role: "tool", toolName: "read", input: {}, result: "ok", runId: "r1" };

  it("CN1 callNo 칸이 없는 옛 tool 줄은 지금처럼 통과한다", () => {
    expect(parseTranscriptEntry(base).ok).toBe(true);
  });

  it("CN2 callNo 가 1 이상의 정수면 통과하고 값이 그대로 남는다", () => {
    const parsed = parseTranscriptEntry({ ...base, callNo: 3 });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toMatchObject({ role: "tool", callNo: 3 });
  });

  it("CN3 0·음수·소수·문자열 callNo 는 그 줄만 실패한다", () => {
    for (const callNo of [0, -1, 1.5, "3"]) {
      expect(parseTranscriptEntry({ ...base, callNo }).ok, String(callNo)).toBe(false);
    }
  });
});

describe("parseTranscriptEntry — tool 줄의 cutOff (T-1275)", () => {
  const base = { role: "tool", toolName: "bash", input: { command: "sleep 99" }, result: "", runId: "r1" };

  it("TL1 cutOff 칸 없는 옛 tool 줄(빈 결과)은 지금처럼 통과하고 cutOff 가 없다", () => {
    const parsed = parseTranscriptEntry(base);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.role === "tool") expect(parsed.value.cutOff).toBeUndefined();
  });

  it("TL2 알려진 값과 이 빌드가 모르는 값 모두 통과하고 값이 그대로 남는다", () => {
    for (const cutOff of ["timeout", "future-reason"]) {
      const parsed = parseTranscriptEntry({ ...base, cutOff });
      expect(parsed.ok, cutOff).toBe(true);
      if (parsed.ok && parsed.value.role === "tool") expect(parsed.value.cutOff).toBe(cutOff);
    }
  });

  it("TL3 문자열이 아닌 cutOff(숫자·null)는 던지지 않고 그 줄만 실패한다", () => {
    for (const cutOff of [3, null]) {
      expect(() => parseTranscriptEntry({ ...base, cutOff })).not.toThrow();
      expect(parseTranscriptEntry({ ...base, cutOff }).ok, String(cutOff)).toBe(false);
    }
  });
});

describe("attempt 칸 (T-1350)", () => {
  it("T-1350 FR1 attempt 없는 옛 도구·assistant 줄과 attempt:2 줄은 통과하고, 1 미만·정수 아님·문자열은 거부한다", () => {
    const ok = [
      { role: "tool", toolName: "bash", runId: "r1" },
      { role: "assistant", text: "응", runId: "r1" },
      { role: "tool", toolName: "bash", runId: "r1", attempt: 2 },
      { role: "assistant", text: "응", runId: "r1", attempt: 2 },
    ];
    for (const entry of ok) expect(parseTranscriptEntry(entry).ok).toBe(true);
    for (const attempt of [0, -1, 1.5, "2"]) {
      expect(parseTranscriptEntry({ role: "tool", toolName: "bash", runId: "r1", attempt }).ok).toBe(false);
      expect(parseTranscriptEntry({ role: "assistant", text: "응", runId: "r1", attempt }).ok).toBe(false);
    }
  });
});

describe("대화 기록 줄 판 (T-1737)", () => {
  it("T-1737 C7 v:1 이 적힌 줄도 지금처럼 통과하고, 줄 판은 1", () => {
    expect(parseTranscriptEntry({ role: "user", text: "hi", runId: "r1", v: 1 }).ok).toBe(true);
    expect(TRANSCRIPT_LINE_VERSION).toBe(1);
  });
});

describe("parseTranscriptEntry — 사용자 줄의 pictures (T-2229)", () => {
  it("T-2229 C1 pictures 가 없는 옛 줄은 통과하고 없는 채다", () => {
    const parsed = parseTranscriptEntry({ role: "user", text: "안녕", runId: "r1" });
    expect(parsed.ok && !("pictures" in parsed.value)).toBe(true);
  });

  it("T-2229 C2 id 가 글자인 목록만 통과하고 나머지는 throw 없이 실패한다", () => {
    const line = (pictures: unknown) => parseTranscriptEntry({ role: "user", text: "x", runId: "r1", pictures });
    expect(line([{ id: "a" }])).toMatchObject({ ok: true, value: { pictures: [{ id: "a" }] } });
    expect(line([{ id: 3 }]).ok).toBe(false);
    expect(line("x").ok).toBe(false);
  });
});

describe("parseTranscriptEntry — 사용자 줄의 typed (T-2289)", () => {
  it.each([{ channel: "telegram" }, {}])("Y1 typed 가 없는 옛 줄은 통과하고 없는 채다 %j", (channel) => {
    const line = { role: "user", text: "안녕", runId: "r1", ...channel };
    const parsed = parseTranscriptEntry(line);
    expect(parsed).toEqual({ ok: true, value: line });
    expect(parsed.ok && "typed" in parsed.value).toBe(false);
  });

  it("Y2 typed: true 는 값이 남고, 줄 판은 그대로 1", () => {
    const line = { role: "user", text: "안녕", runId: "r1", channel: "telegram", typed: true };
    expect(parseTranscriptEntry(line)).toEqual({ ok: true, value: line });
    expect(TRANSCRIPT_LINE_VERSION).toBe(1);
  });
});

describe("parseTranscriptEntry — 사용자 줄의 files (T-2409)", () => {
  const line = (rest: object) => parseTranscriptEntry({ role: "user", text: "x", runId: "r1", ...rest });

  it("TE1 files 가 없는 옛 줄은 없는 채로 통과한다", () => {
    const parsed = line({});
    expect(parsed.ok && !("files" in parsed.value)).toBe(true);
  });

  it("TE2 files 는 pictures 와 함께도 그대로 남는다", () => {
    expect(line({ files: [{ id: "a" }] })).toMatchObject({ ok: true, value: { files: [{ id: "a" }] } });
    const both = { files: [{ id: "a" }], pictures: [{ id: "p" }] };
    expect(line(both)).toMatchObject({ ok: true, value: both });
  });

  it("TE3 모양이 틀린 files 는 거절한다", () => {
    for (const files of ["a", { id: "a" }, [{ id: 1 }], [{}], ["a"]]) expect(line({ files }).ok, JSON.stringify(files)).toBe(false);
  });
});
