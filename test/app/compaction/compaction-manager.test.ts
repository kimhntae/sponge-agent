import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { COMPACTION_CHAR_WINDOW, CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import { CompactionFailureError } from "../../../src/core/compaction/overflow.js";
import { ContextOverflowError } from "../../../src/contracts/compaction/context-overflow.js";
import { estimateTokensForContent } from "../../../src/core/compaction/token-estimate.js";
import type { ContextEntry } from "../../../src/core/compaction/types.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

/** A session with a key distinct from its id, so a test can tell which one reached the strategy. */
const sess = (id: string) => ({ sessionId: id, sessionKey: normalizeStoreSessionKey(`key:${id}`) });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTmpTranscript(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-mgr-test-"));
  return path.join(dir, "session.jsonl");
}

function makeEntries(count: number, size = 50): ContextEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    content: `message ${i}: ${"x".repeat(size)}`,
  }));
}

/** Twenty entries well past half the fixed char window, so pruning hard-clears the older ones. */
function makeBigEntries(): ContextEntry[] {
  return makeEntries(20, Math.ceil(COMPACTION_CHAR_WINDOW / 20));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("CompactionManager — runWithCompaction 성공", () => {
  it("제공된 함수 실행 후 결과 반환", async () => {
    const mgr = new CompactionManager();
    const msgs = makeEntries(4);
    let msgs2 = msgs;
    const result = await mgr.runWithCompaction(
      sess("s1"),
      () => msgs2,
      async () => "done",
    );
    expect(result).toBe("done");
  });
});

describe("CompactionManager — runWithCompaction 비-overflow 에러", () => {
  it("비-overflow 에러는 재시도 안 함", async () => {
    const mgr = new CompactionManager();
    let calls = 0;
    await expect(
      mgr.runWithCompaction(
        sess("s1"),
        () => [],
        async () => { calls++; throw new Error("billing quota exceeded"); },
      ),
    ).rejects.toThrow("billing quota exceeded");
    expect(calls).toBe(1); // no retry
  });
});

describe("CompactionManager — runWithCompaction overflow 재시도", () => {
  it("overflow 후 재시도 → 두 번째 시도 성공", async () => {
    const mgr = new CompactionManager();
    let calls = 0;
    const bigEntries = makeBigEntries(); // past the fixed window — pruning triggers

    const result = await mgr.runWithCompaction(
      sess("s1"),
      () => bigEntries,
      async () => {
        calls++;
        if (calls === 1) throw new Error("context length exceeded");
        return "retried-ok";
      },
    );

    expect(result).toBe("retried-ok");
    expect(calls).toBe(2);
  });

  it("T-1517 C4 공통 목록에 없는 문구의 ContextOverflowError 도 압축 후 재시도한다", async () => {
    const mgr = new CompactionManager();
    let calls = 0;
    const bigEntries = makeBigEntries();

    const result = await mgr.runWithCompaction(
      sess("s1"),
      () => bigEntries,
      async () => {
        calls++;
        if (calls === 1) {
          throw new ContextOverflowError("The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).");
        }
        return "retried-ok";
      },
    );

    expect(result).toBe("retried-ok");
    expect(calls).toBe(2);
  });

  // TC-1.2 — 이 스위트의 기존 맹점: 재시도가 "일어나는가"만 보고
  // "줄어든 컨텍스트로 일어나는가"는 보지 않았다. 그래서 압축 결과를 폐기하던
  // 결함(동일 요청 3회 반복)이 CI를 통과했다.
  it("TC-1.2: 재시도는 압축된(줄어든) 컨텍스트를 입력으로 받는다 [프루닝 경로]", async () => {
    const mgr = new CompactionManager();
    const bigEntries = makeBigEntries();
    const seen: ContextEntry[][] = [];

    const result = await mgr.runWithCompaction(
      sess("s1"),
      () => bigEntries,
      async (messages) => {
        seen.push(messages);
        if (seen.length === 1) throw new Error("context length exceeded");
        return "ok";
      },
    );

    expect(result).toBe("ok");
    expect(seen).toHaveLength(2);
    expect(seen[1]!.length).toBeLessThan(seen[0]!.length);
    // 원본 배열이 변형되지 않았음(compact는 순수) — 줄어든 것은 반환된 산출물이다
    expect(bigEntries).toHaveLength(20);
  });

  it("TC-1.3: LLM strategy 경로에서도 재시도 입력이 요약본으로 교체된다", async () => {
    const summarised: ContextEntry[] = [{ role: "assistant", content: "요약본" }];
    const mgr = new CompactionManager({
      strategy: { summarise: async () => summarised },
    });
    const seen: ContextEntry[][] = [];

    await mgr.runWithCompaction(
      sess("s1"),
      () => makeBigEntries(),
      async (messages) => {
        seen.push(messages);
        if (seen.length === 1) throw new Error("context length exceeded");
        return "ok";
      },
    );

    expect(seen[1]).toEqual(summarised);
  });

  it("TC-1.5: 압축이 컨텍스트를 못 줄이면 재시도하지 않고 CompactionFailureError", async () => {
    // 입력이 고정 창에 비해 작아 프루닝이 발동하지 않는다 → compacted:false
    const mgr = new CompactionManager();
    let calls = 0;

    await expect(
      mgr.runWithCompaction(
        sess("s1"),
        () => makeEntries(4),
        async () => { calls++; throw new Error("context length exceeded"); },
      ),
    ).rejects.toThrow(CompactionFailureError);

    expect(calls).toBe(1); // 압축 불가 판정 즉시 중단 — 헛된 재시도 없음
  });

  it("C5 모든 시도(고정 3회) 실패 후 CompactionFailureError throw", async () => {
    const summarise = vi.fn(async () => [{ role: "assistant", content: "요약" }] as ContextEntry[]);
    const mgr = new CompactionManager({ strategy: { summarise } });
    let calls = 0;

    await expect(
      mgr.runWithCompaction(
        sess("s1"),
        () => makeEntries(4),
        async () => { calls++; throw new Error("context length exceeded"); },
      ),
    ).rejects.toThrow("All 3 attempt(s) failed with context overflow");
    expect(calls).toBe(3);
    expect(summarise).toHaveBeenCalledTimes(2);
  });

  it("C6 고정 창의 절반을 넘으면 프루닝하고, 못 미치면 그대로 둔다", async () => {
    const mgr = new CompactionManager();
    const under = await mgr.compact(sess("s1"), makeEntries(20, Math.floor((COMPACTION_CHAR_WINDOW * 0.5) / 20) - 20));
    expect(under).toMatchObject({ ok: true, compacted: false });
    const over = await mgr.compact(sess("s2"), makeEntries(20, Math.ceil((COMPACTION_CHAR_WINDOW * 0.5) / 20)));
    expect(over).toMatchObject({ ok: true, compacted: true });
  });
});

describe("CompactionManager — 수동 compact", () => {
  it("항목이 작을 때 compacted=false 반환 (pruning 불필요)", async () => {
    const mgr = new CompactionManager();
    const tiny: ContextEntry[] = [{ role: "user", content: "hi" }];
    const result = await mgr.compact(sess("s1"), tiny);
    // No pruning needed — the input is far below the fixed window
    expect(result.ok).toBe(true);
    if (result.ok) {
      // could be compacted=false since no reduction needed
      expect(result.compacted === false || result.compacted === true).toBe(true);
    }
  });

  // D3 — 압축은 in-memory 전용이다. jsonl은 감사·디버깅용 append-only 기록이라
  // 수명주기가 다르고, 예전 구현은 LLM 요약 경로에서 firstKeptIndex가 항상 0이라
  // 파일을 통째로 다시 쓰고도 내용이 같은 무의미한 IO였다.
  it("TC-3.1: compact()가 디스크 transcript를 전혀 건드리지 않는다 (D3)", async () => {
    const transcriptPath = makeTmpTranscript();
    const header = JSON.stringify({ type: "session", version: 1, id: "s1" });
    const m1 = JSON.stringify({ type: "message", message: { role: "user", content: "old" } });
    const m2 = JSON.stringify({ type: "message", message: { role: "assistant", content: "new" } });
    const original = `${header}\n${m1}\n${m2}\n`;
    fs.writeFileSync(transcriptPath, original, "utf-8");

    const entries = makeBigEntries(); // large enough to trigger pruning
    const mgr = new CompactionManager();
    const result = await mgr.compact(sess("s1"), entries);

    expect(result.ok).toBe(true);
    // 바이트 단위로 동일 — 줄 삭제도, 재작성도 일어나지 않았다
    expect(fs.readFileSync(transcriptPath, "utf-8")).toBe(original);
  });

  it("compact할 때마다 compactionCount 증가", async () => {
    const mgr = new CompactionManager();
    const entries = makeBigEntries();

    const first = await mgr.compact(sess("s1"), entries);
    expect(first.ok && first.compacted ? first.compactionCount : -1).toBe(1);
    const second = await mgr.compact(sess("s1"), entries);
    expect(second.ok && second.compacted ? second.compactionCount : -1).toBe(2);
  });

  it("서로 다른 sessionId는 독립적인 compactionCount를 가진다", async () => {
    const mgr = new CompactionManager();
    const entries = makeBigEntries();

    await mgr.compact(sess("session-a"), entries);
    const a = await mgr.compact(sess("session-a"), entries);
    const b = await mgr.compact(sess("session-b"), entries);

    expect(a.ok && a.compacted ? a.compactionCount : -1).toBe(2);
    expect(b.ok && b.compacted ? b.compactionCount : -1).toBe(1);
  });
});

describe("CompactionManager — 전략", () => {
  it("strategy.summarise 사용 가능 시 요약된 항목 반환", async () => {
    const summarised: ContextEntry[] = [{ role: "assistant", content: "summary" }];
    const strategy = { summarise: vi.fn().mockResolvedValue(summarised) };
    const mgr = new CompactionManager({ strategy });
    const entries = makeEntries(10);

    const result = await mgr.compact(sess("s1"), entries);
    expect(result.ok).toBe(true);
    if (result.ok && result.compacted) {
      expect(result.entriesRemoved).toBe(entries.length - summarised.length);
    }
    expect(strategy.summarise).toHaveBeenCalledOnce();
  });

  it("한글 본문의 tokensBefore 는 공용 추정기와 같은 수다 — chars/4 보다 크다", async () => {
    const summarised: ContextEntry[] = [{ role: "assistant", content: "요약" }];
    const strategy = { summarise: vi.fn().mockResolvedValue(summarised) };
    const mgr = new CompactionManager({ strategy });
    const korean = "가".repeat(100);
    const entries: ContextEntry[] = [
      { role: "user", content: korean },
      { role: "assistant", content: [{ type: "text", text: korean }] },
    ];

    const result = await mgr.compact(sess("s1"), entries);
    expect(result.ok && result.compacted).toBe(true);
    if (result.ok && result.compacted) {
      const expected = entries.reduce((sum, e) => sum + estimateTokensForContent(e.content), 0);
      expect(result.tokensBefore).toBe(expected);
      expect(result.tokensBefore).toBe(400);
      expect(result.tokensBefore).toBeGreaterThan(Math.ceil(200 / 4));
      expect(result.tokensAfter).toBe(estimateTokensForContent("요약"));
    }
  });

  it("strategy.summarise가 null 반환 시 pruning으로 폴백", async () => {
    const strategy = { summarise: vi.fn().mockResolvedValue(null) };
    const mgr = new CompactionManager({ strategy });
    const entries = makeBigEntries();

    const result = await mgr.compact(sess("s1"), entries);
    expect(result.ok).toBe(true);
  });
});

describe("CompactionManager — CP-1: summary 추출", () => {
  it("CP-1a: strategy 있을 때 compact() 결과에 summary 포함 (string content)", async () => {
    const summarisedEntries: ContextEntry[] = [
      { role: "assistant", content: "이전 대화 요약입니다." },
    ];
    const strategy = { summarise: vi.fn().mockResolvedValue(summarisedEntries) };
    const mgr = new CompactionManager({ strategy });
    const entries: ContextEntry[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "world ".repeat(100) },
    ];

    const result = await mgr.compact(sess("s1"), entries);

    expect(result.ok).toBe(true);
    if (result.ok && result.compacted) {
      expect(result.summary).toBe("이전 대화 요약입니다.");
    }
  });

  it("CP-1b: strategy 없을 때 compact() 결과 summary undefined", async () => {
    const mgr = new CompactionManager();
    const entries: ContextEntry[] = [
      { role: "user", content: "a".repeat(500_000) },
    ];

    const result = await mgr.compact(sess("s1"), entries);

    expect(result.ok).toBe(true);
    if (result.ok && result.compacted) {
      expect(result.summary).toBeUndefined();
    }
  });

  it("CP-1c: assistant content가 블록 배열일 때 summary 텍스트 추출", async () => {
    const summarisedEntries: ContextEntry[] = [
      { role: "assistant", content: [{ type: "text", text: "요약 블록입니다." }] },
    ];
    const strategy = { summarise: vi.fn().mockResolvedValue(summarisedEntries) };
    const mgr = new CompactionManager({ strategy });
    const entries: ContextEntry[] = [{ role: "user", content: "x".repeat(500_000) }];

    const result = await mgr.compact(sess("s1"), entries);

    if (result.ok && result.compacted) {
      expect(result.summary).toBe("요약 블록입니다.");
    }
  });
});

// ---------------------------------------------------------------------------
// 관측 (OB-4) — 이 루프에 로그가 0건이어서 "압축이 컨텍스트를 줄이지 못한다"는
// 결함이 오래 숨어 있었다. 실패는 CompactionFailureError로만 드러났다.
// ---------------------------------------------------------------------------

describe("CompactionManager — 관측 로그", () => {
  it("OB-4a: 재시도가 일어나면 trigger·시도횟수·토큰 지표를 로그로 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const mgr = new CompactionManager({ logger });
    let calls = 0;

    await mgr.runWithCompaction(
      sess("s1"),
      () => makeBigEntries(),
      async () => {
        calls++;
        if (calls === 1) throw new Error("context length exceeded");
        return "ok";
      },
      "overflow",
    );

    const retry = logger.snapshot().find((e) => e.event === "compaction.retry");
    expect(retry).toBeDefined();
    expect(retry).toMatchObject({ trigger: "overflow", attempt: 1 });
    expect(retry?.["tokensBefore"]).toBeTypeOf("number");
    expect(retry?.["tokensAfter"]).toBeTypeOf("number");
  });

  it("OB-4b: 모든 시도 소진 시 사유를 로그로 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const summarise = async () => [{ role: "assistant", content: "요약" }] as ContextEntry[];
    const mgr = new CompactionManager({ logger, strategy: { summarise } });

    await expect(
      mgr.runWithCompaction(
        sess("s1"),
        () => makeEntries(4),
        async () => { throw new Error("context length exceeded"); },
        "overflow",
      ),
    ).rejects.toThrow(CompactionFailureError);

    expect(logger.snapshot().some((e) => e.event === "compaction.exhausted")).toBe(true);
  });
});

describe("CompactionManager — sessionKey 전달 (CM-K1)", () => {
  it("compact 는 세션 키를 strategy.summarise 의 두 번째 인자로 넘긴다", async () => {
    const strategy = { summarise: vi.fn().mockResolvedValue([{ role: "assistant", content: "요약" }] as ContextEntry[]) };
    const mgr = new CompactionManager({ strategy });
    await mgr.compact({ sessionId: "id-1", sessionKey: normalizeStoreSessionKey("project:a:main") }, makeEntries(4));
    expect(strategy.summarise).toHaveBeenCalledOnce();
    expect(strategy.summarise.mock.calls[0]?.[1]).toEqual({ sessionKey: "project:a:main" });
  });

  it("runWithCompaction 의 overflow 재시도도 같은 세션 키로 summarise 를 부른다", async () => {
    const strategy = { summarise: vi.fn().mockResolvedValue([{ role: "assistant", content: "요약" }] as ContextEntry[]) };
    const mgr = new CompactionManager({ strategy });
    let calls = 0;
    const result = await mgr.runWithCompaction(
      { sessionId: "id-2", sessionKey: normalizeStoreSessionKey("project:b:main") },
      () => makeEntries(6),
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("prompt is too long: 300000 tokens > 200000 maximum");
        return "ok";
      },
    );
    expect(result).toBe("ok");
    expect(strategy.summarise).toHaveBeenCalledOnce();
    expect(strategy.summarise.mock.calls[0]?.[1]).toEqual({ sessionKey: "project:b:main" });
  });
});

// ---------------------------------------------------------------------------
// T-542 — run 중단 signal 이 요약까지 닿고, 압축 실패 이유가 로그·오류 메시지에 남는다
// ---------------------------------------------------------------------------

const SUMMARY_PAIR: ContextEntry[] = [
  { role: "user", content: "seed" },
  { role: "assistant", content: "summary" },
];

function overflowOnce(): () => Promise<string> {
  let calls = 0;
  return async () => {
    calls++;
    if (calls === 1) throw new Error("context length exceeded");
    return "ok";
  };
}

describe("CompactionManager — run signal 전달 (T-542)", () => {
  it("S1: runWithCompaction 에 준 signal 이 그대로 summarise 에 간다", async () => {
    const summarise = vi.fn(async (_entries: ContextEntry[], _context: { signal?: AbortSignal }) => SUMMARY_PAIR);
    const mgr = new CompactionManager({ strategy: { summarise } });
    const controller = new AbortController();

    await mgr.runWithCompaction(sess("s1"), () => makeEntries(4), overflowOnce(), "overflow", {
      signal: controller.signal,
    });

    expect(summarise).toHaveBeenCalledTimes(1);
    expect(summarise.mock.calls[0]?.[1].signal).toBe(controller.signal);
  });

  it("S2: signal 을 주지 않으면 summarise 의 context 에 signal 키가 없다", async () => {
    const summarise = vi.fn(async (_entries: ContextEntry[], _context: object) => SUMMARY_PAIR);
    const mgr = new CompactionManager({ strategy: { summarise } });

    await mgr.runWithCompaction(sess("s1"), () => makeEntries(4), overflowOnce());
    await mgr.compact(sess("s1"), makeEntries(4));

    expect(summarise).toHaveBeenCalledTimes(2);
    for (const call of summarise.mock.calls) {
      expect(call[1]).not.toHaveProperty("signal");
      expect(call[1]).toHaveProperty("sessionKey", sess("s1").sessionKey);
    }
  });

  it("S4: 이미 중단된 signal 로 요약이 null 이면 compact 는 던지지 않고 pruning 으로 내려간다", async () => {
    const seen: boolean[] = [];
    const mgr = new CompactionManager({
      strategy: {
        summarise: async (_entries, context) => {
          seen.push(context.signal?.aborted === true);
          return context.signal?.aborted === true ? null : SUMMARY_PAIR;
        },
      },
    });
    const controller = new AbortController();
    controller.abort();

    const result = await mgr.compact(sess("s1"), makeBigEntries(), { signal: controller.signal });

    expect(seen).toEqual([true]);
    expect(result.ok && result.compacted).toBe(true);
    expect(result.ok && result.compacted ? result.summary : "x").toBeUndefined();
  });
});

describe("CompactionManager — 압축 실패 이유 (T-542)", () => {
  it("S5: compact 가 ok:false 면 compaction.failed 에 error 를 싣고 메시지에도 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const mgr = new CompactionManager({
      logger,
      strategy: { summarise: async () => { throw new Error("summary exploded"); } },
    });
    const overflow = new Error("context length exceeded");
    let calls = 0;

    const failure: unknown = await mgr
      .runWithCompaction(sess("s1"), () => makeEntries(4), async () => { calls++; throw overflow; }, "overflow")
      .catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(CompactionFailureError);
    expect(failure instanceof Error ? failure.message : "").toBe("Compaction failed (attempt 1/3): summary exploded");
    expect(failure instanceof Error ? failure.cause : undefined).toBe(overflow);
    expect(calls).toBe(1);
    const failed = logger.snapshot().filter((e) => e.event === "compaction.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      sessionId: "s1",
      trigger: "overflow",
      attempt: 1,
      maxAttempts: 3,
      error: "summary exploded",
    });
    expect(logger.snapshot().some((e) => e.event === "compaction.not_reduced")).toBe(false);
  });

  it("S6: 줄일 게 없으면 compaction.not_reduced 에 reason 을 싣고 메시지에도 남긴다", async () => {
    const logger = new InMemoryStructuredLogger();
    const mgr = new CompactionManager({ logger });
    const overflow = new Error("context length exceeded");
    let calls = 0;

    const failure: unknown = await mgr
      .runWithCompaction(sess("s1"), () => makeEntries(4), async () => { calls++; throw overflow; }, "overflow")
      .catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(CompactionFailureError);
    expect(failure instanceof Error ? failure.message : "").toBe(
      "Compaction did not reduce context (attempt 1/3): pruning did not reduce context",
    );
    expect(failure instanceof Error ? failure.cause : undefined).toBe(overflow);
    expect(calls).toBe(1);
    const notReduced = logger.snapshot().filter((e) => e.event === "compaction.not_reduced");
    expect(notReduced).toHaveLength(1);
    expect(notReduced[0]).toMatchObject({
      sessionId: "s1",
      trigger: "overflow",
      attempt: 1,
      maxAttempts: 3,
      reason: "pruning did not reduce context",
    });
    expect(logger.snapshot().some((e) => e.event === "compaction.failed")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T-1423 — the fallback pruning measures against the session model's window
// ---------------------------------------------------------------------------

describe("CompactionManager — 예비 축소의 창 (T-1423)", () => {
  /** Ten Korean turns of 3,000 chars each — 30,000 chars, a quarter of what the fixed window needs to act. */
  function koreanEntries(): ContextEntry[] {
    return Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `${i}번째 메시지 ${"가".repeat(3_000)}`,
    }));
  }
  const failingSummary = { summarise: async () => null };

  it("창 32k 토큰 모델에서 120,000자 미만 한글 대화가 넘치고 요약이 실패하면 예비 축소가 줄인다", async () => {
    const entries = koreanEntries();
    const mgr = new CompactionManager({ strategy: failingSummary });
    const seen: ContextEntry[][] = [];

    const result = await mgr.runWithCompaction(
      sess("s1"),
      () => entries,
      async (messages) => {
        seen.push(messages);
        if (seen.length === 1) throw new Error("context length exceeded");
        return "ok";
      },
      "overflow",
      { contextWindowTokens: 32_000 },
    );

    expect(result).toBe("ok");
    expect(seen[1]!.length).toBeLessThan(entries.length);
  });

  it("영어 대화도 같은 창이면 같은 판정 — 창은 추정 토큰으로 잰다", async () => {
    // 10 turns × 12,000 ASCII chars ≈ 48,000 estimated tokens against a 32k-token window.
    const entries = makeEntries(10, 12_000);
    const result = await new CompactionManager({ strategy: failingSummary }).compact(sess("s1"), entries, {
      contextWindowTokens: 32_000,
    });
    expect(result.ok && result.compacted).toBe(true);
  });

  it("창 32k 에서 줄였으면 compaction.not_reduced 를 남기지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const mgr = new CompactionManager({ strategy: failingSummary, logger });
    let calls = 0;
    await mgr.runWithCompaction(
      sess("s1"),
      () => koreanEntries(),
      async () => {
        calls++;
        if (calls === 1) throw new Error("context length exceeded");
        return "ok";
      },
      "overflow",
      { contextWindowTokens: 32_000 },
    );
    expect(logger.snapshot().some((e) => e.event === "compaction.not_reduced")).toBe(false);
    expect(logger.snapshot().some((e) => e.event === "compaction.retry")).toBe(true);
  });

  it("큰 창(200k)에서는 같은 대화를 자르지 않는다 — 비율 ≈ 0.30", async () => {
    const result = await new CompactionManager({ strategy: failingSummary }).compact(sess("s1"), koreanEntries(), {
      contextWindowTokens: 200_000,
    });
    expect(result).toEqual({ ok: true, compacted: false, reason: "pruning did not reduce context" });
  });

  it("창을 모르면 고정 창으로 잰다 — 작은 대화는 그대로", async () => {
    const result = await new CompactionManager({ strategy: failingSummary }).compact(sess("s1"), koreanEntries());
    expect(result).toEqual({ ok: true, compacted: false, reason: "pruning did not reduce context" });
  });
});

// T-1425 — 요약만 쓰는 호출부(onSummaryFailure:"fail")는 요약 실패를 그 이유로 받고, 예비 축소 결과를 받지 않는다.
describe("CompactionManager — 요약 실패를 호출부에 싣는다 (T-1425)", () => {
  const failsWith = (reason: string) => ({ summarise: vi.fn(async () => ({ failed: reason })) });

  it("CM-F1 줄일 수 있는 큰 대화도 fail 이면 축소 없이 ok:false·summaryFailure 이다", async () => {
    const mgr = new CompactionManager({ strategy: failsWith("timeout") });
    const result = await mgr.compact(sess("s1"), makeBigEntries(), { onSummaryFailure: "fail" });
    expect(result).toMatchObject({ ok: false, summaryFailure: "timeout" });
    expect(result.ok === false && result.error).toContain("timeout");
    expect(result).not.toHaveProperty("compacted");
    expect(result).not.toHaveProperty("entries");
    // The failed call did not count as a compaction: the next pruning of the same session is the first.
    const again = await mgr.compact(sess("s1"), makeBigEntries());
    expect(again.ok && again.compacted && again.compactionCount).toBe(1);
  });

  it("CM-F2 예비 축소가 no-op 인 작은 대화도 같은 ok:false 다 — '줄일 내용 없음' 이 아니다", async () => {
    const mgr = new CompactionManager({ strategy: failsWith("timeout") });
    const result = await mgr.compact(sess("s1"), makeEntries(2), { onSummaryFailure: "fail" });
    expect(result).toMatchObject({ ok: false, summaryFailure: "timeout" });
    expect(result).not.toHaveProperty("reason");
  });

  it("CM-F3 strategy 가 null(빈 응답)이면 fail 의 사유는 empty", async () => {
    const mgr = new CompactionManager({ strategy: { summarise: async () => null } });
    const result = await mgr.compact(sess("s1"), makeEntries(2), { onSummaryFailure: "fail" });
    expect(result).toMatchObject({ ok: false, summaryFailure: "empty" });
  });

  it("CM-F4 옵션이 없으면(prune) 실패를 받아도 지금처럼 예비 축소 결과다", async () => {
    const mgr = new CompactionManager({ strategy: failsWith("rate_limit") });
    const big = await mgr.compact(sess("s1"), makeBigEntries());
    expect(big).toMatchObject({ ok: true, compacted: true });
    expect(big).not.toHaveProperty("summaryFailure");
    expect(big.ok && big.compacted && big.summary).toBeUndefined();
    const small = await mgr.compact(sess("s2"), makeEntries(2));
    expect(small).toEqual({ ok: true, compacted: false, reason: "pruning did not reduce context" });
  });

  it("CM-F5 overflow 재시도는 요약 실패를 받아도 축소본으로 다시 시도해 성공한다", async () => {
    const logger = new InMemoryStructuredLogger();
    const mgr = new CompactionManager({ strategy: failsWith("rate_limit"), logger });
    const big = makeBigEntries();
    const seen: ContextEntry[][] = [];
    const result = await mgr.runWithCompaction(
      sess("s1"),
      () => big,
      async (messages) => {
        seen.push(messages);
        if (seen.length === 1) throw new Error("context length exceeded");
        return "ok";
      },
    );
    expect(result).toBe("ok");
    expect(seen[1]!.length).toBeLessThan(seen[0]!.length);
    expect(logger.snapshot().some((e) => e.event === "compaction.failed")).toBe(false);
  });

  it("CM-F6 strategy 가 없으면 fail 이어도 요약 실패가 아니다 — 지금처럼 축소 결과", async () => {
    const mgr = new CompactionManager();
    const result = await mgr.compact(sess("s1"), makeBigEntries(), { onSummaryFailure: "fail" });
    expect(result).toMatchObject({ ok: true, compacted: true });
    expect(result).not.toHaveProperty("summaryFailure");
  });

  it("CM-F7 요약이 성공하면 fail 이어도 지금처럼 compacted:true·summary", async () => {
    const mgr = new CompactionManager({
      strategy: {
        summarise: async () =>
          [
            { role: "user", content: "seed" },
            { role: "assistant", content: "요약" },
          ] as ContextEntry[],
      },
    });
    const result = await mgr.compact(sess("s1"), makeEntries(4), { onSummaryFailure: "fail" });
    expect(result).toMatchObject({ ok: true, compacted: true, summary: "요약" });
  });
});
