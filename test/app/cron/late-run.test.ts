// 2026-10-09 — 늦은 실행 판정·문구 (journal 20261009_cron-scheduled-at, design §5).
// 글자 단위 기대값은 `timeZone`을 넘겨 고정한다 — 실행 환경의 시간대에 기대지 않는다.
import { describe, expect, it } from "vitest";
import {
  LATE_RUN_THRESHOLD_MS,
  carryScheduledAtMs,
  formatLateDuration,
  formatLateRunHeaderLine,
  formatLateRunNotice,
  prependLateRunNotice,
  resolveLateRun,
} from "../../../src/app/cron/late-run.js";

const SEOUL = "Asia/Seoul";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** 2026-10-08(목) 22:18:00 KST */
const SCHEDULED = Date.parse("2026-10-08T22:18:00+09:00");
/** 2026-10-09(금) 00:01:47 KST — 맥이 깨어나 실제로 발화한 시각 */
const FIRED = Date.parse("2026-10-09T00:01:47+09:00");
const G4 = { scheduledAtMs: SCHEDULED, firedAtMs: FIRED };

describe("resolveLateRun — 5분 경계", () => {
  it("LR-01 4분 59초 늦으면 늦은 실행이 아니다", () => {
    expect(resolveLateRun(SCHEDULED, SCHEDULED + 299_000)).toBeUndefined();
  });

  it("LR-02 정확히 5분 늦으면 늦은 실행이다", () => {
    expect(resolveLateRun(SCHEDULED, SCHEDULED + 300_000)).toEqual({
      scheduledAtMs: SCHEDULED,
      firedAtMs: SCHEDULED + 300_000,
    });
  });

  it("LR-03 5분 1초 늦으면 늦은 실행이다", () => {
    expect(resolveLateRun(SCHEDULED, SCHEDULED + 301_000)).toBeDefined();
  });

  it("LR-04 지연이 0이거나 음수(시계 되감김)거나 예정 시각을 모르면 늦은 실행이 아니다", () => {
    expect(resolveLateRun(SCHEDULED, SCHEDULED)).toBeUndefined();
    expect(resolveLateRun(SCHEDULED, SCHEDULED - HOUR)).toBeUndefined();
    expect(resolveLateRun(undefined, FIRED)).toBeUndefined();
  });

  it("LR-05 임계값은 5분이다", () => {
    expect(LATE_RUN_THRESHOLD_MS).toBe(300_000);
  });
});

describe("문구", () => {
  it("LR-10 에이전트 안내에 예정 시각·지연·실행 시각·기준 날짜가 들어간다", () => {
    const notice = formatLateRunNotice(G4, SEOUL);
    expect(notice).toBe(
      "[Scheduled run notice] This job was scheduled for 2026-10-08 (Thursday) 22:18 but is running 1 hour 43 minutes late, at " +
        '2026-10-09 (Friday) 00:01. Read expressions such as "today" and "now" in the instruction below ' +
        "as of the scheduled time (2026-10-08).",
    );
    for (const part of ["2026-10-08 (Thursday) 22:18", "1 hour 43 minutes", "2026-10-09 (Friday) 00:01", "as of the scheduled time (2026-10-08)"]) {
      expect(notice).toContain(part);
    }
    expect(prependLateRunNotice("브리핑 해줘", G4, SEOUL)).toBe(`${notice}\n\n브리핑 해줘`);
  });

  it("LR-11 원래 메시지는 앞뒤 공백·개행까지 그대로 이어진다", () => {
    const original = "  첫 줄\n둘째 줄\n\n";
    const message = prependLateRunNotice(original, G4, SEOUL);
    expect(message.endsWith(`\n\n${original}`)).toBe(true);
    expect(message.slice(formatLateRunNotice(G4, SEOUL).length)).toBe(`\n\n${original}`);
  });

  it("LR-12 머리말 둘째 줄은 예약·발화 시각과 지연을 적는다", () => {
    expect(formatLateRunHeaderLine(G4, "ko", SEOUL)).toBe("(10-08 22:18 예약 · 10-09 00:01 실행 — 1시간 43분 늦음)");
  });

  it("LR-13 시각은 초를 올림하지 않는다", () => {
    const fired = Date.parse("2026-10-09T00:01:59.999+09:00");
    expect(formatLateRunHeaderLine({ scheduledAtMs: SCHEDULED, firedAtMs: fired }, "ko", SEOUL)).toContain("10-09 00:01 실행");
  });

  it("LR-17 지연은 벽시계 차가 아니라 실제 경과 시간이다 (서머타임 종료일)", () => {
    const tz = "America/Los_Angeles";
    const scheduled = Date.parse("2026-11-01T00:30:00-07:00"); // 00:30 PDT
    const fired = Date.parse("2026-11-01T01:30:00-08:00"); // 01:30 PST — 벽시계로는 1시간 뒤, 실제로는 2시간 뒤
    expect(formatLateRunHeaderLine({ scheduledAtMs: scheduled, firedAtMs: fired }, "ko", tz)).toBe(
      "(11-01 00:30 예약 · 11-01 01:30 실행 — 2시간 늦음)",
    );
  });

  it("시간대를 생략하면 프로세스 로컬 시간대로 적는다", () => {
    const two = (n: number): string => String(n).padStart(2, "0");
    const clock = (ms: number): string => {
      const d = new Date(ms);
      return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
    };
    expect(formatLateRunHeaderLine(G4, "ko")).toBe(`(${clock(SCHEDULED)} 예약 · ${clock(FIRED)} 실행 — 1시간 43분 늦음)`);
  });
});

describe("formatLateDuration", () => {
  it("LR-14 분 단위 — 초는 버린다", () => {
    expect(formatLateDuration(5 * MIN, "ko")).toBe("5분");
    expect(formatLateDuration(5 * MIN + 59_000, "ko")).toBe("5분");
    expect(formatLateDuration(59 * MIN + 59_000, "ko")).toBe("59분");
  });

  it("LR-15 시간+분 — 0분은 적지 않는다", () => {
    expect(formatLateDuration(HOUR + 43 * MIN + 47_000, "ko")).toBe("1시간 43분");
    expect(formatLateDuration(23 * HOUR + 59 * MIN, "ko")).toBe("23시간 59분");
    expect(formatLateDuration(HOUR, "ko")).toBe("1시간");
  });

  it("LR-16 일+시간 — 분은 버리고 0시간은 적지 않는다", () => {
    expect(formatLateDuration(2 * DAY + 3 * HOUR + 20 * MIN, "ko")).toBe("2일 3시간");
    expect(formatLateDuration(DAY, "ko")).toBe("1일");
    expect(formatLateDuration(3 * DAY + 59 * MIN, "ko")).toBe("3일");
  });
});

describe("carryScheduledAtMs — 재시도와 새 회차", () => {
  const today = SCHEDULED;
  const tomorrow = SCHEDULED + DAY;

  it("LR-20 다음 발화가 다음 정기 회차와 같으면 새 회차다", () => {
    expect(carryScheduledAtMs({ current: today, nextRunAtMs: tomorrow, naturalNextMs: tomorrow })).toBe(tomorrow);
  });

  it("LR-21 바빠서 60초 뒤로 미룬 재시도는 예정 시각을 유지한다", () => {
    expect(carryScheduledAtMs({ current: today, nextRunAtMs: today + MIN, naturalNextMs: tomorrow })).toBe(today);
  });

  it("LR-22 오류 뒤 백오프가 다음 정기 회차를 넘어가면 예정 시각을 유지한다", () => {
    const backoff = today + 15 * MIN;
    expect(carryScheduledAtMs({ current: today, nextRunAtMs: backoff, naturalNextMs: today + 5 * MIN })).toBe(today);
  });

  it("LR-23·LR-24 일일 잡의 오류 뒤 다음 발화가 내일 정기 회차면 어제가 아니라 내일이 예정 시각이다", () => {
    expect(carryScheduledAtMs({ current: today, nextRunAtMs: tomorrow, naturalNextMs: tomorrow })).toBe(tomorrow);
  });

  it("LR-25 정기 회차가 없는 at 잡의 재시도는 예정 시각을 유지한다", () => {
    expect(carryScheduledAtMs({ current: today, nextRunAtMs: today + MIN, naturalNextMs: undefined })).toBe(today);
  });

  it("다음 발화가 없으면 예정 시각도 없다", () => {
    expect(carryScheduledAtMs({ current: today, nextRunAtMs: undefined, naturalNextMs: undefined })).toBeUndefined();
  });
});

// 2026-10-13 — 모델이 읽는 안내만 영어, 사용자가 보는 결과 꼬리말은 그대로 (design §5 L1·L2, D12).
describe("늦은 실행 — 모델용 안내는 영어, 사용자 꼬리말은 그대로", () => {
  const HANGUL = /[가-힣]/;
  const at = (iso: string): number => Date.parse(iso);

  it.each([
    ["한 시간 미만", "2026-10-13T09:00:00+09:00", "2026-10-13T09:07:00+09:00", "7 minutes late", "2026-10-13 (Tuesday) 09:00", "2026-10-13 (Tuesday) 09:07"],
    ["하루 미만", "2026-10-13T09:00:00+09:00", "2026-10-13T12:20:00+09:00", "3 hours 20 minutes late", "2026-10-13 (Tuesday) 09:00", "2026-10-13 (Tuesday) 12:20"],
    ["며칠", "2026-10-13T09:00:00+09:00", "2026-10-15T12:20:00+09:00", "2 days 3 hours late", "2026-10-13 (Tuesday) 09:00", "2026-10-15 (Thursday) 12:20"],
  ])("L2 %s 늦은 실행의 안내 — 영어 기간·영어 요일·예정 시각·실행 시각·기준 날짜", (_label, scheduled, fired, late, scheduledText, firedText) => {
    const notice = formatLateRunNotice({ scheduledAtMs: at(scheduled), firedAtMs: at(fired) }, SEOUL);
    expect(notice).not.toMatch(HANGUL);
    for (const part of [late, scheduledText, firedText, "as of the scheduled time (2026-10-13)"]) expect(notice).toContain(part);
    expect(notice.startsWith("[Scheduled run notice] ")).toBe(true);
  });

  it("L2 단수는 단수로 적는다 — 1 minute · 1 hour · 1 day", () => {
    const late = (ms: number) => formatLateRunNotice({ scheduledAtMs: SCHEDULED, firedAtMs: SCHEDULED + ms }, SEOUL);
    expect(late(HOUR + MIN)).toContain("1 hour 1 minute late");
    expect(late(DAY + HOUR)).toContain("1 day 1 hour late");
    expect(late(DAY)).toContain("1 day late");
  });

  it("L2 원래 메시지는 공백·개행까지 그대로 뒤에 붙는다 — 한국어 지시도 그대로다", () => {
    const original = "  브리핑 해줘\n\n둘째 줄  ";
    const message = prependLateRunNotice(original, G4, SEOUL);
    expect(message).toBe(`${formatLateRunNotice(G4, SEOUL)}\n\n${original}`);
  });

  it("L1 사용자가 보는 결과 꼬리말은 한국어 표기 그대로다 — 기간 N일 N시간 N분", () => {
    expect(formatLateRunHeaderLine(G4, "ko", SEOUL)).toBe("(10-08 22:18 예약 · 10-09 00:01 실행 — 1시간 43분 늦음)");
    expect(formatLateDuration(2 * DAY + 3 * HOUR + 20 * MIN, "ko")).toBe("2일 3시간");
  });
});
