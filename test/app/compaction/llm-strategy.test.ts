import { describe, it, expect, vi } from "vitest";
import { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import { createLlmCompactionStrategy } from "../../../src/app/compaction/llm-strategy.js";
import { COMPACTION_SEED_USER_TEXT } from "../../../src/core/compaction/compaction-seed.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { ContextEntry } from "../../../src/core/compaction/types.js";
import fs from "node:fs";
import { realPrompts } from "../../helpers/prompt-templates.js";
import { makeLogger } from "../../helpers/logger.js";
import type { AwakeTimer } from "../../../src/platform/clock/wake-signal.js";
import { normalizeStoreSessionKey, storeSessionKey } from "../../../src/core/routing/session-key.js";

const OLD_LANGUAGE_LINE = "Write the summary in the language the conversation is written in.";
const NEW_LANGUAGE_LINE = "Write the summary in Korean, whatever language the conversation uses.";
const KEY = { sessionKey: normalizeStoreSessionKey("project:demo:main") };

function makeStrategy(assistantText: string | undefined = "요약본", languageFor: (sessionKey: string) => string = () => "Korean") {
  const inputs: AttemptInput[] = [];
  const strategy = createLlmCompactionStrategy({
    executor: (input: AttemptInput): AttemptOutput => {
      inputs.push(input);
      return { assistantText };
    },
    provider: "claudecode",
    model: "cc-claude-sonnet-5",
    prompt: realPrompts().compaction,
    languageFor,
  });
  return { strategy, inputs };
}

const ENTRIES: ContextEntry[] = [
  { role: "user", content: "안녕" },
  { role: "assistant", content: "응 안녕" },
];

describe("createLlmCompactionStrategy", () => {
  /**
   * 회귀 고정 (TC-4): 빈 레지스트리만으로는 "도구를 쓰지 않겠다"는 의도가 provider에
   * 전달되지 않는다 — claudecode는 도구 배관이 레지스트리가 아니라 MCP라 그 신호를
   * 읽지 않고, 세션 레지스트리에 없는 요약 호출 키로 MCP 접속을 시도하다 run 자체가 중단됐다.
   */
  it("도구 없이 실행하라는 의도를 계약으로 선언한다", async () => {
    const { strategy, inputs } = makeStrategy();

    await strategy.summarise(ENTRIES, KEY);

    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.toolsDisabled).toBe(true);
  });

  /**
   * T11 — 격리는 executor(claudecode)가 책임진다: 이 호출부는 `workingDir`를 넘기지 않고 `toolsDisabled`로
   * 의도만 선언한다. 여기서 `workingDir`를 넘기기 시작하면 executor의 빈 폴더 격리가 우회된다(2026-10-12 F-1).
   */
  it("T11 workingDir를 넘기지 않는다 — 단발 호출의 cwd 격리는 executor 몫", async () => {
    const { strategy, inputs } = makeStrategy();

    await strategy.summarise(ENTRIES, KEY);

    expect(inputs[0]?.workingDir).toBeUndefined();
    expect(inputs[0]?.toolsDisabled).toBe(true);
  });

  it("X2 요약 지시문은 영어이고, 요약은 정해진 결과물 언어로 쓰라고 말한다", async () => {
    const { strategy, inputs } = makeStrategy();

    await strategy.summarise(ENTRIES, KEY);

    const prompt = inputs[0]?.turn ?? "";
    expect(prompt.length).toBeGreaterThan(100);
    expect(prompt).not.toMatch(/[가-힣]/);
    expect(prompt).toContain(NEW_LANGUAGE_LINE);
    expect(prompt).not.toContain(OLD_LANGUAGE_LINE);
    // 네 항목(한 일·하는 일·파일·다음 일)이 남아 있다.
    for (const item of ["1. ", "2. ", "3. ", "4. "]) expect(prompt).toContain(item);
  });

  it("T-1924 요약의 재료를 대화로 한정한다 — 항목 3은 대화가 말한 위치, 자기 작업 폴더·환경은 빼라는 줄, 머리 주석은 보내지 않는다", async () => {
    const { strategy, inputs } = makeStrategy();

    await strategy.summarise(ENTRIES, KEY);

    const prompt = inputs[0]?.turn ?? "";
    expect(prompt).toContain("3. The files and locations the conversation names");
    expect(prompt).toContain("Take everything from the conversation itself, not from your own working directory or environment.");
    expect(prompt).not.toContain("The files and locations involved");
    expect(prompt).not.toContain("T-1924");
    expect(prompt).not.toContain("cli-work");
    expect(prompt).not.toContain("{{");
    expect(prompt.split("Korean").length - 1).toBe(1);
  });

  it("T-1938 2번 항목은 열린 일이 없을 때 적을 것(마지막 주제)을 말한다 — 없으면 모델이 요약 요청을 하던 일로 적는다", async () => {
    const { strategy, inputs } = makeStrategy();

    await strategy.summarise(ENTRIES, KEY);

    const prompt = inputs[0]?.turn ?? "";
    const secondItems = prompt.split("\n").filter((line) => line.startsWith("2. "));
    expect(secondItems).toEqual(["2. What we are doing now; if nothing is open, the last topic we covered"]);
    // 머리 주석(이유·측정)은 보내지 않는다.
    expect(prompt).not.toContain("T-1938");
    expect(prompt).not.toContain("Measured");
  });

  it("B-3 prompts/compaction-summary.md 로 보낸 지시문은 골든과 언어 줄만 다르다", async () => {
    const { strategy, inputs } = makeStrategy();

    await strategy.summarise(ENTRIES, KEY);

    const golden = fs.readFileSync(new URL("../../fixtures/prompts/compaction-summary.golden.txt", import.meta.url), "utf-8");
    const message = inputs[0]?.turn ?? "";
    expect(message).toContain(NEW_LANGUAGE_LINE);
    expect(message.replace(NEW_LANGUAGE_LINE, OLD_LANGUAGE_LINE)).toBe(golden);
  });

  it("요약을 user 시드 줄 + assistant 요약의 쌍으로 반환한다", async () => {
    const { strategy } = makeStrategy("압축된 요약");

    const out = await strategy.summarise(ENTRIES, KEY);

    expect(out).toEqual([
      { role: "user", content: COMPACTION_SEED_USER_TEXT },
      { role: "assistant", content: "압축된 요약" },
    ]);
  });

  it("overflow 재시도의 두 번째 시도는 user 줄로 시작하고 둘째 줄이 assistant 요약이다", async () => {
    const { strategy } = makeStrategy("압축된 요약");
    const mgr = new CompactionManager({ strategy });
    const seen: ContextEntry[][] = [];

    await mgr.runWithCompaction(
      { sessionId: "s1", sessionKey: KEY.sessionKey },
      () => ENTRIES,
      async (messages) => {
        seen.push(messages);
        if (seen.length === 1) throw new Error("context length exceeded");
        return "ok";
      },
    );

    expect(seen[1]![0]).toEqual({ role: "user", content: COMPACTION_SEED_USER_TEXT });
    expect(seen[1]![1]).toEqual({ role: "assistant", content: "압축된 요약" });
  });

  it("compact() 의 summary 는 쌍이어도 assistant 텍스트만이고 entriesRemoved 는 쌍 기준이다", async () => {
    const { strategy } = makeStrategy("압축된 요약");
    const mgr = new CompactionManager({ strategy });
    const entries: ContextEntry[] = [...ENTRIES, ...ENTRIES, ...ENTRIES];

    const result = await mgr.compact({ sessionId: "s1", sessionKey: KEY.sessionKey }, entries);

    expect(result.ok && result.compacted && result.summary).toBe("압축된 요약");
    expect(result.ok && result.compacted && result.entriesRemoved).toBe(entries.length - 2);
  });

  it("빈 응답이면 null을 반환해 pruning 폴백에 넘긴다", async () => {
    const { strategy } = makeStrategy("   ");

    expect(await strategy.summarise(ENTRIES, KEY)).toBeNull();
  });

  it("엔트리가 없으면 executor를 호출하지 않는다", async () => {
    const { strategy, inputs } = makeStrategy();

    expect(await strategy.summarise([], KEY)).toBeNull();
    expect(inputs).toHaveLength(0);
  });

  it("LS-K1 languageFor 를 그 세션 키로 한 번 부르고, 돌려받은 언어를 지시문에 넣는다", async () => {
    const asked: string[] = [];
    const { strategy, inputs } = makeStrategy("요약", (sessionKey) => {
      asked.push(sessionKey);
      return "MARKER-LANGUAGE";
    });

    await strategy.summarise(ENTRIES, { sessionKey: normalizeStoreSessionKey("project:s1:main") });

    expect(asked).toEqual(["project:s1:main"]);
    expect(inputs[0]?.turn).toContain("Write the summary in MARKER-LANGUAGE, whatever language the conversation uses.");
  });
});

// T-092 — 요약 호출이 단발 호출 도우미로 옮겨져 실패 종류를 남기고 호출부 신호를 받는다 (design §3 D5·D7).
describe("createLlmCompactionStrategy — 실패와 신호 (T-092)", () => {
  function withExecutor(executor: (input: AttemptInput) => AttemptOutput | Promise<AttemptOutput>) {
    const logger = makeLogger();
    const strategy = createLlmCompactionStrategy({
      executor,
      provider: "claudecode",
      model: "cc-claude-sonnet-5",
      prompt: realPrompts().compaction,
      languageFor: () => "Korean",
      logger,
    });
    return { strategy, logger };
  }

  it("LS-F1 실행기 오류는 그 오류 종류를 실패 사유로 돌려주고 summarise_failed 에 사유와 오류 이름만 남는다", async () => {
    const { strategy, logger } = withExecutor(async () => {
      throw new TypeError("provider echoed 응 안녕");
    });
    expect(await strategy.summarise(ENTRIES, KEY)).toEqual({ failed: "unknown" });
    expect(logger.warn.mock.calls).toEqual([["compaction.summarise_failed", { provider: "claudecode", model: "cc-claude-sonnet-5", reason: "error", error: "TypeError", errorKind: "unknown" }]]);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("응 안녕");
  });

  it("LS-F2 신호를 무시하는 실행기는 60초에 끊겨 실패 사유 timeout", async () => {
    vi.useFakeTimers();
    try {
      const { strategy, logger } = withExecutor(() => new Promise<AttemptOutput>(() => undefined));
      const pending = strategy.summarise(ENTRIES, KEY);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toEqual({ failed: "timeout" });
      expect(logger.warn.mock.calls).toEqual([["compaction.summarise_failed", { provider: "claudecode", model: "cc-claude-sonnet-5", reason: "timeout" }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("P5 (T-1515) 요약 호출의 제한시간은 주입한 타이머로 60초를 재고, 그 타이머가 차면 실패 사유 timeout", async () => {
    const armed: Array<{ ms: number; fire: () => void }> = [];
    const timer: AwakeTimer = { awakeTimeout: (ms, fire) => (armed.push({ ms, fire }), () => undefined) };
    const strategy = createLlmCompactionStrategy({
      executor: () => new Promise<AttemptOutput>(() => undefined),
      provider: "claudecode",
      model: "cc-claude-sonnet-5",
      prompt: realPrompts().compaction,
      languageFor: () => "Korean",
      timer,
    });
    const pending = strategy.summarise(ENTRIES, KEY);
    for (let i = 0; i < 50 && armed.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(armed.map((a) => a.ms)).toEqual([60_000]);
    armed[0]!.fire();
    expect(await pending).toEqual({ failed: "timeout" });
  });

  it("LS-F3 호출부 신호가 끊기면 실행기가 받은 신호도 끊기고 실패 사유는 aborted", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const { strategy, logger } = withExecutor((input) => {
      seen = input.abortSignal;
      queueMicrotask(() => controller.abort());
      return new Promise<AttemptOutput>(() => undefined);
    });
    expect(await strategy.summarise(ENTRIES, { ...KEY, signal: controller.signal })).toEqual({ failed: "aborted" });
    expect(seen?.aborted).toBe(true);
    expect(logger.warn.mock.calls).toEqual([["compaction.summarise_failed", { provider: "claudecode", model: "cc-claude-sonnet-5", reason: "aborted" }]]);
  });

  it("빈 응답은 로그 없이 null 이다 — 실패가 아니라 가지치기로 넘기는 것", async () => {
    const { strategy, logger } = withExecutor(() => ({ assistantText: "  " }));
    expect(await strategy.summarise(ENTRIES, KEY)).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("createLlmCompactionStrategy — 비용 귀속 (T-227 D1)", () => {
  const alphaChat = normalizeStoreSessionKey("project:alpha:telegram:dm:1");
  const alphaCli = normalizeStoreSessionKey("project:alpha:cli");
  const betaChat = normalizeStoreSessionKey("project:beta:cli");
  const ALPHA_COMPACTION = storeSessionKey({ projectId: "alpha", rest: "compaction" });

  it("T227-C1 요약 호출 키는 압축하는 대화의 프로젝트 키이고, 세션 id 도 같은 키다", async () => {
    const { strategy, inputs } = makeStrategy();
    await strategy.summarise(ENTRIES, { sessionKey: alphaChat });
    expect(inputs[0]!.sessionKey).toBe(ALPHA_COMPACTION);
    expect(inputs[0]!.sessionId).toBe(ALPHA_COMPACTION);
  });

  it("T227-C2 다른 프로젝트의 대화면 그 프로젝트의 키다", async () => {
    const { strategy, inputs } = makeStrategy();
    await strategy.summarise(ENTRIES, { sessionKey: betaChat });
    expect(inputs[0]!.sessionKey).toBe(storeSessionKey({ projectId: "beta", rest: "compaction" }));
  });

  it("T227-C3 대화 키를 그대로 쓰지 않는다 — 요약은 그 대화의 한 턴이 아니다", async () => {
    const { strategy, inputs } = makeStrategy();
    await strategy.summarise(ENTRIES, { sessionKey: alphaChat });
    expect(inputs[0]!.sessionKey).not.toBe(alphaChat);
    expect(inputs[0]!.sessionId).not.toBe(alphaChat);
  });

  it("T227-C4 같은 프로젝트의 두 대화가 동시에 압축해도 키는 같고 결과는 섞이지 않는다", async () => {
    const inputs: AttemptInput[] = [];
    const strategy = createLlmCompactionStrategy({
      executor: async (input: AttemptInput): Promise<AttemptOutput> => {
        inputs.push(input);
        const mark = input.history?.[0]?.content ?? "";
        // A 가 늦게 끝나게 해 응답 순서를 엇갈린다.
        await new Promise((resolve) => setTimeout(resolve, mark === "A-대화" ? 20 : 0));
        return { assistantText: `요약:${mark}` };
      },
      provider: "claudecode",
      model: "cc-claude-sonnet-5",
      prompt: realPrompts().compaction,
      languageFor: () => "Korean",
    });
    const [a, b] = await Promise.all([
      strategy.summarise([{ role: "user", content: "A-대화" }], { sessionKey: alphaChat }),
      strategy.summarise([{ role: "user", content: "B-대화" }], { sessionKey: alphaCli }),
    ]);
    expect(inputs.map((i) => i.sessionKey)).toEqual([ALPHA_COMPACTION, ALPHA_COMPACTION]);
    expect(inputs.map((i) => i.history?.[0]?.content).sort()).toEqual(["A-대화", "B-대화"]);
    expect(JSON.stringify(a)).toContain("요약:A-대화");
    expect(JSON.stringify(a)).not.toContain("B-대화");
    expect(JSON.stringify(b)).toContain("요약:B-대화");
    expect(JSON.stringify(b)).not.toContain("A-대화");
  });

  it("T-1218 LS-F4 출력 한도에서 잘린 요약은 실패(output-limit)로 버려 기록을 대체하지 않는다", async () => {
    const logger = makeLogger();
    const strategy = createLlmCompactionStrategy({
      executor: (): AttemptOutput => ({ assistantText: "요약 중간에서", cutOff: "output-limit" }),
      provider: "claudecode",
      model: "m",
      prompt: realPrompts().compaction,
      languageFor: () => "Korean",
      logger,
    });

    expect(await strategy.summarise(ENTRIES, KEY)).toEqual({ failed: "output-limit" });
    expect(logger.warn).toHaveBeenCalledWith("compaction.summarise_failed", { provider: "claudecode", model: "m", reason: "cut", why: "output-limit" });
  });
});
