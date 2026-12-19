import { describe, expect, it } from "vitest";
import {
  dailyLogFileName,
  distillSummaryFileName,
  ENTRY_FIELD_LIMIT,
  formatConversationEntry,
  INJECT_ENTRY_MAX_CHARS,
  localDayKey,
  tailEntries,
  withoutChannelEntries,
} from "../../../src/core/projects/daily-log.js";

describe("formatConversationEntry", () => {
  const at = new Date(2026, 6, 5, 14, 32); // 2026-07-05 14:32 local

  it("`- HH:MM [channel] 대화:` 단일 라인 형식", () => {
    const entry = formatConversationEntry({
      at,
      channel: "cli",
      request: "포트폴리오 리밸런싱 검토해줘",
      response: "리밸런싱 3안 제시, 2안 선택됨",
    });
    expect(entry).toBe('- 14:32 [cli] chat: "포트폴리오 리밸런싱 검토해줘" → 리밸런싱 3안 제시, 2안 선택됨');
  });

  it("요청·응답 각각 1,000자 상한 절삭 + 말줄임", () => {
    const long = "가".repeat(ENTRY_FIELD_LIMIT * 2);
    const entry = formatConversationEntry({ at, channel: "telegram", request: long, response: long });
    const match = entry.match(/"(.*)" → (.*)$/);
    expect(match).not.toBeNull();
    expect(match![1]!.length).toBe(ENTRY_FIELD_LIMIT);
    expect(match![1]!.endsWith("…")).toBe(true);
    expect(match![2]!.length).toBe(ENTRY_FIELD_LIMIT);
  });

  it("개행·연속 공백은 한 칸으로 접어 단일 라인 유지", () => {
    const entry = formatConversationEntry({
      at,
      channel: "cli",
      request: "여러\n줄\n\n요청",
      response: "여러\t칸   응답",
    });
    expect(entry).not.toContain("\n");
    expect(entry).toContain('"여러 줄 요청"');
    expect(entry).toContain("여러 칸 응답");
  });
});

describe("dailyLogFileName", () => {
  it("YYYY-MM-DD.md 로컬 날짜", () => {
    expect(dailyLogFileName(new Date(2026, 6, 5))).toBe("2026-07-05.md");
    expect(dailyLogFileName(new Date(2026, 0, 1))).toBe("2026-01-01.md");
  });
});

// 2026-09-28 — `/clear`가 끊은 대화가 일일 로그 주입으로 되살아나던 문제(TC-CHAT-04).
describe("dailyLogAfterReset — /clear 이후 주입할 일일 로그", () => {
  const LOG = [
    "# 2026-09-28",
    "",
    "- 09:47 [cli] chat: \"내 별명은 토끼\" → 알겠어요",
    "- 09:48 [note] 사용자 별명: 토끼",
    "  이어지는 note 둘째 줄",
    "- 09:50 [cli] chat: \"새 대화\" → 네",
  ].join("\n");
  const day = new Date(2026, 8, 28, 12, 0);
  const resetAt = new Date(2026, 8, 28, 9, 48, 30);

  it("리셋 당일은 리셋 시각(분) 뒤 엔트리만 — 같은 분과 그 연속 행은 제외", async () => {
    const { dailyLogAfterReset } = await import("../../../src/core/projects/daily-log.js");
    const out = dailyLogAfterReset(LOG, day, resetAt);
    expect(out).toBe("- 09:50 [cli] chat: \"새 대화\" → 네");
  });

  it("리셋 이전 날짜의 로그는 통째로 제외 — 다음 날 '어제 로그'로 되살아나지 않는다", async () => {
    const { dailyLogAfterReset } = await import("../../../src/core/projects/daily-log.js");
    expect(dailyLogAfterReset(LOG, new Date(2026, 8, 27, 12, 0), resetAt)).toBeUndefined();
  });

  it("리셋 이후 날짜의 로그는 그대로", async () => {
    const { dailyLogAfterReset } = await import("../../../src/core/projects/daily-log.js");
    expect(dailyLogAfterReset(LOG, new Date(2026, 8, 29, 8, 0), resetAt)).toBe(LOG);
  });

  it("남는 엔트리가 없으면 undefined", async () => {
    const { dailyLogAfterReset } = await import("../../../src/core/projects/daily-log.js");
    expect(dailyLogAfterReset(LOG, day, new Date(2026, 8, 28, 23, 59))).toBeUndefined();
  });
});

// 2026-10-13 — 일일 로그 줄의 표지는 영어 (design §5 N5).
describe("일일 로그 줄의 표지", () => {
  it("N5 새 줄의 표지는 chat: 이고 요청·응답 글자는 그대로다 — 그 밖에 한글이 없다", () => {
    const entry = formatConversationEntry({ at: new Date(2026, 9, 13, 9, 5), channel: "telegram", request: "오늘 일정 알려줘", response: "회의 두 건" });
    expect(entry).toBe('- 09:05 [telegram] chat: "오늘 일정 알려줘" → 회의 두 건');
    expect(entry.replace("오늘 일정 알려줘", "").replace("회의 두 건", "")).not.toMatch(/[가-힣]/);
  });

  it("N5 옛 표지(대화:)의 줄이 섞인 로그도 /clear 뒤 자르기가 똑같이 된다 — 표지를 읽는 코드가 없다", async () => {
    const { dailyLogAfterReset } = await import("../../../src/core/projects/daily-log.js");
    const log = ["# 2026-10-13", "", '- 09:47 [cli] 대화: "옛 줄" → 네', '- 09:50 [cli] chat: "새 줄" → 네', '- 09:55 [cli] 대화: "옛 줄 둘" → 네'].join("\n");
    const out = dailyLogAfterReset(log, new Date(2026, 9, 13, 12, 0), new Date(2026, 9, 13, 9, 48, 30));
    expect(out).toBe('- 09:50 [cli] chat: "새 줄" → 네\n- 09:55 [cli] 대화: "옛 줄 둘" → 네');
  });
});

describe("항목 필드 상한 1,000자 경계 (일일 요약 D5)", () => {
  const at = new Date(2026, 6, 5, 14, 32);
  const fieldOf = (text: string): string => {
    const entry = formatConversationEntry({ at, channel: "cli", request: text, response: "ok" });
    return entry.match(/"(.*)" →/)![1]!;
  };

  it("999·1,000자는 그대로, 1,001자는 1,000자로 잘리고 말줄임이 붙는다", () => {
    expect(ENTRY_FIELD_LIMIT).toBe(1000);
    expect(fieldOf("a".repeat(999))).toBe("a".repeat(999));
    expect(fieldOf("a".repeat(1000))).toBe("a".repeat(1000));
    const cut = fieldOf("a".repeat(1001));
    expect(cut).toHaveLength(1000);
    expect(cut.endsWith("…")).toBe(true);
  });
});

describe("tailEntries — 주입할 로그 꼬리 (일일 요약 D5·D6)", () => {
  const entry = (i: number): string => `- 09:${String(i).padStart(2, "0")} [cli] chat: "q${String(i)}" → a${String(i)}`;
  const log = (count: number): string => `# 2026-10-17\n\n${Array.from({ length: count }, (_, i) => entry(i)).join("\n")}\n`;

  it("T1 항목 20개에서 n=12 면 마지막 12개만, 원래 순서로", () => {
    const out = tailEntries(log(20), 12, INJECT_ENTRY_MAX_CHARS).split("\n");
    expect(out).toHaveLength(12);
    expect(out[0]).toBe(entry(8));
    expect(out[11]).toBe(entry(19));
  });

  it("T2 항목이 n 보다 적으면 전부", () => {
    expect(tailEntries(log(5), 12, INJECT_ENTRY_MAX_CHARS).split("\n")).toHaveLength(5);
  });

  it("T3 여러 줄 항목은 중간에서 쪼개지지 않는다", () => {
    const text = `# 2026-10-17\n\n${entry(1)}\n- 09:02 [cli] chat: "표" → 첫 줄\n  둘째 줄\n  셋째 줄\n${entry(3)}\n`;
    expect(tailEntries(text, 2, INJECT_ENTRY_MAX_CHARS)).toBe(`- 09:02 [cli] chat: "표" → 첫 줄\n  둘째 줄\n  셋째 줄\n${entry(3)}`);
  });

  it("T4 [note] 줄도 항목 하나로 세고 내용을 보존한다", () => {
    const text = `# 2026-10-17\n\n${entry(1)}\n- 09:05 [note] 내일 확인할 것\n${entry(6)}\n`;
    expect(tailEntries(text, 2, INJECT_ENTRY_MAX_CHARS)).toBe(`- 09:05 [note] 내일 확인할 것\n${entry(6)}`);
  });

  it("T5 1,000자 항목은 400자 이하로 잘린다", () => {
    const long = `- 09:00 [cli] chat: "${"가".repeat(1000)}" → 네`;
    const out = tailEntries(`# 2026-10-17\n\n${long}\n`, 12, INJECT_ENTRY_MAX_CHARS);
    expect(out.length).toBeLessThanOrEqual(400);
    expect(out.endsWith("…")).toBe(true);
  });

  it("T6 제목 줄은 항목이 아니고, 빈 로그는 빈 문자열이다", () => {
    expect(tailEntries("# 2026-10-17\n\n", 12, INJECT_ENTRY_MAX_CHARS)).toBe("");
    expect(tailEntries("", 12, INJECT_ENTRY_MAX_CHARS)).toBe("");
    expect(tailEntries(log(1), 12, INJECT_ENTRY_MAX_CHARS)).toBe(entry(0));
  });
});

// T-1151: 이 대화의 채널 항목은 대화 기록과 같은 내용이라 프롬프트에서 뺀다.
describe("withoutChannelEntries — 이 대화와 같은 채널의 항목 빼기 (T-1151)", () => {
  const LOG = [
    "# 2026-11-09",
    "",
    '- 09:00 [cli] chat: "CLI_첫" → 네',
    '- 09:10 [telegram] chat: "TG_하나" → 네',
    "  이어지는 응답 줄",
    '- 09:20 [cli] chat: "CLI_둘" → 여러 줄',
    "  CLI_둘_이어짐",
    "- 09:30 [note] 메모_하나",
  ].join("\n");

  it("DL-DEDUP-1 같은 채널 항목만 빠지고 다른 채널은 순서대로 남는다", () => {
    const out = withoutChannelEntries(LOG, "cli");
    expect(out).not.toContain("CLI_첫");
    expect(out).not.toContain("CLI_둘");
    expect(out).not.toContain("CLI_둘_이어짐");
    expect(out).toContain('- 09:10 [telegram] chat: "TG_하나" → 네\n  이어지는 응답 줄');
    expect(out.indexOf("TG_하나")).toBeLessThan(out.indexOf("메모_하나"));
  });

  it("DL-DEDUP-2 [note] 항목은 남는다 — 라벨이 note 여도 대화 항목만 뺀다", () => {
    expect(withoutChannelEntries(LOG, "cli")).toContain("- 09:30 [note] 메모_하나");
    expect(withoutChannelEntries(LOG, "note")).toContain("- 09:30 [note] 메모_하나");
  });

  it("DL-DEDUP-3 채널을 모르면 그대로 돌려준다", () => {
    expect(withoutChannelEntries(LOG, undefined)).toBe(LOG);
  });

  it("DL-DEDUP-4 남는 항목이 없으면 제목 줄만 남기지 않고 빈 문자열", () => {
    const onlyCli = ["# 2026-11-09", "", '- 09:00 [cli] chat: "A" → 네'].join("\n");
    expect(withoutChannelEntries(onlyCli, "cli")).toBe("");
  });

  // T-1731: 옛 [ws] 줄을 cli 로 읽던 길은 걷었다 — [ws] 는 다른 이름의 채널일 뿐이다.
  const MIXED = [
    "# 2026-11-09",
    "",
    '- 08:00 [ws] chat: "WS_옛줄" → 여러 줄',
    "  WS_옛줄_이어짐",
    '- 08:30 [telegram] chat: "TG_하나" → 네',
    "  TG_이어짐",
    '- 09:00 [cli] chat: "CLI_새줄" → 네',
    '- 09:10 [wsx] chat: "WSX_줄" → 네',
    '- 09:20 [clix] chat: "CLIX_줄" → 네',
    "- 09:30 [note] 메모_하나",
  ].join("\n");

  it("ws-not-cli cli 로 거르면 [cli] 항목만 빠지고 옛 [ws] 항목은 이어지는 줄까지 남는다", () => {
    const out = withoutChannelEntries(MIXED, "cli");
    expect(out).not.toContain("CLI_새줄");
    for (const kept of ["WS_옛줄", "WS_옛줄_이어짐"]) expect(out).toContain(kept);
    expect(out).toContain('- 08:30 [telegram] chat: "TG_하나" → 네\n  TG_이어짐');
    expect(out.indexOf("TG_하나")).toBeLessThan(out.indexOf("메모_하나"));
  });

  it("T-1610 다른 채널로 거르면 [cli]·[ws] 항목은 남는다", () => {
    const out = withoutChannelEntries(MIXED, "telegram");
    expect(out).not.toContain("TG_하나");
    expect(out).not.toContain("TG_이어짐");
    for (const kept of ["WS_옛줄", "WS_옛줄_이어짐", "CLI_새줄", "메모_하나"]) expect(out).toContain(kept);
  });

  it("T-1610 [wsx]·[clix]·[note] 는 남는다", () => {
    const out = withoutChannelEntries(MIXED, "cli");
    for (const kept of ["WSX_줄", "CLIX_줄", "- 09:30 [note] 메모_하나"]) expect(out).toContain(kept);
  });

  it("DL-DEDUP-5 formatConversationEntry 가 쓴 줄을 그 채널로 거른다", () => {
    const entry = formatConversationEntry({ at: new Date(2026, 10, 9, 9, 5), channel: "telegram", request: "R", response: "S" });
    expect(withoutChannelEntries(`# 2026-11-09\n\n${entry}`, "telegram")).toBe("");
    expect(withoutChannelEntries(`# 2026-11-09\n\n${entry}`, "cli")).toContain(entry);
  });
});

describe("distillSummaryFileName — memory/distill/ 의 증류 기록 이름 (D2)", () => {
  it("C1 로컬 시각의 YYYY-MM-DD-HHmmss.md — 월·일·시·분·초를 0 으로 채운다", () => {
    expect(distillSummaryFileName(new Date(2026, 9, 18, 9, 5, 7))).toBe("2026-10-18-090507.md");
    expect(distillSummaryFileName(new Date(2026, 0, 2, 0, 0, 0))).toBe("2026-01-02-000000.md");
  });

  it("C2 같은 시각이면 같은 이름 — 입력만으로 정해진다", () => {
    const at = new Date(2026, 9, 18, 23, 59, 59);
    expect(distillSummaryFileName(at)).toBe(distillSummaryFileName(new Date(at.getTime())));
  });

  it("C3 이름의 문자열 정렬이 시간 순서와 같다", () => {
    const times = [
      new Date(2026, 11, 31, 23, 59, 59),
      new Date(2026, 0, 1, 0, 0, 1),
      new Date(2026, 9, 18, 9, 5, 7),
      new Date(2026, 9, 18, 10, 0, 0),
    ];
    const byTime = [...times].sort((a, b) => a.getTime() - b.getTime()).map(distillSummaryFileName);
    expect(times.map(distillSummaryFileName).sort()).toEqual(byTime);
  });
});

describe("localDayKey — 날짜 키 한 곳 (T-554 D9·T10)", () => {
  const cases: Array<[string, Date]> = [
    ["자정 직전", new Date(2026, 6, 5, 23, 59, 59, 999)],
    ["자정 직후", new Date(2026, 6, 6, 0, 0, 0, 0)],
    ["연말", new Date(2026, 11, 31, 23, 30)],
  ];

  it.each(cases)("T10 C9 %s: 파일 이름에서 .md 를 뗀 값과 같다", (_label, date) => {
    expect(localDayKey(date)).toBe(dailyLogFileName(date).replace(/\.md$/, ""));
  });

  it("T10 로컬 달력 날짜를 YYYY-MM-DD 로 쓴다", () => {
    expect(localDayKey(new Date(2026, 6, 5, 23, 59, 59, 999))).toBe("2026-07-05");
    expect(localDayKey(new Date(2026, 6, 6, 0, 0, 0, 0))).toBe("2026-07-06");
    expect(localDayKey(new Date(2026, 11, 31, 23, 30))).toBe("2026-12-31");
  });
});
