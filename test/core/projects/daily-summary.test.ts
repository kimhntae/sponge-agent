import { describe, expect, it } from "vitest";
import {
  buildDailySummaryPrompt,
  DAILY_SUMMARY_MAX_CHARS,
  dailySummaryCandidateDays,
  dailySummaryNeed,
  isShortDailyLog,
  localDayDate,
  pickDaysToSummarize,
  dailyLogRelativePath,
  dailyNoteLines,
  dailySummaryFileName,
  dailySummaryTaskBudget,
  EARLIER_PENDING_MAX_DAYS,
  earlierPendingDays,
  earlierPendingSince,
  normalizeDailySummary,
  pendingSummaryLines,
  renderEarlierPending,
  renderDailySummaryFile,
  summaryVisibleAfterReset,
} from "../../../src/core/projects/daily-summary.js";
import { dailyLogFileName } from "../../../src/core/projects/daily-log.js";
import fs from "node:fs";
import { DAILY_SUMMARY_INPUT, DAILY_SUMMARY_LANGUAGE_LINES, DAILY_SUMMARY_NOTE_LINES } from "../../fixtures/prompts/inputs.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

const DAY = new Date(2026, 9, 17, 12, 0);

describe("normalizeDailySummary — 요약 출력 정규화", () => {
  it("S1 1,500자를 넘으면 줄 단위로 잘라 1,500자 이하, 마지막 줄이 온전하다", () => {
    const line = (i: number): string => `- 태스크 ${String(i)} — 완료 (09:00~09:10) ${"가".repeat(80)}`;
    const lines = Array.from({ length: 40 }, (_, i) => line(i));
    const result = normalizeDailySummary(lines.join("\n"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text.length).toBeLessThanOrEqual(DAILY_SUMMARY_MAX_CHARS);
    const kept = result.text.split("\n");
    expect(kept[kept.length - 1]).toBe(lines[kept.length - 1]);
  });

  it("S2 빈 문자열·공백뿐이면 실패", () => {
    expect(normalizeDailySummary("")).toEqual({ ok: false, reason: "empty" });
    expect(normalizeDailySummary("  \n\t \n")).toEqual({ ok: false, reason: "empty" });
  });

  it("S3 정확히 1,500자면 그대로", () => {
    const text = "가".repeat(DAILY_SUMMARY_MAX_CHARS);
    expect(normalizeDailySummary(text)).toEqual({ ok: true, text });
  });

  it("코드 펜스로 감싼 출력은 펜스를 벗긴다", () => {
    expect(normalizeDailySummary("```markdown\n- a — 완료 (09:00~09:10)\n```")).toEqual({
      ok: true,
      text: "- a — 완료 (09:00~09:10)",
    });
  });

  it("한 줄이 1,500자를 넘으면 그 줄을 잘라 말줄임을 붙인다 — 비지 않는다", () => {
    const result = normalizeDailySummary("가".repeat(DAILY_SUMMARY_MAX_CHARS + 100));
    expect(result.ok && result.text.length).toBe(DAILY_SUMMARY_MAX_CHARS);
    expect(result.ok && result.text.endsWith("…")).toBe(true);
  });
});

describe("buildDailySummaryPrompt", () => {
  it("S4 로그 원문·출력 형식·[note] 줄을 쓰지 말라는 지시를 담는다 (T-177 — sponge 가 붙인다)", () => {
    const log = "# 2026-10-17\n\n- 00:39 [telegram] chat: \"스킬 등록\" → 초안 올림\n- 01:00 [note] 승인 대기";
    const prompt = buildDailySummaryPrompt(realPrompts().dailySummary, { log, date: DAY, outputLanguage: "Korean" });
    expect(prompt).toContain(log);
    expect(prompt).toContain("- <task> — <done | unfinished | waiting> (<HH:MM~HH:MM>");
    expect(prompt).toContain("Do not write `[note]` lines — sponge appends them from the log.");
    expect(prompt).not.toContain("Copy every `[note]` line exactly as it is");
    expect(prompt).toContain("2026-10-17");
    expect(prompt).toContain("**data**");
  });

  it("B-2 prompts/daily-summary.md 로 만든 프롬프트는 언어 줄·노트 규칙 줄(T-177)만 옛 인라인 빌더의 출력과 다르다", () => {
    const golden = fs.readFileSync(new URL("../../fixtures/prompts/daily-summary.golden.txt", import.meta.url), "utf-8");
    const prompt = buildDailySummaryPrompt(realPrompts().dailySummary, DAILY_SUMMARY_INPUT);
    expect(prompt).toContain(DAILY_SUMMARY_LANGUAGE_LINES.now);
    expect(
      prompt
        .replace(DAILY_SUMMARY_LANGUAGE_LINES.now, DAILY_SUMMARY_LANGUAGE_LINES.golden)
        .replace(DAILY_SUMMARY_NOTE_LINES.now, DAILY_SUMMARY_NOTE_LINES.golden),
    ).toBe(golden);
  });

  it("NL-13 되돌리는 줄 쌍은 실제 줄을 가리킨다 — now 는 지금 프롬프트에만, golden 은 골든에만 한 번씩", () => {
    const golden = fs.readFileSync(new URL("../../fixtures/prompts/daily-summary.golden.txt", import.meta.url), "utf-8");
    const prompt = buildDailySummaryPrompt(realPrompts().dailySummary, DAILY_SUMMARY_INPUT);
    const count = (text: string, part: string): number => text.split(part).length - 1;
    for (const pair of [DAILY_SUMMARY_NOTE_LINES, DAILY_SUMMARY_LANGUAGE_LINES]) {
      expect(pair.now).not.toBe(pair.golden);
      expect(count(prompt, pair.now)).toBe(1);
      expect(count(golden, pair.golden)).toBe(1);
      expect(count(golden, pair.now)).toBe(0);
      expect(count(prompt, pair.golden)).toBe(0);
    }
  });

  it("NL-12 maxChars 를 주면 그 상한이 들어가고, 없으면 DAILY_SUMMARY_MAX_CHARS", () => {
    const withCap = buildDailySummaryPrompt(realPrompts().dailySummary, { ...DAILY_SUMMARY_INPUT, maxChars: 777 });
    expect(withCap).toContain("within 777 characters");
    expect(withCap).not.toContain(String(DAILY_SUMMARY_MAX_CHARS));
    const plain = buildDailySummaryPrompt(realPrompts().dailySummary, DAILY_SUMMARY_INPUT);
    expect(plain).toContain(`within ${String(DAILY_SUMMARY_MAX_CHARS)} characters`);
  });

  it("OL-B3 outputLanguage 는 언어 지시 자리에 한 번 들어가고 자리표시가 남지 않는다", () => {
    const prompt = buildDailySummaryPrompt(realPrompts().dailySummary, { log: "LOG_MARKER", date: DAY, outputLanguage: "LANG_MARKER" });
    expect(prompt.split("LANG_MARKER").length - 1).toBe(1);
    expect(prompt).toContain("- Write the summary in LANG_MARKER, even if the log is in another language.");
    expect(prompt.split("LOG_MARKER").length - 1).toBe(1);
    expect(prompt).not.toMatch(/\{\{[A-Za-z]+\}\}/);
  });
});

describe("summaryVisibleAfterReset — /clear 와 요약 (D7)", () => {
  it("S5 리셋이 요약 날짜 중이면 보이고, 다음 날 이후면 안 보이고, 리셋이 없으면 보인다", () => {
    expect(summaryVisibleAfterReset(DAY, new Date(2026, 9, 17, 23, 0))).toBe(true);
    expect(summaryVisibleAfterReset(DAY, new Date(2026, 9, 18, 0, 1))).toBe(false);
    expect(summaryVisibleAfterReset(DAY, new Date(2026, 9, 20, 9, 0))).toBe(false);
    expect(summaryVisibleAfterReset(DAY, undefined)).toBe(true);
  });
});

describe("파일 이름·내용", () => {
  it("S6 요약 파일 이름은 같은 날짜의 로그 파일 이름과 같다", () => {
    expect(dailySummaryFileName(DAY)).toBe("2026-10-17.md");
    expect(dailySummaryFileName(DAY)).toBe(dailyLogFileName(DAY));
  });

  it("요약 파일은 원본 로그 위치를 제목에 적는다", () => {
    expect(dailyLogRelativePath(DAY)).toBe("memory/logs/2026-10-17.md");
    expect(renderDailySummaryFile(DAY, "- a — 완료 (09:00~09:10)\n")).toBe(
      "# 2026-10-17 — summary of memory/logs/2026-10-17.md\n\n- a — 완료 (09:00~09:10)\n",
    );
  });
});

describe("일일 요약 대상 고르기 (T-173 D2·D3)", () => {
  it("R-1 trim 길이 MAX-1 은 짧음, MAX·MAX+1 은 요약 대상, 앞뒤 공백은 세지 않는다", () => {
    expect(isShortDailyLog("a".repeat(DAILY_SUMMARY_MAX_CHARS - 1))).toBe(true);
    expect(isShortDailyLog("a".repeat(DAILY_SUMMARY_MAX_CHARS))).toBe(false);
    expect(isShortDailyLog("a".repeat(DAILY_SUMMARY_MAX_CHARS + 1))).toBe(false);
    expect(isShortDailyLog(`   ${"a".repeat(DAILY_SUMMARY_MAX_CHARS - 1)}\n\n  `)).toBe(true);
  });

  it("날마다 필요한 것(어제): 요약이 있으면 exists, 빈 로그·없음은 empty, 짧으면 short, 길면 summarize", () => {
    const long = "a".repeat(DAILY_SUMMARY_MAX_CHARS);
    expect(dailySummaryNeed({ log: long, hasSummary: true, isYesterday: true })).toBe("exists");
    expect(dailySummaryNeed({ log: undefined, hasSummary: false, isYesterday: true })).toBe("empty");
    expect(dailySummaryNeed({ log: "  \n", hasSummary: false, isYesterday: true })).toBe("empty");
    expect(dailySummaryNeed({ log: "- a", hasSummary: false, isYesterday: true })).toBe("short");
    expect(dailySummaryNeed({ log: long, hasSummary: false, isYesterday: true })).toBe("summarize");
  });

  describe("T-1427 짧은 날은 어제일 때만 short — 그보다 오래된 짧은 날은 한 번 요약한다", () => {
    const long = "a".repeat(DAILY_SUMMARY_MAX_CHARS);
    const almost = "a".repeat(DAILY_SUMMARY_MAX_CHARS - 1);

    it("C1 어제의 짧은 로그는 short", () => {
      expect(dailySummaryNeed({ log: "- a", hasSummary: false, isYesterday: true })).toBe("short");
      expect(dailySummaryNeed({ log: almost, hasSummary: false, isYesterday: true })).toBe("short");
    });

    it("C2 어제보다 오래된 짧은 로그는 summarize", () => {
      expect(dailySummaryNeed({ log: "- a", hasSummary: false, isYesterday: false })).toBe("summarize");
      expect(dailySummaryNeed({ log: almost, hasSummary: false, isYesterday: false })).toBe("summarize");
    });

    it("C3 isYesterday 는 짧은 로그일 때만 결과를 바꾼다 — 빈 로그·요약 있음·긴 로그는 같다", () => {
      for (const isYesterday of [true, false]) {
        expect(dailySummaryNeed({ log: undefined, hasSummary: false, isYesterday })).toBe("empty");
        expect(dailySummaryNeed({ log: "  \n", hasSummary: false, isYesterday })).toBe("empty");
        expect(dailySummaryNeed({ log: "- a", hasSummary: true, isYesterday })).toBe("exists");
        expect(dailySummaryNeed({ log: long, hasSummary: true, isYesterday })).toBe("exists");
        expect(dailySummaryNeed({ log: long, hasSummary: false, isYesterday })).toBe("summarize");
      }
    });

    it("C4 경계 — MAX-1·MAX 자: 오래된 날은 둘 다 summarize, 어제는 MAX-1 만 short", () => {
      expect(dailySummaryNeed({ log: almost, hasSummary: false, isYesterday: false })).toBe("summarize");
      expect(dailySummaryNeed({ log: long, hasSummary: false, isYesterday: false })).toBe("summarize");
      expect(dailySummaryNeed({ log: `  ${almost}\n`, hasSummary: false, isYesterday: true })).toBe("short");
      expect(dailySummaryNeed({ log: long, hasSummary: false, isYesterday: true })).toBe("summarize");
    });
  });

  it("후보는 기준일 뒤 활동일 + 어제(항상) + 어제 앞 6일(T-1439), 중복 없이 최근 순", () => {
    const window = ["2026-10-16", "2026-10-15", "2026-10-14", "2026-10-13", "2026-10-12", "2026-10-11"];
    expect(dailySummaryCandidateDays({ undistilledDays: ["2026-10-14", "2026-10-16"], yesterday: "2026-10-17" })).toEqual([
      "2026-10-17",
      ...window,
    ]);
    expect(dailySummaryCandidateDays({ undistilledDays: ["2026-10-15", "2026-10-17"], yesterday: "2026-10-17" })).toEqual([
      "2026-10-17",
      ...window,
    ]);
  });

  it("상한까지만 요약 대상으로 고르고 짧은 날은 따로 돌려준다 — 짧은·이미 있는 날은 상한을 쓰지 않는다", () => {
    const days = [
      { day: "d9", need: "short" as const },
      { day: "d8", need: "exists" as const },
      ...Array.from({ length: 9 }, (_, i) => ({ day: `s${String(i)}`, need: "summarize" as const })),
      { day: "d0", need: "short" as const },
    ];
    const picked = pickDaysToSummarize(days);
    expect(picked.summarize).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "s6"]);
    expect(picked.short).toEqual(["d9", "d0"]);
  });

  it("YYYY-MM-DD 를 그날 현지 정오로, 잘못된 날짜는 undefined", () => {
    const date = localDayDate("2026-10-17")!;
    expect(dailyLogFileName(date)).toBe("2026-10-17.md");
    expect(date.getHours()).toBe(12);
    expect(localDayDate("2026-02-30")).toBeUndefined();
    expect(localDayDate("20261017")).toBeUndefined();
  });
});

describe("T-177 [note] 줄 — 원본 로그에서 뽑아 그대로 붙인다", () => {
  const NOTE_A = "- 09:05 [note] 첫째";
  const NOTE_B = "- 15:00 [note] 사용자는 표보다 목록을 선호한다";

  it("NL-1 노트가 없으면(인자 생략·[]) 결과가 같다", () => {
    const long = Array.from({ length: 40 }, (_, i) => `- 태스크 ${String(i)} — 완료 (09:00~09:10) ${"가".repeat(80)}`).join("\n");
    for (const input of [long, "", "  \n", "가".repeat(DAILY_SUMMARY_MAX_CHARS), "```\n- a\n```", "가".repeat(DAILY_SUMMARY_MAX_CHARS + 5)]) {
      expect(normalizeDailySummary(input, [])).toEqual(normalizeDailySummary(input));
    }
  });

  it("NL-2 dailyNoteLines 는 노트 머리 줄만 로그 순서대로, 줄 끝 공백만 뗀다", () => {
    const log = ['# 2026-10-17', '', '- 09:00 [cli] chat: "a" → b', NOTE_A, '- 10:00 [cli] chat: "c" → d', "- 15:00 [note] 둘째   "].join("\n");
    expect(dailyNoteLines(log)).toEqual([NOTE_A, "- 15:00 [note] 둘째"]);
  });

  it("NL-3 이어지는 줄·본문에 인용된 [note] 는 노트가 아니다", () => {
    const log = ["- 10:00 [note] 머리", "  이어지는 줄", '- 11:00 [cli] chat: "로그에 [note] 라고 적힘" → 네'].join("\n");
    expect(dailyNoteLines(log)).toEqual(["- 10:00 [note] 머리"]);
  });

  it("NL-4 노트는 태스크 줄 뒤에 원문 그대로 붙는다", () => {
    expect(normalizeDailySummary("- 작업 A\n- 작업 B", [NOTE_A, NOTE_B])).toEqual({
      ok: true,
      text: `- 작업 A\n- 작업 B\n${NOTE_A}\n${NOTE_B}`,
    });
  });

  it("NL-5 모델이 옮긴 노트는 어떤 모양이든 버린다", () => {
    const output = ["- 작업 A", NOTE_B, "[note] 사용자는 표보다 목록을 선호한다", "- [note] 사용자는 표보다 목록을 선호한다"].join("\n");
    const result = normalizeDailySummary(output, [NOTE_B]);
    expect(result).toEqual({ ok: true, text: `- 작업 A\n${NOTE_B}` });
  });

  it("NL-6 [note] 를 인용한 태스크 줄도 버린다 (D3 — 받아들인 비용)", () => {
    expect(normalizeDailySummary('- "[note]" 형식을 정리함 — 완료 (09:00~09:10)\n- 작업 B')).toEqual({ ok: true, text: "- 작업 B" });
  });

  it("NL-7 태스크 몫 = 상한 − (노트 길이 합 + 노트 수)", () => {
    expect(dailySummaryTaskBudget([])).toBe(DAILY_SUMMARY_MAX_CHARS);
    expect(dailySummaryTaskBudget([NOTE_A, NOTE_B])).toBe(DAILY_SUMMARY_MAX_CHARS - (NOTE_A.length + NOTE_B.length + 2));
  });

  it("NL-8 태스크 줄은 몫 안에서 줄 단위로 잘리고, 노트는 끝에 모두 남아 본문이 상한 이하다", () => {
    const notes = [`- 08:00 [note] ${"메".repeat(140)}`, `- 09:00 [note] ${"모".repeat(130)}`];
    const tasks = Array.from({ length: 30 }, (_, i) => `- 태스크 ${String(i)} — 완료 (09:00~09:10) ${"가".repeat(80)}`);
    const result = normalizeDailySummary(tasks.join("\n"), notes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text.length).toBeLessThanOrEqual(DAILY_SUMMARY_MAX_CHARS);
    const lines = result.text.split("\n");
    expect(lines.slice(-2)).toEqual(notes);
    const kept = lines.slice(0, -2);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(tasks.slice(0, kept.length));
  });

  it("NL-9 노트만으로 상한을 넘으면 몫이 0 이하이고, 노트는 하나도 잘리지 않는다", () => {
    const notes = Array.from({ length: 20 }, (_, i) => `- 10:${String(i).padStart(2, "0")} [note] ${"나".repeat(80)}`);
    expect(dailySummaryTaskBudget(notes)).toBeLessThanOrEqual(0);
    const result = normalizeDailySummary("", notes);
    expect(result).toEqual({ ok: true, text: notes.join("\n") });
    expect(result.ok && result.text.length).toBeGreaterThan(DAILY_SUMMARY_MAX_CHARS);
  });

  it("NL-10 모델 출력이 노트 줄뿐이면 원본 노트만으로 성공한다", () => {
    expect(normalizeDailySummary("[note] 사용자는 표보다 목록을 선호한다", [NOTE_B])).toEqual({ ok: true, text: NOTE_B });
  });

  it("NL-11 노트도 태스크도 남지 않으면 empty 실패 — 빈 요약을 쓰지 않는다", () => {
    expect(normalizeDailySummary("- 15:00 [note] x\n[note] y", [])).toEqual({ ok: false, reason: "empty" });
  });
});

describe("T-1421 그저께 이전 미완료 — pendingSummaryLines · renderEarlierPending", () => {
  const SUMMARY_1118 = [
    "# 2026-11-18 — summary of memory/logs/2026-11-18.md",
    "",
    "- 크론 요약 미전달 원인 조사 — unfinished (09:00~09:40)",
    "- waiting 목록 정리 — done (10:00~10:20)",
    "- naver-stock 스킬 승인 — waiting (11:00)",
    "- unfinished 보고서 마무리 — done (13:00~14:00)",
    "- 15:00 [note] 사용자는 표보다 목록을 선호한다",
    "",
  ].join("\n");
  const d = (day: number): Date => new Date(2026, 10, day, 12, 0);
  const title = (day: string): string => `# ${day} — unfinished and waiting lines of memory/summary/${day}.md`;
  const pending = (label: string, state = "unfinished"): string => `- ${label} — ${state} (09:00~09:10)`;

  it("P1 미완료·대기 줄만 순서대로 글자 그대로 고른다", () => {
    expect(pendingSummaryLines(SUMMARY_1118)).toEqual([
      "- 크론 요약 미전달 원인 조사 — unfinished (09:00~09:40)",
      "- naver-stock 스킬 승인 — waiting (11:00)",
    ]);
  });

  it("P2 태스크 이름에 상태어가 든 done 줄은 고르지 않는다", () => {
    const picked = pendingSummaryLines(SUMMARY_1118);
    expect(picked.some((line) => line.includes("목록 정리"))).toBe(false);
    expect(picked.some((line) => line.includes("보고서 마무리"))).toBe(false);
  });

  it("P3 머리·[note]·빈 줄은 고르지 않는다", () => {
    const picked = pendingSummaryLines(SUMMARY_1118);
    expect(picked.some((line) => line.startsWith("#") || line.includes("[note]") || line === "")).toBe(false);
  });

  it("P4 빈 문자열·done 줄뿐이면 빈 배열", () => {
    expect(pendingSummaryLines("")).toEqual([]);
    expect(pendingSummaryLines("- 끝낸 일 — done (09:00~09:10)\n")).toEqual([]);
  });

  it("R1 날마다 출처 머리 아래 그 줄들, 최근 날이 먼저 (입력 순서와 무관)", () => {
    const out = renderEarlierPending([
      { date: d(18), summary: SUMMARY_1118 },
      { date: d(19), summary: pending("11-19 일") },
    ]);
    expect(out).toBe(
      [
        title("2026-11-19"),
        pending("11-19 일"),
        title("2026-11-18"),
        "- 크론 요약 미전달 원인 조사 — unfinished (09:00~09:40)",
        "- naver-stock 스킬 승인 — waiting (11:00)",
      ].join("\n"),
    );
  });

  it("R2 미완료가 없는 날은 머리도 없다", () => {
    const out = renderEarlierPending([
      { date: d(19), summary: pending("11-19 일") },
      { date: d(18), summary: "- 끝낸 일 — done (09:00~09:10)" },
      { date: d(17), summary: pending("11-17 일", "waiting") },
    ]);
    expect(out).not.toContain("2026-11-18");
    expect(out).toBe(
      [title("2026-11-19"), pending("11-19 일"), title("2026-11-17"), pending("11-17 일", "waiting")].join("\n"),
    );
  });

  it("R3 고를 줄이 없거나 날이 없으면 undefined", () => {
    expect(renderEarlierPending([{ date: d(18), summary: "- 끝낸 일 — done (09:00~09:10)" }])).toBeUndefined();
    expect(renderEarlierPending([])).toBeUndefined();
  });

  it("R4 상한을 넘으면 줄 단위로, 오래된 날부터 빠진다", () => {
    const dayNumbers = [19, 18, 17, 16, 15, 14];
    const days = dayNumbers.map((day) => ({
      date: d(day),
      summary: Array.from({ length: 4 }, (_, i) => pending(`11-${String(day)} 일 ${String(i)} ${"가".repeat(60)}`)).join("\n"),
    }));
    const inputLines = new Set(days.flatMap((day) => day.summary.split("\n")));
    const out = renderEarlierPending(days, 600)!;
    expect(out.length).toBeLessThanOrEqual(600);
    const lines = out.split("\n");
    for (const line of lines) expect(line.startsWith("# ") || inputLines.has(line), line).toBe(true);
    expect(lines[0]).toBe(title("2026-11-19"));
    expect(lines[1]).toBe(days[0]!.summary.split("\n")[0]);
    const shown = dayNumbers.map((day) => out.includes(`2026-11-${String(day)}`));
    const firstMissing = shown.indexOf(false);
    expect(firstMissing).toBeGreaterThan(0);
    expect(shown.slice(firstMissing).every((s) => !s)).toBe(true);
  });

  it("R5 출력이 정확히 상한이면 마지막 줄까지 싣고, 한 자 모자라면 그 줄은 통째로 빠진다", () => {
    const days = [{ date: d(19), summary: [pending("하나"), pending("둘")].join("\n") }];
    const full = [title("2026-11-19"), pending("하나"), pending("둘")].join("\n");
    expect(renderEarlierPending(days, full.length)).toBe(full);
    expect(renderEarlierPending(days, full.length - 1)).toBe([title("2026-11-19"), pending("하나")].join("\n"));
  });

  it("R6 상한보다 긴 줄은 일부도 싣지 않고, 실을 줄이 없는 날은 머리도 없다", () => {
    const long = pending(`긴 일 ${"가".repeat(300)}`);
    expect(renderEarlierPending([{ date: d(19), summary: long }], 200)).toBeUndefined();
  });

  it("R7 상한을 주지 않으면 1,500자까지 싣고, 한 자 넘치는 줄은 통째로 빠진다", () => {
    const head = [title("2026-11-19"), pending("하나")].join("\n");
    // 마지막 줄의 길이를 맞춰 전부 실었을 때의 글자 수를 정한다.
    const days = (total: number) => {
      const filler = total - head.length - 1 - pending("").length;
      const lines = [pending("하나"), pending("가".repeat(filler))];
      return { summary: lines.join("\n"), full: [title("2026-11-19"), ...lines].join("\n") };
    };
    const fits = days(1500);
    expect(fits.full).toHaveLength(1500);
    expect(renderEarlierPending([{ date: d(19), summary: fits.summary }])).toBe(fits.full);
    const over = days(1501);
    expect(over.full).toHaveLength(1501);
    expect(renderEarlierPending([{ date: d(19), summary: over.summary }])).toBe(head);
  });
});

// 창의 첫 날 — 달력 날짜로 센다. P4 는 `TZ=America/New_York` 로 돌리면 서머타임 전환 날을 낀 창을 본다(다른 시간대에서도 같은 날짜가 참).
describe("T-1426 earlierPendingSince — 어제 앞 6일 창의 첫 날", () => {
  it("P1 어제가 10-24 면 10-18", () => {
    expect(earlierPendingSince(new Date(2026, 9, 24, 12, 0))).toBe("2026-10-18");
  });

  it("P2 창 길이는 EARLIER_PENDING_MAX_DAYS 일", () => {
    const yesterday = new Date(2026, 9, 24, 12, 0);
    const expected = new Date(2026, 9, 24 - EARLIER_PENDING_MAX_DAYS, 12, 0);
    expect(earlierPendingSince(yesterday)).toBe(dailyLogFileName(expected).replace(/\.md$/, ""));
  });

  it("P3 월·연·윤년·평년 경계", () => {
    expect(earlierPendingSince(new Date(2026, 10, 3, 12, 0))).toBe("2026-10-28");
    expect(earlierPendingSince(new Date(2027, 0, 2, 12, 0))).toBe("2026-12-27");
    expect(earlierPendingSince(new Date(2028, 2, 1, 12, 0))).toBe("2028-02-24");
    expect(earlierPendingSince(new Date(2027, 2, 1, 12, 0))).toBe("2027-02-23");
  });

  it("P4 서머타임 전환을 낀 창에서도 정확히 6일 전", () => {
    for (const [h, m] of [[0, 30], [23, 30]] as const) {
      expect(earlierPendingSince(new Date(2026, 2, 10, h, m))).toBe("2026-03-04");
      expect(earlierPendingSince(new Date(2026, 10, 3, h, m))).toBe("2026-10-28");
    }
  });

  it("P5 같은 날이면 시각과 무관", () => {
    for (const [h, m] of [[0, 5], [12, 0], [23, 55]] as const) {
      expect(earlierPendingSince(new Date(2026, 9, 24, h, m))).toBe("2026-10-18");
    }
  });

  it("P6 한 자리 월·일도 0 을 채운 YYYY-MM-DD", () => {
    expect(earlierPendingSince(new Date(2026, 1, 8, 12, 0))).toBe("2026-02-02");
  });
});

describe("T-1439 요약 후보에 주입 창(어제 앞 6일)을 더한다 — 증류 여부와 무관", () => {
  const key = (d: Date): string => dailyLogFileName(d).replace(/\.md$/, "");

  it("K1 어제가 10-17 이면 창은 10-11 … 10-16 의 6일 — 10-10·10-17 은 없다", () => {
    const days = earlierPendingDays(new Date(2026, 9, 17, 12, 0));
    expect(days).toEqual(["2026-10-11", "2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16"]);
    expect(days).not.toContain("2026-10-10");
    expect(days).not.toContain("2026-10-17");
  });

  it("K2 증류 전 날이 없어도 후보는 어제 + 창, 최근 순 7개", () => {
    expect(dailySummaryCandidateDays({ undistilledDays: [], yesterday: "2026-10-17" })).toEqual([
      "2026-10-17",
      "2026-10-16",
      "2026-10-15",
      "2026-10-14",
      "2026-10-13",
      "2026-10-12",
      "2026-10-11",
    ]);
  });

  it("K3 창과 겹치는 증류 전 날은 한 번만, 창 밖 증류 전 날은 맨 뒤", () => {
    expect(
      dailySummaryCandidateDays({ undistilledDays: ["2026-10-05", "2026-10-14", "2026-10-16"], yesterday: "2026-10-17" }),
    ).toEqual([
      "2026-10-17",
      "2026-10-16",
      "2026-10-15",
      "2026-10-14",
      "2026-10-13",
      "2026-10-12",
      "2026-10-11",
      "2026-10-05",
    ]);
  });

  it("K4 창은 주입 창과 같은 셈 — 첫 날 earlierPendingSince, 끝 날 어제 전날, 연속 달력일 EARLIER_PENDING_MAX_DAYS 개", () => {
    for (const yesterday of [
      new Date(2026, 9, 24, 12, 0),
      new Date(2026, 10, 3, 12, 0),
      new Date(2027, 0, 2, 12, 0),
      new Date(2028, 2, 1, 12, 0),
      new Date(2027, 2, 1, 12, 0),
    ]) {
      const days = earlierPendingDays(yesterday);
      expect(days).toHaveLength(EARLIER_PENDING_MAX_DAYS);
      expect(days[0]).toBe(earlierPendingSince(yesterday));
      const dayBefore = new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate() - 1, 12, 0);
      expect(days.at(-1)).toBe(key(dayBefore));
      for (let i = 1; i < days.length; i += 1) {
        const prev = localDayDate(days[i - 1]!)!;
        const next = new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() + 1, 12, 0);
        expect(days[i]).toBe(key(next));
      }
    }
  });

  it("K5 서머타임 전환을 낀 창·시각과 무관하게 같은 6일", () => {
    for (const [h, m] of [[0, 30], [23, 30]] as const) {
      const march = earlierPendingDays(new Date(2026, 2, 10, h, m));
      expect(march).toEqual(["2026-03-04", "2026-03-05", "2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09"]);
      const november = earlierPendingDays(new Date(2026, 10, 3, h, m));
      expect(november).toEqual(["2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"]);
    }
  });
});
