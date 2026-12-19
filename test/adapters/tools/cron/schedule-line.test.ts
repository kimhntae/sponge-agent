// 승인 창의 일정 줄(T-158) — 사용자는 한국어·현지 시각으로 읽고, 같은 시각을 두 번 보지 않는다. 시간대는 주입해 고정한다.
import { describe, expect, it } from "vitest";
import { buildScheduleLine, formatNextRun, formatScheduleMoment } from "../../../../src/adapters/tools/cron/schedule-line.js";
import { processTimeZone } from "../../../../src/platform/locale/os-time-zone.js";
import { CATALOGS } from "../../../../src/contracts/copy/catalogs.js";
import type { CronRegistrationSchedule } from "../../../../src/contracts/cron/registrar.js";

const AT = "2026-10-22T06:50:00.000Z";
const ONCE: CronRegistrationSchedule = { kind: "at", at: AT };
const EVERY: CronRegistrationSchedule = { kind: "cron", expr: "18 22 * * *" };
const EVERY_NY: CronRegistrationSchedule = { kind: "cron", expr: "18 22 * * *", tz: "America/New_York" };
const NEXT_MS = Date.parse("2026-10-23T02:18:00.000Z");
const count = (text: string, part: string): number => text.split(part).length - 1;

describe("buildScheduleLine", () => {
  it("S1 한 번, ko — 현지 시각 하나, ISO·영어 조각·다음 실행 없음", () => {
    const line = buildScheduleLine({ schedule: ONCE, nextRunAtMs: Date.parse(AT), locale: "ko", timeZone: "Asia/Seoul" });
    expect(line).toBe(CATALOGS.ko.cronSchedule.once.replace("{{when}}", "2026-10-22 15:50 (Asia/Seoul)"));
    expect(count(line, "2026-10-22 15:50 (Asia/Seoul)")).toBe(1);
    for (const gone of ["T06:50", "Z", ".000", "once at", "next run", "다음 실행"]) expect(line).not.toContain(gone);
  });

  it("S2 한 번, en — 한글 없음", () => {
    const line = buildScheduleLine({ schedule: ONCE, nextRunAtMs: Date.parse(AT), locale: "en", timeZone: "Asia/Seoul" });
    expect(line).toBe(CATALOGS.en.cronSchedule.once.replace("{{when}}", "2026-10-22 15:50 (Asia/Seoul)"));
    expect(line).not.toMatch(/[가-힣]/);
    expect(line).not.toContain("T06:50");
  });

  it("S3 반복에 tz 가 있으면 주입한 시간대보다 이긴다", () => {
    const line = buildScheduleLine({ schedule: EVERY_NY, nextRunAtMs: NEXT_MS, locale: "ko", timeZone: "Asia/Seoul" });
    expect(line).toContain("2026-10-22 22:18 (America/New_York)");
    expect(line).toContain('"18 22 * * *"');
    expect(line).toContain("반복");
    expect(line).toContain("다음 실행");
  });

  it("S4 반복에 tz 가 없으면 주입한 시간대", () => {
    const line = buildScheduleLine({ schedule: EVERY, nextRunAtMs: NEXT_MS, locale: "ko", timeZone: "Asia/Seoul" });
    expect(line).toContain("2026-10-23 11:18 (Asia/Seoul)");
  });

  it("S5 한 번짜리는 주입한 시간대로 쓴다", () => {
    const line = buildScheduleLine({ schedule: ONCE, nextRunAtMs: Date.parse(AT), locale: "ko", timeZone: "America/New_York" });
    expect(line).toContain("2026-10-22 02:50 (America/New_York)");
  });

  it("S6 다음 실행 시각이 없으면 알 수 없다고 말하고 undefined·NaN 은 새지 않는다", () => {
    for (const locale of ["ko", "en"] as const) {
      const line = buildScheduleLine({ schedule: EVERY, nextRunAtMs: undefined, locale, timeZone: "Asia/Seoul" });
      expect(line).toBe(CATALOGS[locale].cronSchedule.noNextRun.replace("{{expr}}", "18 22 * * *"));
      for (const bad of ["undefined", "NaN", "Invalid"]) expect(line).not.toContain(bad);
      expect(line).toContain('"18 22 * * *"');
    }
  });

  it("S11 시간대 약어가 아니라 IANA 이름", () => {
    const lines = [
      buildScheduleLine({ schedule: ONCE, nextRunAtMs: Date.parse(AT), locale: "ko", timeZone: "Asia/Seoul" }),
      buildScheduleLine({ schedule: EVERY_NY, nextRunAtMs: NEXT_MS, locale: "ko" }),
    ];
    for (const line of lines) for (const abbr of ["KST", "EST", "EDT", "GMT+"]) expect(line).not.toContain(abbr);
  });

  it("S12 어느 경우에도 한 줄", () => {
    const inputs = [
      { schedule: ONCE, nextRunAtMs: Date.parse(AT) },
      { schedule: EVERY, nextRunAtMs: NEXT_MS },
      { schedule: EVERY, nextRunAtMs: undefined },
    ];
    for (const input of inputs) {
      for (const locale of ["ko", "en"] as const) {
        expect(buildScheduleLine({ ...input, locale, timeZone: "Asia/Seoul" })).not.toMatch(/\n/);
      }
    }
  });
});

describe("formatScheduleMoment", () => {
  it("S7 자정은 24 시가 아니라 00 시이고 날짜가 넘어간다", () => {
    expect(formatScheduleMoment(Date.parse("2026-10-22T15:00:00.000Z"), "Asia/Seoul")).toBe("2026-10-23 00:00 (Asia/Seoul)");
  });

  it("S8 한 자리 월·일·시·분은 0 으로 채운다", () => {
    expect(formatScheduleMoment(Date.parse("2026-01-05T00:05:00.000Z"), "Asia/Seoul")).toBe("2026-01-05 09:05 (Asia/Seoul)");
  });

  it("S9 오후도 24 시간제", () => {
    const text = formatScheduleMoment(Date.parse("2026-10-22T13:07:00.000Z"), "UTC");
    expect(text).toBe("2026-10-22 13:07 (UTC)");
    expect(text).not.toMatch(/PM|오후/);
  });

  it("S10 시간대를 안 주면 실행 환경 기본 시간대의 이름을 괄호에 쓴다", () => {
    const text = formatScheduleMoment(Date.parse("2026-10-22T06:50:00.000Z"));
    expect(text).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \(.+\)$/);
    expect(text.endsWith(`(${Intl.DateTimeFormat().resolvedOptions().timeZone})`)).toBe(true);
  });
});

describe("formatNextRun — 모델이 읽는 다음 실행 시각 (T-193)", () => {
  const utc = (iso: string) => Date.parse(iso);

  it("F1 기본 형식", () => {
    expect(formatNextRun(Date.UTC(2026, 9, 27, 0, 0), "Asia/Seoul")).toBe("2026-10-27 (Tue) 09:00 UTC+09:00");
  });
  it("F2 자정을 넘기면 날짜·요일이 현지 기준이다 (T-187 모양)", () => {
    expect(formatNextRun(utc("2026-10-26T15:30:00Z"), "Asia/Seoul")).toBe("2026-10-27 (Tue) 00:30 UTC+09:00");
  });
  it("F3 음수 오프셋은 전날로 간다", () => {
    expect(formatNextRun(utc("2026-10-27T02:00:00Z"), "America/New_York")).toBe("2026-10-26 (Mon) 22:00 UTC-04:00");
  });
  it("F4 오프셋은 그 순간 기준이다 (11/1 서머타임 해제 뒤)", () => {
    expect(formatNextRun(utc("2026-11-02T14:00:00Z"), "America/New_York")).toBe("2026-11-02 (Mon) 09:00 UTC-05:00");
  });
  it("F5 30분 오프셋", () => {
    expect(formatNextRun(utc("2026-10-27T00:00:00Z"), "Asia/Kolkata")).toBe("2026-10-27 (Tue) 05:30 UTC+05:30");
  });
  it("F6·F7 0 오프셋과 두 자리 채움", () => {
    expect(formatNextRun(utc("2026-10-27T00:00:00Z"), "UTC")).toMatch(/^2026-10-27 \(Tue\) 00:00 UTC[+-]00:00$/);
    expect(formatNextRun(utc("2026-01-05T00:05:00Z"), "UTC")).toMatch(/^2026-01-05 \(Mon\) 00:05 /);
  });
  it("F8 요일 7종은 영문 3글자", () => {
    const days = ["10-26", "10-27", "10-28", "10-29", "10-30", "10-31", "11-01"].map((d) =>
      formatNextRun(utc(`2026-${d}T12:00:00Z`), "UTC").slice(12, 15),
    );
    expect(days).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
  });
  it("F9 시간대를 생략하면 프로세스 시간대다", () => {
    const ms = utc("2026-10-27T00:00:00Z");
    expect(formatNextRun(ms)).toBe(formatNextRun(ms, Intl.DateTimeFormat().resolvedOptions().timeZone));
  });
  it("F10 ISO 흔적이 없다", () => {
    const text = formatNextRun(utc("2026-10-27T00:00:00Z"), "Asia/Seoul");
    expect(text).not.toMatch(/\d{2}:\d{2}:\d{2}|T\d{2}:|Z$|\.000/);
  });
});

describe("processTimeZone — 도구 어댑터의 프로세스 존 폴백 한 곳 (T-551 C8)", () => {
  const runtimeZone = new Intl.DateTimeFormat("en-US").resolvedOptions().timeZone;

  it("Z1 주입한 존이 있으면 그것", () => {
    expect(processTimeZone("Asia/Seoul")).toBe("Asia/Seoul");
  });

  it("Z2 주입이 없으면 프로세스가 도는 존 — 승인 창 시각과 모델용 다음 실행이 같은 존을 쓴다", () => {
    expect(processTimeZone()).toBe(runtimeZone);
    expect(formatScheduleMoment(NEXT_MS)).toBe(formatScheduleMoment(NEXT_MS, runtimeZone));
    expect(formatNextRun(NEXT_MS)).toBe(formatNextRun(NEXT_MS, runtimeZone));
  });
});
