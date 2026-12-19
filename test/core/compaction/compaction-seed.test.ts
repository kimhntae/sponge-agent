import { describe, expect, it } from "vitest";
import {
  COMPACTION_SEED_RUN_ID_PREFIX,
  hasCompactionSeed,
  isCompactionSeedRunId,
  leadingCompactionSeedLength,
  sliceFromLastCompactionSeed,
} from "../../../src/core/compaction/compaction-seed.js";

type Entry = { role: "user" | "assistant" | "tool"; runId: string; text?: string };

const turn = (runId: string): Entry[] => [
  { role: "user", runId, text: `${runId}-q` },
  { role: "assistant", runId, text: `${runId}-a` },
];
const seed = (n: number): Entry[] => turn(`${COMPACTION_SEED_RUN_ID_PREFIX}${n}`);

describe("sliceFromLastCompactionSeed", () => {
  it("K-1: 시드가 없으면 입력 그대로다", () => {
    const entries = [...turn("r1"), { role: "tool", runId: "r2" } as Entry, ...turn("r2")];
    expect(sliceFromLastCompactionSeed(entries)).toEqual(entries);
  });

  it("K-2: 시드 쌍 하나 — 시드 user 부터 끝까지", () => {
    const entries = [...turn("r1"), ...seed(1), ...turn("r2")];
    expect(sliceFromLastCompactionSeed(entries)).toEqual([...seed(1), ...turn("r2")]);
  });

  it("K-3: 시드 쌍 둘 — 마지막 쌍부터", () => {
    const entries = [...turn("r1"), ...seed(1), ...turn("r2"), ...seed(2), ...turn("r3")];
    expect(sliceFromLastCompactionSeed(entries)).toEqual([...seed(2), ...turn("r3")]);
  });

  it("K-4: 맨 끝의 짝 없는 시드 user 는 경계가 아니다", () => {
    const lone: Entry = { role: "user", runId: `${COMPACTION_SEED_RUN_ID_PREFIX}9`, text: "x" };
    const withEarlier = [...turn("r1"), ...seed(1), ...turn("r2"), lone];
    expect(sliceFromLastCompactionSeed(withEarlier)).toEqual([...seed(1), ...turn("r2"), lone]);
    const withoutEarlier = [...turn("r1"), lone];
    expect(sliceFromLastCompactionSeed(withoutEarlier)).toEqual(withoutEarlier);
  });

  it("K-5: 시드 user 다음 assistant 의 runId 가 다르면 경계가 아니다", () => {
    const entries: Entry[] = [
      ...turn("r1"),
      { role: "user", runId: `${COMPACTION_SEED_RUN_ID_PREFIX}1` },
      { role: "assistant", runId: `${COMPACTION_SEED_RUN_ID_PREFIX}2` },
    ];
    expect(sliceFromLastCompactionSeed(entries)).toEqual(entries);
  });

  it("K-6: isCompactionSeedRunId 는 접두사로만 판정한다", () => {
    expect(isCompactionSeedRunId("compact-123")).toBe(true);
    expect(isCompactionSeedRunId("compaction-1")).toBe(false);
    expect(isCompactionSeedRunId("run-compact-1")).toBe(false);
    expect(isCompactionSeedRunId(undefined)).toBe(false);
    expect(isCompactionSeedRunId("")).toBe(false);
  });

  it("K-7: 빈 배열은 빈 배열이다", () => {
    expect(sliceFromLastCompactionSeed([])).toEqual([]);
  });
});

describe("leadingCompactionSeedLength", () => {
  it("맨 앞이 완성된 요약 쌍이면 2", () => {
    expect(leadingCompactionSeedLength([...seed(1), ...turn("r1")])).toBe(2);
  });

  it("요약 쌍이 없으면 0", () => {
    expect(leadingCompactionSeedLength([...turn("r1"), ...turn("r2")])).toBe(0);
  });

  it("빈 배열은 0", () => {
    expect(leadingCompactionSeedLength([])).toBe(0);
  });

  it("짝 없는 요약 user 줄(뒤 assistant 가 일반 runId)은 요약 쌍이 아니다", () => {
    const entries: Entry[] = [
      { role: "user", runId: `${COMPACTION_SEED_RUN_ID_PREFIX}1` },
      { role: "assistant", runId: "r1" },
      ...turn("r2"),
    ];
    expect(leadingCompactionSeedLength(entries)).toBe(0);
  });

  it("요약 쌍이 맨 앞이 아니면 0 — 맨 앞만 본다", () => {
    expect(leadingCompactionSeedLength([...turn("r1"), ...seed(1), ...turn("r2")])).toBe(0);
  });

  it("sliceFromLastCompactionSeed 와 같은 쌍 규칙으로 판정한다", () => {
    const complete = [...seed(1), ...turn("r1")];
    const lone: Entry[] = [
      { role: "user", runId: `${COMPACTION_SEED_RUN_ID_PREFIX}1` },
      { role: "assistant", runId: "r1" },
      ...turn("r2"),
    ];
    const mismatched: Entry[] = [
      { role: "user", runId: `${COMPACTION_SEED_RUN_ID_PREFIX}1` },
      { role: "assistant", runId: `${COMPACTION_SEED_RUN_ID_PREFIX}2` },
      ...turn("r2"),
    ];
    const expected = new Map([[complete, true], [lone, false], [mismatched, false]]);
    for (const [entries, isPair] of expected) {
      // Put an ordinary turn in front: slice cuts there only when it accepts the pair as a boundary.
      const prefixed = [...turn("r0"), ...entries];
      const sliceAcceptsPair = sliceFromLastCompactionSeed(prefixed).length === entries.length;
      expect(sliceAcceptsPair).toBe(isPair);
      expect(leadingCompactionSeedLength(entries) === 2).toBe(sliceAcceptsPair);
    }
  });
});

describe("hasCompactionSeed (T-1541)", () => {
  it("C-1 빈 배열은 false", () => {
    expect(hasCompactionSeed([])).toBe(false);
  });

  it("C-2 완전한 시드 짝이 있으면 true", () => {
    expect(hasCompactionSeed([...turn("r1"), ...seed(1)])).toBe(true);
  });

  it("C-3 짝 없는 시드 user·사이에 낀 줄·다른 runId·접두사 아님은 false", () => {
    const lone: Entry = { role: "user", runId: `${COMPACTION_SEED_RUN_ID_PREFIX}1` };
    expect(hasCompactionSeed([...turn("r1"), lone])).toBe(false);
    expect(hasCompactionSeed([lone, { role: "tool", runId: lone.runId }, { role: "assistant", runId: lone.runId }])).toBe(false);
    expect(hasCompactionSeed([lone, { role: "assistant", runId: `${COMPACTION_SEED_RUN_ID_PREFIX}2` }])).toBe(false);
    expect(hasCompactionSeed(turn("r1"))).toBe(false);
  });

  it("C-4 시드 짝이 둘이어도 true — 무작위 줄 배열에서 sliceFromLastCompactionSeed 와 같은 판정이다", () => {
    expect(hasCompactionSeed([...seed(1), ...turn("r2"), ...seed(2)])).toBe(true);
    const roles: Entry["role"][] = ["user", "assistant", "tool"];
    const runIds = ["r1", `${COMPACTION_SEED_RUN_ID_PREFIX}1`, `${COMPACTION_SEED_RUN_ID_PREFIX}2`];
    let state = 7;
    const next = (n: number): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state % n;
    };
    for (let sample = 0; sample < 200; sample += 1) {
      const entries: Entry[] = Array.from({ length: next(8) }, () => ({ role: roles[next(3)]!, runId: runIds[next(3)]! }));
      const sliced = sliceFromLastCompactionSeed(entries);
      expect(hasCompactionSeed(entries)).toBe(leadingCompactionSeedLength(sliced) === 2);
    }
  });
});
