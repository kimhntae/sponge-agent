import { describe, it, expect } from "vitest";
import {
  planCliSession,
  recordAfterSuccess,
  type CliSessionInput,
} from "../../../../src/adapters/providers/claudecode/cli-session.js";
import { buildHistoryMessages, keepRecentTurns } from "../../../../src/app/agent/transcript-history.js";
import type { TranscriptEntry } from "../../../../src/app/agent/run-store.js";

// T-093 D2 — 지난 성공 run 의 기록과 이번 입력으로 CLI 세션을 이어 쓸지(--resume) 새로 열지(--session-id) 정한다.

type Entry = { role: "user" | "assistant"; content: string };

const base: Entry[] = [
  { role: "user", content: "u1" },
  { role: "assistant", content: "a1" },
  { role: "user", content: "u2" },
  { role: "assistant", content: "a2" },
];
const L = base.length;
const prev: CliSessionInput = { sessionId: "s1", workingDir: "/p", history: base };
const record = recordAfterSuccess("cli-1", prev);
const next = (history: Entry[], over: Partial<CliSessionInput> = {}): CliSessionInput => ({ ...prev, history, ...over });
const grown = [...base, { role: "user" as const, content: "u3" }, { role: "assistant" as const, content: "a3" }];

describe("planCliSession (T-093 D2)", () => {
  it("C1 같은 세션·폴더, 앞 L 개 그대로에 user·assistant 두 개가 붙으면 resume — 기록의 id", () => {
    expect(planCliSession(record, next(grown), "new")).toEqual({ mode: "resume", id: "cli-1" });
  });

  it("C2 압축으로 앞 항목 하나가 바뀌면(길이는 L+2) fresh — 해시 불일치, 새 id", () => {
    const compacted = grown.map((e, i) => (i === 0 ? { ...e, content: "summary" } : e));
    expect(planCliSession(record, next(compacted), "new")).toEqual({
      mode: "fresh",
      id: "new",
      reason: "fingerprint-mismatch",
    });
  });

  it.each([
    ["L+1", grown.slice(0, L + 1)],
    ["L+3", [...grown, { role: "user" as const, content: "u4" }]],
    ["L", base],
    ["L 보다 작다", base.slice(0, 2)],
  ])("C3 길이가 %s 면 fresh", (_label, history) => {
    expect(planCliSession(record, next(history), "new")).toMatchObject({ mode: "fresh", id: "new", reason: "length-mismatch" });
  });

  it("C4 다른 sessionId 면 fresh", () => {
    expect(planCliSession(record, next(grown, { sessionId: "s2" }), "new")).toMatchObject({
      mode: "fresh",
      reason: "session-changed",
    });
  });

  it("C4 다른 workingDir 면 fresh", () => {
    expect(planCliSession(record, next(grown, { workingDir: "/other" }), "new")).toMatchObject({
      mode: "fresh",
      reason: "working-dir-changed",
    });
  });

  it.each([
    ["[L] 이 assistant", [...base, { role: "assistant" as const, content: "x" }, { role: "assistant" as const, content: "a3" }]],
    ["[L+1] 이 user", [...base, { role: "user" as const, content: "u3" }, { role: "user" as const, content: "x" }]],
  ])("C5 %s 면 fresh", (_label, history) => {
    expect(planCliSession(record, next(history), "new")).toMatchObject({ mode: "fresh", reason: "unexpected-roles" });
  });

  it("C6 앞 턴이 다른 provider 로 failover 돼 history 만 자란 경우 — 앞 L 개가 달라 fresh", () => {
    // Previous claudecode run saw `base`; one failover turn on another provider appended two entries, then this
    // turn's history has grown by four, so the record's L no longer sits at the boundary (shifted window).
    const failover = [...base, { role: "user" as const, content: "u3" }, { role: "assistant" as const, content: "a3 (openai)" }];
    const failoverRecord = recordAfterSuccess("cli-1", next(base.slice(0, 2)));
    expect(planCliSession(failoverRecord, next(failover), "new")).toMatchObject({ mode: "fresh" });
    // Same length as a clean continuation but the earlier part differs — the fingerprint catches it.
    const shifted = recordAfterSuccess("cli-1", next([{ role: "user", content: "u1" }, { role: "assistant", content: "other" }, ...base.slice(2)]));
    expect(planCliSession(shifted, next(grown), "new")).toMatchObject({ mode: "fresh", reason: "fingerprint-mismatch" });
  });

  it("C7 새 두 항목의 내용이 보낸 turn·받은 답과 글자가 달라도 resume — 내용은 비교하지 않는다", () => {
    const rendered = [
      ...base,
      { role: "user" as const, content: "[telegram] u3 (채널 표지)" },
      { role: "assistant" as const, content: "[tool use: read_file] …(1500자 절단)\n\na3" },
    ];
    expect(planCliSession(record, next(rendered), "new")).toEqual({ mode: "resume", id: "cli-1" });
  });

  it("기록이 없으면 fresh — reason no-record", () => {
    expect(planCliSession(undefined, next(grown), "new")).toEqual({ mode: "fresh", id: "new", reason: "no-record" });
  });

  it("C9 같은 입력이면 같은 결과 — id 는 주입 인자로 받는다", () => {
    expect(planCliSession(record, next(grown), "x")).toEqual(planCliSession(record, next(grown), "x"));
    expect(planCliSession(undefined, next(grown), "x")).toEqual(planCliSession(undefined, next(grown), "x"));
    expect(recordAfterSuccess("c", prev)).toEqual(recordAfterSuccess("c", prev));
  });

  // C9 (the module imports no fs/spawn) reads the source as text: test/tooling/adapters/providers/claudecode/cli-session.test.ts.

  it("C16 recordAfterSuccess 는 이번 history 전체의 길이·해시를 남긴다 — 다음 턴이 이어진다", () => {
    const after = recordAfterSuccess("cli-1", next(grown));
    expect(after.historyLength).toBe(L + 2);
    const third = [...grown, { role: "user" as const, content: "u4" }, { role: "assistant" as const, content: "a4" }];
    expect(planCliSession(after, next(third), "new")).toEqual({ mode: "resume", id: "cli-1" });
  });
});

describe("planCliSession — 묶음으로 자른 기록 창을 이어 간다 (T-1862)", () => {
  const transcript = (n: number): TranscriptEntry[] =>
    Array.from({ length: n }, (_, i) => [
      { role: "user", text: `q${i}`, runId: `r${i}` } as TranscriptEntry,
      { role: "assistant", text: `a${i}`, runId: `r${i}` } as TranscriptEntry,
    ]).flat();
  // Turn n: the transcript holds n user lines, the last one this run's without an answer yet. The attempt's history
  // is the window over it with this run's line left out (`ActiveRun`).
  const historyAt = (n: number, step: number): CliSessionInput => {
    const entries = transcript(n).slice(0, -1);
    const window = keepRecentTurns(entries, 20, step);
    return { sessionId: "s1", workingDir: "/p", history: buildHistoryMessages(window, `r${n - 1}`) };
  };

  it("K9 같은 묶음 안의 다음 턴(n=22→23)은 resume, 묶음 경계(n=25→26)는 fresh", () => {
    const rec22 = recordAfterSuccess("cli-22", historyAt(22, 5));
    expect(planCliSession(rec22, historyAt(23, 5), "new")).toEqual({ mode: "resume", id: "cli-22" });
    const rec25 = recordAfterSuccess("cli-25", historyAt(25, 5));
    expect(planCliSession(rec25, historyAt(26, 5), "new").mode).toBe("fresh");
  });

  it("K9 한 칸씩 미는 창(묶음 1)은 한도를 넘은 뒤 매 턴 fresh — 고치기 전 모양", () => {
    const rec22 = recordAfterSuccess("cli-22", historyAt(22, 1));
    expect(planCliSession(rec22, historyAt(23, 1), "new").mode).toBe("fresh");
  });
});

describe("planCliSession — 그림 때문에 지운 세션은 이어 가지 않는다 (T-1869)", () => {
  const at = (history: Entry[]): CliSessionInput => ({ sessionId: "s1", workingDir: "/p", history });
  const longer: Entry[] = [...base, { role: "user", content: "u3" }, { role: "assistant", content: "a3" }];

  it("T7 버림 표지는 fresh·picture-discarded 로 한 번 판정되고, 그 run 이 남긴 새 기록으로 다음 턴은 resume", () => {
    const first = planCliSession({ discarded: "picture" }, at(base), "new-1");
    expect(first).toEqual({ mode: "fresh", id: "new-1", reason: "picture-discarded" });
    const rec = recordAfterSuccess(first.id, at(base));
    expect(planCliSession(rec, at(longer), "new-2")).toEqual({ mode: "resume", id: "new-1" });
  });

  it("T8 표지가 있으면 다른 조건이 다 맞아도 resume 하지 않고 새 id 를 쓴다", () => {
    const plan = planCliSession({ discarded: "picture" }, at(longer), "fresh-id");
    expect(plan).toEqual({ mode: "fresh", id: "fresh-id", reason: "picture-discarded" });
  });
});
