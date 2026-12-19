/**
 * `contracts`·`core` 의 순수 함수는 언어를 인자로 받는다 — 문구만 바뀌고 수치·순서·판정은 그대로다.
 *
 * 한국어 출력의 글자는 각 모듈의 기존 테스트가 지킨다. 여기는 영어 쪽과,
 * 두 언어 사이에서 달라지면 안 되는 것을 본다.
 */
import { describe, expect, it } from "vitest";
import { formatGrantList, type ListedPathGrant } from "../../src/contracts/security/path-grants.js";
import { buildContextBreakdown, type ContextSectionId } from "../../src/core/observability/context-breakdown.js";
import { observabilityText } from "../../src/core/observability/observability-text.js";
import { defaultTone, trimSeed } from "../../src/core/projects/project-seed-text.js";
import { SESSION_CONTEXT_BUDGET_CHARS, setSessionContextEntry } from "../../src/core/projects/session-context.js";
import { createInitialState, reduce, validateStep, type WizardState } from "../../src/core/setup/wizard-machine.js";
import type { Locale } from "../../src/contracts/config/locale.js";
import { HANGUL } from "../helpers/copy-leaves.js";
import { telegramSetupDescriptor } from "../../src/adapters/channels/telegram/setup-descriptor.js";

describe("/grants 목록", () => {
  const grants: ListedPathGrant[] = [
    { n: 1, scope: "persistent", mode: "write", path: "/outside/한글 폴더/a b", applied: true },
    { n: 2, scope: "persistent", mode: "read", path: "/outside/reports", applied: true },
    { n: 3, scope: "session", mode: "read", path: "/tmp/세션 전용", applied: true },
    { n: 4, scope: "session", mode: "write", path: "/tmp/x", applied: true },
  ];

  it("PM-13 목록은 언어와 무관하게 같은 승인을 전부 보여 준다 (T-09)", () => {
    const ko = formatGrantList(grants, "ko").split("\n");
    const en = formatGrantList(grants, "en").split("\n");
    expect(en).toHaveLength(ko.length);
    expect(ko).toHaveLength(grants.length + 1);
    // 경로는 번역되지 않고, 번호와 순서(영구 먼저, 그다음 세션)가 같다.
    for (const [i, grant] of grants.entries()) {
      for (const line of [ko[i + 1]!, en[i + 1]!]) {
        expect(line.startsWith(`${String(grant.n)}. [`)).toBe(true);
        expect(line.endsWith(`] ${grant.path}`)).toBe(true);
      }
    }
    expect(en.slice(1).map((l) => l.slice(l.indexOf("["), l.indexOf("]") + 1))).toEqual([
      "[always·write]", "[always·read]", "[session·read]", "[session·write]",
    ]);
    expect(ko.slice(1).map((l) => l.slice(l.indexOf("["), l.indexOf("]") + 1))).toEqual([
      "[영구·쓰기]", "[영구·읽기]", "[세션·읽기]", "[세션·쓰기]",
    ]);
  });

  it("T-08 영어 목록에는 경로 말고 한글이 없고, 빈 목록 안내가 있다", () => {
    const ascii = grants.map((g, i) => ({ ...g, path: `/outside/p${String(i)}` }));
    expect(HANGUL.test(formatGrantList(ascii, "en"))).toBe(false);
    expect(formatGrantList(ascii, "en")).toContain("/grants revoke <number>");
    expect(formatGrantList([], "en")).toBe("No approvals are granted for this project or session.");
    expect(formatGrantList([], "en").split("\n")).toHaveLength(formatGrantList([], "ko").split("\n").length);
  });
});

describe("/usage 문구 (T-06)", () => {
  const digits = (s: string) => s.match(/[\d,]+/g) ?? [];

  it("내역 문구는 두 언어에서 같은 숫자를 같은 순서로 담고 영어에 한글이 없다", () => {
    const ko = observabilityText("ko").usage;
    const en = observabilityText("en").usage;
    expect(digits(en.detail("1,234,568", "90", "1", "6"))).toEqual(digits(ko.detail("1,234,568", "90", "1", "6")));
    expect(en.detail("1,234,568", "90", "1", "6")).toBe("in 1,234,568 · out 90 · cache read 1 · cache write 6");
    expect(HANGUL.test([en.none, en.title, en.total, en.detail("1", "2", "3", "4")].join("\n"))).toBe(false);
    expect(en.none).toBe("No usage recorded yet.");
  });

  it("T230-C5 프로젝트 표 제목은 두 언어 모두 프로젝트 이름을 담고 영어에 한글이 없다", () => {
    expect(observabilityText("ko").usage.projectTitle("alpha")).toBe("프로젝트 alpha 토큰 사용량 (실측)");
    const en = observabilityText("en").usage.projectTitle("alpha");
    expect(en).toBe("Token usage for project alpha (measured)");
    expect(HANGUL.test(en)).toBe(false);
  });
});

describe("/usage 컨텍스트 챕터 행 (T-07)", () => {
  const input = {
    texts: { runtimePrompt: "r".repeat(400), skillsPrompt: "s".repeat(80), projectMd: "p".repeat(40), dailyLogs: "d".repeat(120) },
    tokens: { tools: 55, history: 21 },
    windowTokens: 1000,
  };

  it("행 수·순서·수치는 같고 이름만 언어를 따른다", () => {
    const ko = buildContextBreakdown({ ...input, locale: "ko" });
    const en = buildContextBreakdown({ ...input, locale: "en" });
    const strip = (b: typeof ko) => ({ ...b, sections: b.sections.map(({ label: _label, ...rest }) => rest) });
    expect(strip(en)).toEqual(strip(ko));
    expect(en.sections.map((s) => s.id)).toEqual(["runtimePrompt", "skillsPrompt", "projectMd", "dailyLogs", "tools", "history"]);
    expect(en.sections.filter((s) => HANGUL.test(s.label))).toEqual([]);
    expect(en.sections.every((s) => s.label !== "")).toBe(true);
  });

  it("파일 이름인 행은 두 언어가 같은 글자다", () => {
    const all = Object.fromEntries(
      (["projectMd", "structureMd", "memoryMd", "todoMd"] satisfies ContextSectionId[]).map((id) => [id, "x".repeat(40)]),
    );
    const names = (locale: Locale) => buildContextBreakdown({ texts: all, locale }).sections.map((s) => s.label);
    expect(names("en")).toEqual(names("ko"));
    expect(names("en")).toEqual(["PROJECT.md", "STRUCTURE.md", "memory.md", "todo.md"]);
  });
});

describe("새 프로젝트 시드 (T-162)", () => {
  it("말투 기본값은 두 언어 모두 있고, 영어에는 한글이 없으며 언어 이름을 담지 않는다", () => {
    expect(defaultTone("ko").trim()).not.toBe("");
    expect(defaultTone("en").trim()).not.toBe("");
    expect(HANGUL.test(defaultTone("en"))).toBe(false);
    for (const locale of ["ko", "en"] as const) {
      expect(defaultTone(locale)).not.toMatch(/korean|english|한국어|영어/i);
    }
  });

  it("사용자가 쓴 설명은 어느 언어 설정에서도 글자 그대로(양끝 공백만 뺀다), 빈 값은 없음", () => {
    expect(trimSeed("  블로그 글쓰기  ")).toBe("블로그 글쓰기");
    expect(trimSeed("   ")).toBeUndefined();
    expect(trimSeed(undefined)).toBeUndefined();
  });
});

describe("위자드 입력 검증 (T-15·T-16)", () => {
  /** 단계마다 막히는 상태와 통과하는 상태. */
  const cases = (language: Locale): Array<[string, WizardState, boolean]> => {
    const base = createInitialState(telegramSetupDescriptor.displayName, undefined, undefined, language);
    const anthropic = reduce(base, { type: "toggle_provider", provider: "anthropic" });
    const keyed = reduce(anthropic, { type: "set_api_key", provider: "anthropic", key: "sk-x" });
    return [
      ["프로바이더 없음", { ...base, step: "provider" }, true],
      ["프로바이더 있음", { ...anthropic, step: "provider" }, false],
      ["키 비어 있음", { ...anthropic, step: "apikey", apiKeyIndex: 0 }, true],
      ["키 공백뿐", { ...reduce(anthropic, { type: "set_api_key", provider: "anthropic", key: "   " }), step: "apikey", apiKeyIndex: 0 }, true],
      ["키 있음", { ...keyed, step: "apikey", apiKeyIndex: 0 }, false],
      ["모델 없음", { ...keyed, step: "model", defaultModel: "" }, true],
      ["모델 있음", { ...keyed, step: "model", defaultModel: "claude-x" }, false],
      ["도구 단계", { ...keyed, step: "tools" }, false],
      ["Telegram 켰는데 토큰 없음", { ...keyed, step: "channel", channel: { ...keyed.channel, enabled: true, token: " " } }, true],
      ["Telegram 토큰 있음", { ...keyed, step: "channel", channel: { ...keyed.channel, enabled: true, token: "1:a" } }, false],
      ["Telegram 끔", { ...keyed, step: "channel" }, false],
      ["확인 단계", { ...keyed, step: "review" }, false],
    ];
  };

  it("막힘·통과는 언어와 무관하고, 문구만 그 언어다", () => {
    const ko = cases("ko");
    const en = cases("en");
    for (const [i, [name, state, blocked]] of ko.entries()) {
      const koError = validateStep(state);
      const enError = validateStep(en[i]![1]);
      expect(koError !== null, name).toBe(blocked);
      expect(enError !== null, name).toBe(blocked);
      if (blocked) {
        expect(HANGUL.test(koError ?? ""), name).toBe(true);
        expect(HANGUL.test(enError ?? ""), name).toBe(false);
        expect(enError).not.toBe("");
      }
    }
  });

  it("한국어 문구는 옮기기 전 그대로다", () => {
    const messages = cases("ko").map(([, state]) => validateStep(state)).filter((m) => m !== null);
    expect([...new Set(messages)]).toEqual([
      "최소 하나의 AI 프로바이더를 선택하세요.",
      "API 키를 입력하세요.",
      "모델을 선택하세요.",
      "Telegram Bot Token을 입력하세요.",
    ]);
  });
});

describe("세션 컨텍스트 설정 실패 (T-17)", () => {
  it("실패는 문장 없이 사유와 그 사유의 값만 돌려준다", () => {
    expect(setSessionContextEntry([], "!!!", "v")).toEqual({ ok: false, reason: "invalid_key", maxKeyLength: 40 });
    expect(setSessionContextEntry([], "k", " ")).toEqual({ ok: false, reason: "empty_value" });
    // budget_exceeded carries the budget and the size — see the boundary case below.
  });

  it("경계 — 예산과 같으면 통과, 한 글자 넘으면 거부", () => {
    // 크기는 키와 값의 글자 수를 더한 것이다(키 1 + 값).
    expect(setSessionContextEntry([], "k", "x".repeat(SESSION_CONTEXT_BUDGET_CHARS - 1)).ok).toBe(true);
    expect(setSessionContextEntry([], "k", "x".repeat(SESSION_CONTEXT_BUDGET_CHARS))).toEqual({
      ok: false,
      reason: "budget_exceeded",
      budgetChars: SESSION_CONTEXT_BUDGET_CHARS,
      size: SESSION_CONTEXT_BUDGET_CHARS + 1,
    });
    expect(setSessionContextEntry([], "k".repeat(40), "v").ok).toBe(true);
    expect(setSessionContextEntry([], "k".repeat(41), "v")).toMatchObject({ ok: false, reason: "invalid_key" });
  });
});
