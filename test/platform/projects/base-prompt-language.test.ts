/**
 * 영어 한 벌이 된 기본 지시문과 응답 언어 줄 (2026-10-13, design §5 의 B 케이스).
 *
 * 지시문이 영어 한 벌이 되면 답변 언어를 정하는 것은 `language` 구획의 한 줄뿐이다. 그 줄이 빠진 세션은 한국어 사용자에게
 * 영어로 답한다 — 그래서 모든 조합에서 그 줄을 센다. 번역에서 규칙이 빠졌는지는 글자로 다 볼 수 없어, 볼 수 있는 것
 * (구획의 모양과 파일·폴더 이름 같은 불변 토큰)만 `origin/main` 의 한국어 원문에서 뜬 기준과 대조한다.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Locale } from "../../../src/contracts/config/locale.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import {
  parseBasePrompt,
  renderAfterToolsLanguageLine,
  renderBasePrompt,
  renderConversationLine,
  type BasePromptTemplate,
} from "../../../src/core/projects/base-prompt.js";
import { composeSessionSystemContext } from "../../../src/app/projects/session-system-context.js";
import { expandSharedCopy } from "../../../src/contracts/model-copy/catalog.js";
import { loadPromptTemplates } from "../../../src/platform/prompts/loader.js";
import { PROMPT_FILE_NAMES } from "../../helpers/prompt-file-names.js";

const PROMPTS_DIR = fileURLToPath(new URL("../../../prompts", import.meta.url));
// The file as the loader parses it: `{{shared:x}}` fragments expanded first (T-125).
const RAW = expandSharedCopy(fs.readFileSync(path.join(PROMPTS_DIR, PROMPT_FILE_NAMES.base), "utf-8"));
const HANGUL = /[가-힣]/;
const DAILY = { name: "daily", dir: "/Users/u/.sponge/projects/daily" };
const LANGUAGE_NAME: Record<Locale, string> = { ko: "Korean", en: "English" };

const SECTION_KEYS = [
  "identity",
  "language",
  "languageAfterTools",
  "projectLine",
  "workspace",
  "shared",
  "guide",
  "attitude",
  "conversationOwner",
  "conversationOwnerGuide",
  "conversationScheduled",
  "conversationThirdParty",
  "conversationNoTables",
  "today",
  "model",
] as const;

/** 파일을 표지 줄로 나눈 원문 — 구획 이름 → 본문 줄. */
function rawSections(text: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of text.split("\n")) {
    const marker = /^<!--\s*section:\s*(.+?)\s*-->\s*$/.exec(line);
    if (marker) {
      current = [];
      sections.set(marker[1]!, current);
    } else current?.push(line);
  }
  return sections;
}

const real = (): BasePromptTemplate => loadPromptTemplates(PROMPTS_DIR).base;
const languageLine = (locale: Locale): string => real().language.replace("{{responseLanguage}}", LANGUAGE_NAME[locale]);
const count = (text: string, needle: string): number => text.split(needle).length - 1;

describe("prompts/base-prompt.md — 영어 한 벌", () => {
  it("B1 파싱되고, 구획 표지는 코드 키 열다섯 개와 글자까지 같으며, 한글이 한 글자도 없다", () => {
    expect(parseBasePrompt(RAW).ok).toBe(true);
    expect([...rawSections(RAW).keys()].sort()).toEqual([...SECTION_KEYS].sort());
    expect(RAW.split("\n").filter((line) => HANGUL.test(line))).toEqual([]);
  });

  const withSection = (key: string, body: string): string => {
    const sections = rawSections(RAW);
    sections.set(key, [body]);
    return [...sections].map(([name, lines]) => `<!-- section: ${name} -->\n${lines.join("\n")}`).join("\n");
  };
  const without = (key: string): string =>
    [...rawSections(RAW)].filter(([name]) => name !== key).map(([name, lines]) => `<!-- section: ${name} -->\n${lines.join("\n")}`).join("\n");

  it.each([
    ["language 구획이 없다", () => without("language"), "language"],
    ["옛 한글 표지가 남았다", () => `${RAW}\n<!-- section: 정체성 -->\nx`, "정체성"],
    ["모르는 자리표시가 있다", () => withSection("attitude", "## Default attitude\n\n{{unknown}}"), "{{unknown}}"],
    ["응답 언어 자리표시가 language 밖 구획에 있다", () => withSection("identity", "You answer in {{responseLanguage}}."), "{{responseLanguage}}"],
  ])("B2 %s — 파싱 오류이고 무엇이 어긋났는지 짚는다", (_label, text, named) => {
    const parsed = parseBasePrompt(text());
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain(named);
  });

  it("B2 language 구획에 응답 언어 자리표시가 없는 파일은 저장소에 없다 — 그 줄이 언어를 말하지 않으면 줄이 있어도 소용없다", () => {
    expect(count(real().language, "{{responseLanguage}}")).toBe(1);
    // 구획을 통째로 지운 파일은 Gateway 를 띄우지 않는다.
    expect(parseBasePrompt(without("language")).ok).toBe(false);
  });

  it("B13 도구 결과 뒤에 되풀이하는 줄은 대꾸할 문장이 아닌 짧은 표시다 (T-2061)", () => {
    // 선호 언어 문장을 도구 결과 뒤에 그대로 실으면 haiku 가 "네, 한국어로 답하겠습니다"로 답을 시작했다(2026-12-15 실측).
    expect(real().languageAfterTools).toBe("[preferred language: {{responseLanguage}}]");
    expect(renderAfterToolsLanguageLine(real(), "ko")).toBe("[preferred language: Korean]");
    expect(renderAfterToolsLanguageLine(real(), "en")).toBe("[preferred language: English]");
    expect(parseBasePrompt(without("languageAfterTools")).ok).toBe(false);
  });

  it("B11 응답 언어 줄은 사용자의 선호 언어만 말하는 한 줄이다 — 언제 따르고 언제 벗어나는지의 조건절을 두지 않는다", () => {
    // 조건절을 붙이면 모델이 "설정상 이 언어만"으로 읽고 명시 요청을 거부했다(2026-10-15 실측). 대화 중 요청·사용자가 쓴 언어가 이 기본값보다 앞선다.
    expect(real().language).toBe("User's preferred language: {{responseLanguage}}");
    for (const word of ["unless", "until", "explicitly", "whatever", "if "]) expect(real().language, word).not.toContain(word);
  });
});

describe("응답 언어 줄은 모든 세션에 한 번, 세션 부분의 맨 끝에 들어간다 (T-1905)", () => {
  const cases = (["ko", "en"] as const).flatMap((locale) =>
    (["owner-only", "third-party"] as const).flatMap((reach) =>
      ([DAILY, undefined] as const).map((project) => ({ locale, reach, project })),
    ),
  );
  /** 본문(stable)과 세션 부분(variable)을 실제 조립 순서대로 — 세션 실행기가 하는 것과 같다. */
  const session = (locale: Locale, trust: SessionTrust, project: typeof DAILY | undefined) => {
    const body = renderBasePrompt(real(), { reach: trust.reach, project });
    const composed = composeSessionSystemContext({
      assembled: { stable: body },
      basePrompt: { template: real(), locale },
      channelType: "cli",
      channelConversationLabel: () => "Telegram",
      channelDrawsTables: () => false,
      ownerCommands: [],
      trust,
      guideOffered: false,
      contextEntries: [],
      provider: "anthropic",
      model: "claude-x",
      clock: { atMs: Date.parse("2026-12-14T03:00:00Z"), timeZone: "Asia/Seoul" },
    });
    return { body, stable: composed?.stable ?? "", variable: composed?.variable ?? "" };
  };

  it.each(cases)("B3 locale=$locale · reach=$reach · project=$project.name", ({ locale, reach, project }) => {
    const trust: SessionTrust = { reach, trust: reach === "owner-only" ? "live-owner" : "third-party" };
    const { body, stable, variable } = session(locale, trust, project);
    // 본문에는 없고, 세션 부분에 한 번 — 대화 줄 뒤, 맨 끝.
    expect(count(body, "User's preferred language:")).toBe(0);
    expect(count(stable, "User's preferred language:")).toBe(0);
    expect(count(variable, languageLine(locale))).toBe(1);
    expect(count(variable, "User's preferred language:")).toBe(1);
    expect(variable.trimEnd().endsWith(languageLine(locale))).toBe(true);
    expect(`${stable}${variable}`).not.toContain("{{");
  });

  it("B3 예약 실행 세션도 같은 본문을 받는다 — 본문의 인자는 대화 종류를 받지 않고, 대화 줄과 언어 줄은 따로 붙는다", () => {
    const scheduled: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
    for (const locale of ["ko", "en"] as const) {
      const { body, variable } = session(locale, scheduled, DAILY);
      expect(body).toBe(renderBasePrompt(real(), { reach: "owner-only", project: DAILY }));
      expect(count(variable, languageLine(locale))).toBe(1);
      expect(variable.trimEnd().endsWith(languageLine(locale))).toBe(true);
      const line = renderConversationLine(real(), { channelLabel: "CLI", drawsTables: true, ownerCommands: [], trust: scheduled });
      expect(line).toBe(real().conversation.scheduled);
      expect(line).not.toMatch(HANGUL);
    }
  });

  it("B12 예약 실행 대화 줄은 한 줄이고, 결과가 소유자에게만 간다는 문장 뒤에 그 답이 곧 배달되는 메시지라는 문장이 온다 (T-262)", () => {
    // 이 문장이 없으면 "사용자에게 메시지를 보내라"는 예약에서 모델이 보낼 도구를 찾다가 "도구가 없어 결과로 남긴다"를 덧붙였다(2026-10-30).
    const line = real().conversation.scheduled;
    expect(line).not.toContain("\n");
    const ownerOnly = line.indexOf("The result goes to the owner only.");
    const delivered = line.indexOf("Your reply in this run is itself the message delivered to the owner");
    expect(ownerOnly).toBeGreaterThanOrEqual(0);
    expect(delivered).toBeGreaterThan(ownerOnly);
  });

  it("B4 같은 인자면 본문은 언어와 무관하게 글자까지 같고, 세션 부분은 응답 언어 줄 하나만 다르다", () => {
    const owner: SessionTrust = { reach: "owner-only", trust: "live-owner" };
    const ko = session("ko", owner, DAILY);
    const en = session("en", owner, DAILY);
    expect(ko.body).toBe(en.body);
    expect(ko.stable).toBe(en.stable);
    const koLines = ko.variable.split("\n");
    const enLines = en.variable.split("\n");
    expect(koLines).toHaveLength(enLines.length);
    const differing = koLines.flatMap((line, index) => (line === enLines[index] ? [] : [[line, enLines[index]]]));
    expect(differing).toEqual([[languageLine("ko"), languageLine("en")]]);
  });

  it("B6 제3자 대화의 지시문에는 개인층 파일 이름이 없다 — 언어 줄이 더해져도 그대로다", () => {
    for (const locale of ["ko", "en"] as const) {
      const { stable, variable } = session(locale, { reach: "third-party", trust: "third-party" }, DAILY);
      for (const absent of ["memory", "todo.md", "STRUCTURE.md", DAILY.dir, "<sponge_workspace>"]) {
        expect(`${stable}\n${variable}`, absent).not.toContain(absent);
      }
    }
  });
});

describe("번역에서 빠진 것이 없는가 — 기계가 볼 수 있는 부분", () => {
  it("B7 태도 구획의 세 규칙이 남아 있다 — 추측하지 않는다 · 확인받는다 · 돌아가지 않고 알린다", () => {
    const attitude = real().attitude;
    expect(attitude).toMatch(/ask instead of guessing/);
    expect(attitude).toMatch(/Get confirmation before doing anything that is hard to undo/);
    expect(attitude).toMatch(/do not work around it/);
    // T-125: the rule is now the shared noWorkaround fragment — one sentence, "tell" in lower case.
    expect(attitude).toMatch(/tell the user what was blocked and why/);
  });
});
