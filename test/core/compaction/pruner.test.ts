import { describe, expect, it } from "vitest";
import { charWindowForTokens, pruneContextMessages } from "../../../src/core/compaction/pruner.js";
import {
  DEFAULT_PRUNING_SETTINGS,
  type ContextEntry,
  type PruningSettings,
} from "../../../src/core/compaction/types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTextEntry(role: "user" | "assistant", text: string, isCompactionSeed = false): ContextEntry {
  return { role, content: text, isCompactionSeed };
}

function makeToolResultEntry(text: string, toolUseId = "tid"): ContextEntry {
  return {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: toolUseId,
        content: text,
      },
    ],
  };
}

// Default settings with a small charWindow ratio for testing
const SETTINGS: PruningSettings = {
  ...DEFAULT_PRUNING_SETTINGS,
  toolResultTrim: { thresholdChars: 20, leadChars: 8, trailChars: 8 },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("pruneContextMessages — 사용량 낮을 때 no-op", () => {
  it("trimAtRatio 이하 시 항목 변경 없이 반환", () => {
    const entries: ContextEntry[] = [
      makeTextEntry("user", "hello"),
      makeTextEntry("assistant", "hi"),
    ];
    const charWindow = 10_000; // usage << 30%
    const result = pruneContextMessages(entries, charWindow, SETTINGS);
    expect(result.entries).toHaveLength(2);
    expect(result.entriesRemoved).toBe(0);
  });
});

describe("pruneContextMessages — 소프트 트림", () => {
  it("초과 크기 tool_result 문자열 내용 잘라냄", () => {
    const bigText = "a".repeat(100);
    const entries: ContextEntry[] = [makeToolResultEntry(bigText)];
    // charWindow tuned so ratio is between trimAtRatio(0.3) and dropAtRatio(0.5)
    // 100 chars / charWindow = 0.4 → charWindow = 250
    const charWindow = 250;
    const result = pruneContextMessages(entries, charWindow, SETTINGS);

    const content = (result.entries[0]!.content as Array<{ type: string; content: string }>)[0]!;
    expect(content.type).toBe("tool_result");
    expect(content.content).toContain("chars omitted");
    expect(result.entriesRemoved).toBe(0); // soft-trim doesn't remove entries
  });

  it("maxChars 이내 내용 잘라내지 않음", () => {
    const smallText = "a".repeat(10); // <= 20
    const entries: ContextEntry[] = [makeToolResultEntry(smallText)];
    // 10 / 25 = 0.4 → triggers soft trim (between 0.3 and 0.5)
    const charWindow = 25;
    const result = pruneContextMessages(entries, charWindow, SETTINGS);

    const content = (result.entries[0]!.content as Array<{ type: string; content: string }>)[0]!;
    expect((content as { content: string }).content).toBe(smallText);
  });
});

describe("pruneContextMessages — 하드 클리어", () => {
  it("protectLastAssistants 윈도우 초과 이전 비-bootstrap 항목 제거", () => {
    const entries: ContextEntry[] = [
      makeTextEntry("user", "q1"),
      makeTextEntry("assistant", "a1"),
      makeTextEntry("user", "q2"),
      makeTextEntry("assistant", "a2"),
      makeTextEntry("user", "q3"),
      makeTextEntry("assistant", "a3"),
    ];
    const settings: PruningSettings = { ...SETTINGS, protectLastAssistants: 2 };
    // Force hard-clear by making charWindow very small
    const charWindow = 1; // 100% >> 0.5
    const result = pruneContextMessages(entries, charWindow, settings);

    // Should keep from a2 turn onward (last 2 assistant messages = a2, a3)
    // a2 is at index 3 → keep from index 3
    expect(result.entries.some((e) => e.content === "a3")).toBe(true);
    expect(result.entries.some((e) => e.content === "a2")).toBe(true);
    expect(result.entriesRemoved).toBeGreaterThan(0);
  });

  it("bootstrap 항목은 항상 보존", () => {
    const entries: ContextEntry[] = [
      makeTextEntry("user", "system-init", true), // bootstrap
      makeTextEntry("user", "q1"),
      makeTextEntry("assistant", "a1"),
      makeTextEntry("user", "q2"),
      makeTextEntry("assistant", "a2"),
    ];
    const settings: PruningSettings = { ...SETTINGS, protectLastAssistants: 1 };
    const charWindow = 1;
    const result = pruneContextMessages(entries, charWindow, settings);

    expect(result.entries[0]!.isCompactionSeed).toBe(true);
    expect(result.entries[0]!.content).toBe("system-init");
  });
});

// ---------------------------------------------------------------------------
// T-136 — hard-clear keeps the compaction seed pair and starts the window at a user message
// ---------------------------------------------------------------------------

describe("pruneContextMessages — 하드 클리어의 요약 seed 보존 (T-136)", () => {
  const seedPair = (): ContextEntry[] => [
    { role: "user", content: "seed-user", isCompactionSeed: true },
    { role: "assistant", content: "seed-summary", isCompactionSeed: true },
  ];
  const turns = (n: number): ContextEntry[] =>
    Array.from({ length: n }, (_, i) => [
      makeTextEntry("user", `q${i + 1}`),
      makeTextEntry("assistant", `a${i + 1}`),
    ]).flat();
  const HARD = 1; // charWindow 1 → usage ratio far above dropAtRatio

  it("T1 seed 쌍 + 긴 대화 → 결과 앞 두 항목이 seed 쌍 그대로, 정확히 1회", () => {
    const entries = [...seedPair(), ...turns(6)];
    const result = pruneContextMessages(entries, HARD, { ...SETTINGS, protectLastAssistants: 2 });

    expect(result.entries.slice(0, 2)).toEqual(seedPair());
    expect(result.entries.filter((e) => e.content === "seed-summary")).toHaveLength(1);
    expect(result.entries.filter((e) => e.content === "seed-user")).toHaveLength(1);
    expect(result.entriesRemoved).toBeGreaterThan(0);
  });

  it("T2 assistant 가 N 이하면 seed 중복 없이 원본 그대로", () => {
    const entries = [...seedPair(), ...turns(2)];
    const result = pruneContextMessages(entries, HARD, { ...SETTINGS, protectLastAssistants: 3 });

    expect(result.entries).toEqual(entries);
    expect(result.entriesRemoved).toBe(0);
  });

  it("T3 seed 가 있을 때 seed 뒤 첫 항목은 user 이고 역할이 교대한다", () => {
    const entries = [...seedPair(), ...turns(5)];
    const result = pruneContextMessages(entries, HARD, { ...SETTINGS, protectLastAssistants: 2 });

    const rest = result.entries.slice(2);
    expect(rest[0]?.role).toBe("user");
    const roles = result.entries.map((e) => e.role);
    for (let i = 1; i < roles.length; i++) {
      expect(roles[i]).not.toBe(roles[i - 1]);
    }
    expect(rest.map((e) => e.content)).toEqual(["q4", "a4", "q5", "a5"]);
  });

  it("T4 seed 가 없어도 결과 첫 항목은 user (규칙 하나)", () => {
    const result = pruneContextMessages(turns(5), HARD, { ...SETTINGS, protectLastAssistants: 2 });

    expect(result.entries[0]?.role).toBe("user");
    expect(result.entries.map((e) => e.content)).toEqual(["q4", "a4", "q5", "a5"]);
  });

  it("T5 N번째 assistant 앞에 user 가 없으면 그 assistant 부터 유지 — 예외·빈 결과 없음", () => {
    const entries: ContextEntry[] = [
      makeTextEntry("assistant", "a0"),
      makeTextEntry("assistant", "a1"),
      makeTextEntry("user", "q2"),
      makeTextEntry("assistant", "a2"),
    ];
    const result = pruneContextMessages(entries, HARD, { ...SETTINGS, protectLastAssistants: 2 });

    expect(result.entries.map((e) => e.content)).toEqual(["a1", "q2", "a2"]);
  });

  it("T6 원본의 마지막 N개 assistant 가 전부 남는다", () => {
    const entries = [...seedPair(), ...turns(7)];
    const n = 3;
    const result = pruneContextMessages(entries, HARD, { ...SETTINGS, protectLastAssistants: n });

    const lastN = entries.filter((e) => e.role === "assistant" && !e.isCompactionSeed).slice(-n);
    for (const a of lastN) expect(result.entries).toContainEqual(a);
    const keptAssistants = result.entries.filter((e) => e.role === "assistant" && !e.isCompactionSeed);
    expect(keptAssistants.length).toBeGreaterThanOrEqual(n);
  });

  it("T7 표식 없는 입력 — 기존보다 최대 user 한 개만 더 남는다", () => {
    const n = 2;
    const result = pruneContextMessages(turns(6), HARD, { ...SETTINGS, protectLastAssistants: n });

    // The previous cut started at the N-th last assistant: 2N - 1 entries. D3 pulls in its user.
    const previousLength = 2 * n - 1;
    expect(result.entries.length - previousLength).toBeGreaterThanOrEqual(0);
    expect(result.entries.length - previousLength).toBeLessThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// T-1423 — a char window measured from a token window
// ---------------------------------------------------------------------------

describe("charWindowForTokens (T-1423)", () => {
  const usageOf = (entries: ContextEntry[], windowTokens: number): number => {
    const charWindow = charWindowForTokens(entries, windowTokens);
    const chars = entries.reduce((sum, e) => sum + (typeof e.content === "string" ? e.content.length : 0), 0);
    return chars / charWindow;
  };

  it("빈 대화는 창 토큰을 그대로 돌려준다", () => {
    expect(charWindowForTokens([], 32_000)).toBe(32_000);
  });

  it("추정 토큰 0 인 대화도 유한한 창 토큰을 그대로 돌려준다", () => {
    const result = charWindowForTokens([makeTextEntry("user", ""), makeTextEntry("assistant", "")], 32_000);
    expect(result).toBe(32_000);
  });

  it("한글 30,000자(추정 60,000 토큰)는 창 32k 에서 비율 1.875", () => {
    const entries = [makeTextEntry("user", "가".repeat(30_000))];
    expect(usageOf(entries, 32_000)).toBeCloseTo(60_000 / 32_000, 9);
  });

  it("영어 120,000자(추정 48,000 토큰)는 환산 창 80,000자·비율 1.5 — 추정 토큰 ÷ 창 토큰", () => {
    const entries = [makeTextEntry("user", "x".repeat(120_000))];
    expect(charWindowForTokens(entries, 32_000)).toBeCloseTo(80_000, 6);
    expect(usageOf(entries, 32_000)).toBeCloseTo(48_000 / 32_000, 9);
  });

  it("T-1932 한글 9,600자(추정 19,200 토큰)는 창 32k 에서 비율 0.60 — hard-clear 한다", () => {
    const entries = Array.from({ length: 10 }, (_, i) =>
      makeTextEntry(i % 2 === 0 ? "user" : "assistant", "가".repeat(960)),
    );
    const result = pruneContextMessages(entries, charWindowForTokens(entries, 32_000), DEFAULT_PRUNING_SETTINGS);
    expect(result.entriesRemoved).toBeGreaterThan(0);
  });

  it("T-1932 한글 4,000자(추정 8,000 토큰)는 창 32k 에서 비율 0.25 — 그대로 둔다", () => {
    const entries = Array.from({ length: 10 }, (_, i) =>
      makeTextEntry(i % 2 === 0 ? "user" : "assistant", "가".repeat(400)),
    );
    const result = pruneContextMessages(entries, charWindowForTokens(entries, 32_000), DEFAULT_PRUNING_SETTINGS);
    expect(result.entriesRemoved).toBe(0);
    expect(result.entries).toEqual(entries);
  });

  it("환산한 창을 pruneContextMessages 에 넘기면 넘친 한글 대화를 hard-clear 한다", () => {
    const entries = Array.from({ length: 10 }, (_, i) =>
      makeTextEntry(i % 2 === 0 ? "user" : "assistant", "가".repeat(3_000)),
    );
    const result = pruneContextMessages(entries, charWindowForTokens(entries, 32_000), DEFAULT_PRUNING_SETTINGS);
    expect(result.entriesRemoved).toBeGreaterThan(0);
  });
});
