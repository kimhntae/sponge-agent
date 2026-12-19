import { describe, it, expect } from "vitest";
import {
  EVENT_SCHEMAS,
  isKnownStream,
  parseEventData,
  type RuntimeStream,
} from "../../src/contracts/runtime-events.js";

/**
 * 이 테스트의 샘플은 **코드가 실제로 방출하는 형태**여야 한다.
 * 스키마에 맞춰 지어낸 샘플을 쓰면 "스키마가 스키마를 검증"하는 동어반복이 되어
 * 방출–스키마 불일치를 잡지 못한다. (run-completed-data.test.ts의 REAL_EMIT_SHAPE 관례)
 *
 * 출처: src/app/agent/run-lifecycle.ts (L54·65·79·93·134·148·184·223·257)
 *       src/app/agent/runtime.ts (L383·510·513·516·519)
 */
const REAL_EMIT_SHAPES: Array<{ stream: RuntimeStream; sample: unknown; note: string }> = [
  { stream: "lifecycle", sample: { phase: "accepted", sessionId: "sess-1" }, note: "run-lifecycle L54" },
  { stream: "lifecycle", sample: { phase: "attempt.start", attempt: 1, model: "claude-x" }, note: "L79" },
  { stream: "lifecycle", sample: { phase: "attempt.error", attempt: 2, model: "claude-x", message: "boom" }, note: "L93" },
  { stream: "run.started", sample: { phase: "started" }, note: "L65" },
  {
    stream: "run.completed",
    sample: {
      phase: "complete", attempt: 1, model: "claude-x",
      sessionTotalInput: 100, sessionTotalOutput: 50, contextOccupiedTokens: 0,
    },
    note: "L184",
  },
  { stream: "run.failed", sample: { phase: "error", message: "provider exploded" }, note: "L257" },
  { stream: "run.failed", sample: { phase: "error", message: "offline", errorKind: "network" }, note: "T-1973" },
  { stream: "run.aborted", sample: { phase: "aborted", reason: "timeout" }, note: "L223" },
  { stream: "assistant", sample: { phase: "message", attempt: 1, model: "claude-x", text: "hi" }, note: "L134" },
  { stream: "chunk", sample: { delta: "tok" }, note: "runtime L510" },
  { stream: "thinking", sample: { delta: "hmm" }, note: "runtime L519" },
  { stream: "tool.start", sample: { toolUseId: "t1", toolName: "bash", args: { cmd: "ls" } }, note: "runtime L513" },
  { stream: "tool.done", sample: { toolUseId: "t1", result: "ok", isError: false }, note: "runtime L516" },
  { stream: "compaction", sample: { trigger: "auto", summary: "요약" }, note: "runtime L383" },
  { stream: "notice", sample: { kind: "repo_doc", message: "⚠️ 차단됨" }, note: "runtime L531" },
  // C-5 — 도구가 낸 알림은 색과 "도구 결과의 같은 줄"을 함께 싣는다 (2026-10-13).
  {
    stream: "notice",
    sample: { kind: "cron_session_mode", message: "안내", severity: "info", toolResultText: "ℹ️ a\nb" },
    note: "cron_create",
  },
];

// ---------------------------------------------------------------------------
// 2.1 정상 통과 — 실제 방출 형태
// ---------------------------------------------------------------------------

describe("parseEventData — 실제 방출 형태를 그대로 통과시킨다", () => {
  for (const { stream, sample, note } of REAL_EMIT_SHAPES) {
    const phase = (sample as { phase?: string }).phase;
    it(`U: ${stream}${phase ? ` (${phase})` : ""} — ${note}`, () => {
      expect(parseEventData(stream, sample)).toEqual(sample);
    });
  }

  it("U-07b: run.aborted는 reason 없이도 통과한다 (abortReason 미설정 가능)", () => {
    expect(parseEventData("run.aborted", { phase: "aborted" })).toEqual({ phase: "aborted" });
  });

  it("U-11b: compaction은 summary 없이도 통과한다 (요약 실패 가능)", () => {
    expect(parseEventData("compaction", { trigger: "auto" })).toEqual({ trigger: "auto" });
  });

  it("U-05b: run.completed는 contextOccupiedTokens 없이도 통과한다", () => {
    const s = { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 0, sessionTotalOutput: 0 };
    expect(parseEventData("run.completed", s)).toEqual(s);
  });

  it("CT-14 (T-141): run.completed 는 세션 캐시 누계 두 필드를 보존한다", () => {
    const s = {
      phase: "complete",
      attempt: 1,
      model: "m",
      sessionTotalInput: 1,
      sessionTotalOutput: 1,
      sessionTotalCacheRead: 5,
      sessionTotalCacheWrite: 0,
    };
    expect(parseEventData("run.completed", s)).toEqual(s);
  });

  it("CT-15 (T-141): 캐시 누계 필드의 잘못된 타입은 거부한다 (기존 숫자 필드와 같은 판정)", () => {
    const base = { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 };
    expect(parseEventData("run.completed", { ...base, sessionTotalInput: "1" })).toBeUndefined();
    expect(parseEventData("run.completed", { ...base, sessionTotalCacheRead: "5" })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 2.2 거부
// ---------------------------------------------------------------------------

describe("parseEventData — 거부", () => {
  it("U-12: 필드 타입 불일치 → undefined", () => {
    expect(parseEventData("chunk", { delta: 123 })).toBeUndefined();
    expect(parseEventData("tool.done", { toolUseId: "t", isError: "true" })).toBeUndefined();
  });

  it("U-13: 객체가 아닌 값 → undefined", () => {
    for (const bad of [null, undefined, "str", 42, true, []]) {
      expect(parseEventData("chunk", bad)).toBeUndefined();
    }
  });

  it("U-14: 필수 필드 누락 → undefined", () => {
    expect(parseEventData("run.completed", {})).toBeUndefined();
    expect(parseEventData("run.failed", { phase: "error" })).toBeUndefined();
  });

  it("U-15: tool.start의 toolName 누락 → undefined", () => {
    expect(parseEventData("tool.start", { toolUseId: "t1" })).toBeUndefined();
  });

  it("U-15b: lifecycle의 알 수 없는 phase → undefined", () => {
    expect(parseEventData("lifecycle", { phase: "unknown.phase" })).toBeUndefined();
  });

  it("U-15c (T-1261): 걷어낸 attempt.retry 단계는 경계에서 거부된다", () => {
    expect(parseEventData("lifecycle", { phase: "attempt.retry", attempt: 2, model: "claude-x" })).toBeUndefined();
  });

  it("U-16: 어떤 입력에도 던지지 않는다 (fail-soft)", () => {
    const nasty = [null, undefined, Symbol("x"), () => {}, { toJSON() { throw new Error("x"); } }];
    for (const stream of Object.keys(EVENT_SCHEMAS) as RuntimeStream[]) {
      for (const bad of nasty) {
        expect(() => parseEventData(stream, bad)).not.toThrow();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 2.3 전방 호환 (IS-6 · C-2)
// ---------------------------------------------------------------------------

describe("전방 호환", () => {
  it("U-17: 알려진 payload에 미지 필드가 붙어도 통과한다 (additionalProperties 개방)", () => {
    const extended = { delta: "tok", futureField: 1, another: { nested: true } };
    expect(parseEventData("chunk", extended)).toEqual(extended);
  });

  it("U-17b: run.failed의 ...extra 스프레드가 얹은 필드를 흡수한다", () => {
    const withExtra = { phase: "error", message: "boom", attempt: 3, model: "m" };
    expect(parseEventData("run.failed", withExtra)).toEqual(withExtra);
  });

  it("T-1974 A7 run.failed 의 toolsUsed 는 없어도 읽히고, 참·거짓이 아니면 거부된다", () => {
    const base = { phase: "error", message: "offline" };
    expect(parseEventData("run.failed", base)).toEqual(base);
    for (const toolsUsed of [true, false]) {
      expect(parseEventData("run.failed", { ...base, toolsUsed })).toEqual({ ...base, toolsUsed });
    }
    expect(parseEventData("run.failed", { ...base, toolsUsed: "no" })).toBeUndefined();
  });

  it("T-1973 run.failed 의 errorKind 는 모르는 종류도 읽히고, 문자열이 아니면 거부된다", () => {
    const newer = { phase: "error", message: "boom", errorKind: "kind-from-a-newer-build" };
    expect(parseEventData("run.failed", newer)).toEqual(newer);
    expect(parseEventData("run.failed", { phase: "error", message: "boom", errorKind: 123 })).toBeUndefined();
  });

  it("U-18: 알려진 stream을 인식한다", () => {
    for (const stream of Object.keys(EVENT_SCHEMAS)) {
      expect(isKnownStream(stream)).toBe(true);
    }
  });

  it("U-19: 미지 stream·빈 문자열·삭제된 tool stream은 인식하지 않는다", () => {
    expect(isKnownStream("future.stream")).toBe(false);
    expect(isKnownStream("")).toBe(false);
    expect(isKnownStream("tool")).toBe(false); // 2026-08-20 삭제됨
  });

  it("U-19b: Object.prototype 속성명이 stream으로 오인되지 않는다", () => {
    expect(isKnownStream("toString")).toBe(false);
    expect(isKnownStream("constructor")).toBe(false);
    expect(isKnownStream("__proto__")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2.4 스키마 완전성 · 도구 payload
// ---------------------------------------------------------------------------

describe("스키마 레지스트리", () => {
  it("U-20b: 실제 방출 형태 표가 모든 stream을 덮는다", () => {
    const covered = new Set(REAL_EMIT_SHAPES.map((r) => r.stream));
    for (const s of Object.keys(EVENT_SCHEMAS)) {
      expect(covered.has(s as RuntimeStream)).toBe(true);
    }
  });

  it("U-21: 도구 args·result는 임의 값을 허용한다 (내용은 계약이 규정하지 않는다)", () => {
    for (const args of [{ a: 1 }, ["x"], "str", 42, null]) {
      const data = { toolUseId: "t", toolName: "bash", args };
      expect(parseEventData("tool.start", data)).toEqual(data);
    }
    for (const result of [{ ok: true }, ["x"], "str", 42, null]) {
      const data = { toolUseId: "t", result, isError: false };
      expect(parseEventData("tool.done", data)).toEqual(data);
    }
  });

  it("U-21b: args·result가 아예 없어도 통과한다", () => {
    const start = { toolUseId: "t", toolName: "bash" };
    const done = { toolUseId: "t", isError: true };
    expect(parseEventData("tool.start", start)).toEqual(start);
    expect(parseEventData("tool.done", done)).toEqual(done);
  });
});

// 2026-10-13 — notice 는 선택 필드 둘(severity·toolResultText)을 더 나른다. 옛 형태는 그대로 통과해야 한다.
describe("notice 의 선택 필드", () => {
  it("C-1 kind·message 만 있는 옛 형태가 통과하고 새 키가 생기지 않는다", () => {
    const parsed = parseEventData("notice", { kind: "failover", message: "m" });
    expect(parsed).toEqual({ kind: "failover", message: "m" });
    expect(Object.keys(parsed ?? {}).sort()).toEqual(["kind", "message"]);
  });

  it("C-2 두 필드가 있으면 개행까지 그대로 실려 나온다", () => {
    const full = { kind: "k", message: "m", toolResultText: "a\nb", severity: "info" };
    expect(parseEventData("notice", full)).toEqual(full);
  });

  it("C-3 한 필드씩만 있어도 통과한다", () => {
    for (const data of [{ kind: "k", message: "m", severity: "warning" }, { kind: "k", message: "m", toolResultText: "x" }]) {
      expect(parseEventData("notice", data)).toEqual(data);
    }
  });

  it("C-4 타입이 틀린 필드는 던지지 않고 거부한다", () => {
    for (const bad of [{ severity: "error" }, { severity: 1 }, { toolResultText: 123 }]) {
      expect(parseEventData("notice", { kind: "k", message: "m", ...bad })).toBeUndefined();
    }
  });
});

// T-067 — 초안 저장 notice 는 저장한 초안 이름을 구조로 나른다. 선택 필드라 옛 형태는 그대로 통과한다.
describe("notice 의 skillDraft", () => {
  it("SKC-13 skillDraft 가 있는 notice·없는 notice 둘 다 통과한다", () => {
    const withDraft = { kind: "skill.draft", message: "m", severity: "info" as const, skillDraft: { name: "x" } };
    expect(parseEventData("notice", withDraft)).toEqual(withDraft);
    const plain = { kind: "failover", message: "m" };
    expect(parseEventData("notice", plain)).toEqual(plain);
  });

  it.each([{ skillDraft: { name: 1 } }, { skillDraft: {} }, { skillDraft: "x" }])("SKC-14 잘못된 skillDraft %j 는 거부", (bad) => {
    expect(parseEventData("notice", { kind: "skill.draft", message: "m", ...bad })).toBeUndefined();
  });
});

describe("assistant 의 마지막 글 자리 (T-2002)", () => {
  const data = { phase: "message", attempt: 1, model: "m", text: "A\n\nB" };
  it("P1·P2 자리가 없는 옛 이벤트도, 0 이상의 정수도 그대로 읽힌다", () => {
    for (const value of [data, { ...data, lastTextStart: 0 }, { ...data, lastTextStart: 3 }]) {
      expect(parseEventData("assistant", value)).toEqual(value);
    }
  });
  it.each([-1, 1.5, "3"])("P3 %s 은 거절한다", (lastTextStart) => {
    expect(parseEventData("assistant", { ...data, lastTextStart })).toBeUndefined();
  });
});
