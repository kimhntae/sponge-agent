/**
 * T-2244 M2 — 내장 스킬을 켜고 끈 답과 꺼짐·미충족 줄. CLI 와 Telegram 이 같이 쓴다. 기대값은 문구를 옮기기 전의 글자
 * 그대로다 — 문구 객체로 비교하면 글자가 바뀌어도 통과한다.
 */
import { describe, expect, it } from "vitest";
import type { BuiltinSkillItem } from "../../../src/contracts/skills/builtin-admin.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";
import { builtinStateLine, formatSkillSwitched, listedAsUnused, unusedBuiltinLines } from "../../../src/core/skills/builtin-skill-report.js";

const item = (name: string, over: Partial<BuiltinSkillItem> = {}): BuiltinSkillItem => ({
  name, enabled: true, missingBins: [], missingEnvs: [], ...over,
});

const GH = { missingBins: ["gh"], missingEnvs: [] as string[] };

const EXPECTED = {
  ko: {
    on: "내장 스킬 'a' — 켰습니다. 다음 턴부터 쓰입니다.",
    off: "내장 스킬 'a' — 껐습니다. 다음 턴부터 에이전트가 쓰지 않습니다. 다시 켜기: /skills on a",
    alreadyOn: "내장 스킬 'a' — 이미 켜져 있습니다.",
    alreadyOff: "내장 스킬 'a' — 이미 꺼져 있습니다. 켜기: /skills on a",
    webOff: "내장 스킬 'web-access' — 껐습니다. 다음 턴부터 에이전트가 쓰지 않습니다. 다시 켜기: /skills on web-access",
    caution: "⚠ 검색·페이지 읽기·브라우저를 어떤 순서로 쓰고 막힌 사이트에서 언제 멈출지가 이 스킬에 적혀 있습니다. 꺼 두면 웹 도구는 그 규칙 없이 쓰입니다.",
    unmet: "아직 조건이 맞지 않아 쓰이지 않습니다 — 없는 실행 파일: gh · 없는 환경 변수: KEY",
    shared: "같은 이름의 공용 스킬 'a' — 켜고 끄기와 무관하게 그대로 쓰입니다.",
    project: "같은 이름의 프로젝트 스킬 'a' — 켜고 끄기와 무관하게 그대로 쓰입니다.",
    lineOff: "  ✗ a (내장 · 꺼짐)",
    lineOffUnmet: "  ✗ a (내장 · 꺼짐) — 없는 실행 파일: gh",
    lineUnmet: "  ⚠ a (내장 · 조건이 맞지 않아 쓰이지 않음) — 없는 환경 변수: KEY",
  },
  en: {
    on: "Turned on bundled skill 'a'. It is used from the next turn.",
    off: "Turned off bundled skill 'a'. The agent stops using it from the next turn. Turn it back on: /skills on a",
    alreadyOn: "Bundled skill 'a' is already on.",
    alreadyOff: "Bundled skill 'a' is already off. Turn it on: /skills on a",
    webOff: "Turned off bundled skill 'web-access'. The agent stops using it from the next turn. Turn it back on: /skills on web-access",
    caution: "\u26a0 This skill holds the order for using search, page reading and the browser, and when to stop at a blocked site. While it is off, the web tools are used without those rules.",
    unmet: "It is still not used, because a requirement is missing — missing programs: gh · missing environment variables: KEY",
    shared: "The shared skill of the same name, 'a', stays in use whether this is on or off.",
    project: "The project skill of the same name, 'a', stays in use whether this is on or off.",
    lineOff: "  ✗ a (bundled · off)",
    lineOffUnmet: "  ✗ a (bundled · off) — missing programs: gh",
    lineUnmet: "  ⚠ a (bundled · not used, a requirement is missing) — missing environment variables: KEY",
  },
} as const;

describe.each(["ko", "en"] as const)("T-2244 M2 내장 스킬 상태 문구 — %s", (locale) => {
  const text = ownerCommandText(locale).skills.builtin;
  const want = EXPECTED[locale];
  const say = (name: string, enabled: boolean, over: Partial<BuiltinSkillItem> & { changed?: boolean } = {}) =>
    formatSkillSwitched(name, enabled, { ...item(name, { enabled }), changed: true, ...over }, text);

  it("켬·끔·이미 그 상태", () => {
    expect(say("a", true)).toBe(want.on);
    expect(say("a", false)).toBe(want.off);
    expect(say("a", true, { changed: false })).toBe(want.alreadyOn);
    expect(say("a", false, { changed: false })).toBe(want.alreadyOff);
  });

  it("web-access 는 끌 때만 경고한다", () => {
    expect(say("web-access", false)).toBe(`${want.webOff}\n${want.caution}`);
    expect(say("web-access", true)).not.toContain(want.caution);
  });

  it("켰는데 조건이 안 맞거나 다른 층이 덮으면 덧붙이고, 상태를 모르면 바뀐 줄만 낸다", () => {
    expect(say("a", true, { missingBins: ["gh"], missingEnvs: ["KEY"] })).toBe(`${want.on}\n${want.unmet}`);
    expect(say("a", false, { missingBins: ["gh"] })).toBe(want.off);
    expect(say("a", false, { shadowedBy: "user" })).toBe(`${want.off}\n${want.shared}`);
    expect(say("a", false, { shadowedBy: "project" })).toBe(`${want.off}\n${want.project}`);
    expect(formatSkillSwitched("a", true, { changed: true }, text)).toBe(want.on);
  });

  it("목록 줄은 꺼졌거나 조건이 안 맞는 것만", () => {
    expect(builtinStateLine(item("a"), text)).toEqual([]);
    expect(builtinStateLine(item("a", { enabled: false }), text)).toEqual([want.lineOff]);
    expect(builtinStateLine(item("a", { enabled: false, missingBins: ["gh"] }), text)).toEqual([want.lineOffUnmet]);
    expect(builtinStateLine(item("a", { missingEnvs: ["KEY"] }), text)).toEqual([want.lineUnmet]);
    expect(builtinStateLine(item("a", { missingEnvs: ["KEY"], shadowedBy: "user" }), text)).toEqual([]);
  });
});

describe("T-2388 목록의 미사용 줄과 show 의 안내 줄", () => {
  it("R1 판정은 모든 상태에서 목록 줄이 있는 것과 같다", () => {
    const text = ownerCommandText("ko").skills.builtin;
    for (const enabled of [true, false]) {
      for (const lacking of [{}, { missingBins: ["gh"] }, { missingEnvs: ["KEY"] }]) {
        for (const shadow of [
          {}, { shadowedBy: "user" as const }, { shadowedBy: "project" as const },
          { shadowedBy: "user" as const, shadowUnmet: GH }, { shadowedBy: "project" as const, shadowUnmet: GH },
        ]) {
          const skill = item("a", { enabled, ...lacking, ...shadow });
          expect(listedAsUnused(skill)).toBe(builtinStateLine(skill, text).length > 0);
          if ("shadowUnmet" in shadow) expect(listedAsUnused(skill)).toBe(true);
        }
      }
    }
    expect(listedAsUnused(item("a", { enabled: false, shadowedBy: "user" }))).toBe(true);
    expect(listedAsUnused(item("a", { missingBins: ["gh"], shadowedBy: "user" }))).toBe(false);
    expect(listedAsUnused(item("a"))).toBe(false);
  });

  it.each([
    ["ko", "지금 쓰이지 않습니다 — 꺼져 있습니다. 켜기: /skills on a"],
    ["en", "Not in use right now — it is turned off. Turn it on: /skills on a"],
  ] as const)("R2~R5 %s 꺼짐 줄, 미충족 줄, 둘 다", (locale, off) => {
    const text = ownerCommandText(locale).skills.builtin;
    const state = { enabled: true, missingBins: [] as string[], missingEnvs: [] as string[] };
    expect(unusedBuiltinLines("a", { ...state, enabled: false }, text)).toEqual([off]);
    expect(unusedBuiltinLines("a", { ...state, missingBins: ["gh"], missingEnvs: ["KEY"] }, text)).toEqual([EXPECTED[locale].unmet]);
    const both = unusedBuiltinLines("a", { ...state, enabled: false, missingBins: ["gh"] }, text);
    expect(both).toHaveLength(2);
    expect(both[0]).toBe(off);
    expect(both[1]).toContain("gh");
  });
});

describe.each([
  ["ko", "user", "공용 스킬", "없는 실행 파일: gh"],
  ["ko", "project", "프로젝트 스킬", "없는 실행 파일: gh"],
  ["en", "user", "shared skill", "missing programs: gh"],
  ["en", "project", "project skill", "missing programs: gh"],
] as const)("T-2389 가린 스킬도 쓰이지 않을 때 — %s %s", (locale, shadowedBy, tier, missing) => {
  const text = ownerCommandText(locale).skills.builtin;
  const shadow = { shadowedBy, shadowUnmet: GH };
  const line = locale === "ko"
    ? `  ⚠ a (내장 · 같은 이름의 ${tier}에 가려졌지만 그 스킬은 조건이 맞지 않아 쓰이지 않음) — ${missing}`
    : `  ⚠ a (bundled · replaced by the ${tier} of the same name, which is not used because a requirement is missing) — ${missing}`;

  it("R2~R4 목록은 가려졌지만 쓰이지 않는다고 말하고, 꺼졌으면 꺼짐 줄 다음에 온다", () => {
    expect(builtinStateLine(item("a", shadow), text)).toEqual([line]);
    expect(builtinStateLine(item("a", { ...shadow, enabled: false }), text)).toEqual([EXPECTED[locale].lineOff, line]);
    expect(builtinStateLine(item("a", { ...shadow, missingEnvs: ["KEY"] }), text)).toEqual([line]);
  });

  it("R6·R7 켜고 끈 답은 그대로 쓰인다고 하지 않고 가린 스킬이 못 갖춘 것만 말한다", () => {
    const want = EXPECTED[locale];
    const notice = locale === "ko"
      ? `같은 이름의 ${tier} 'a' — 내장 스킬을 가리고 있지만 조건이 맞지 않아 쓰이지 않습니다. 켜고 끄기와 무관합니다 — ${missing}`
      : `The ${tier} of the same name, 'a', replaces this one but is not used, because a requirement is missing. Turning this on or off does not change that — ${missing}`;
    for (const [enabled, changed, first] of [
      [true, true, want.on], [true, false, want.alreadyOn], [false, true, want.off], [false, false, want.alreadyOff],
    ] as const) {
      for (const own of [{}, { missingEnvs: ["KEY"] }]) {
        expect(formatSkillSwitched("a", enabled, { ...item("a", { enabled, ...shadow, ...own }), changed }, text)).toBe(`${first}\n${notice}`);
      }
    }
  });
});
