/**
 * 현지 날짜·요일·시각 분해와 UTC 오프셋 표기 — 시간대는 항상 인자 (T-187, run 20261026_system-jobs-history-local-date §5 LC·UO).
 */
import { describe, expect, it } from "vitest";
import { formatLateRunHeaderLine, formatLateRunNotice } from "../../../src/app/cron/late-run.js";
import { formatModelMoment, localClockParts, utcOffset } from "../../../src/core/time/local-clock.js";
import { formatNextRun } from "../../../src/adapters/tools/cron/schedule-line.js";

const ms = (iso: string): number => Date.parse(iso);

describe("localClockParts", () => {
  it("LC-01 본 결함 순간 — UTC 10-18 22:41 은 서울 10-19 Monday 07:41", () => {
    expect(localClockParts(ms("2026-10-18T22:41:00Z"), "Asia/Seoul")).toEqual({
      year: "2026",
      month: "10",
      day: "19",
      weekday: "Monday",
      hour: "07",
      minute: "41",
    });
  });

  it("LC-02 자정은 24 가 아니라 00", () => {
    const p = localClockParts(ms("2026-10-18T15:00:00Z"), "Asia/Seoul");
    expect([p.year, p.month, p.day, p.weekday, p.hour, p.minute]).toEqual(["2026", "10", "19", "Monday", "00", "00"]);
  });

  it("LC-03 두 자리 채움", () => {
    const p = localClockParts(ms("2026-01-05T03:07:00Z"), "UTC");
    expect([p.month, p.day, p.hour, p.minute, p.weekday]).toEqual(["01", "05", "03", "07", "Monday"]);
  });

  it("LC-04 서쪽 시간대는 날짜가 뒤로 간다", () => {
    const p = localClockParts(ms("2026-10-19T02:30:00Z"), "America/New_York");
    expect([p.year, p.month, p.day, p.weekday, p.hour, p.minute]).toEqual(["2026", "10", "18", "Sunday", "22", "30"]);
  });

  it("LC-05 초는 버린다(올림 없음)", () => {
    const p = localClockParts(ms("2026-10-18T22:41:59.999Z"), "Asia/Seoul");
    expect(`${p.hour}:${p.minute}`).toBe("07:41");
  });

  it("LC-06 late-run — 시간대 생략과 프로세스 시간대 명시의 출력이 같다", () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    for (const [scheduledAtMs, firedAtMs] of [
      [ms("2026-10-08T13:18:00Z"), ms("2026-10-08T15:01:00Z")],
      [ms("2026-12-31T23:55:00Z"), ms("2027-01-01T00:20:00Z")],
      [ms("2026-03-08T06:30:00Z"), ms("2026-03-09T09:45:00Z")],
    ] as const) {
      const late = { scheduledAtMs, firedAtMs };
      expect(formatLateRunNotice(late)).toBe(formatLateRunNotice(late, zone));
      expect(formatLateRunHeaderLine(late, "en")).toBe(formatLateRunHeaderLine(late, "en", zone));
    }
  });
});

describe("utcOffset", () => {
  const anyMoment = ms("2026-10-26T00:00:00Z");

  it("UO-01 Asia/Seoul → +09:00", () => {
    expect(utcOffset(anyMoment, "Asia/Seoul")).toBe("+09:00");
  });

  it("UO-02 UTC → +00:00 (Intl 의 GMT 단독도)", () => {
    expect(utcOffset(anyMoment, "UTC")).toBe("+00:00");
    expect(utcOffset(anyMoment, "Etc/GMT")).toBe("+00:00");
  });

  it("UO-03 New_York 여름 → -04:00", () => {
    expect(utcOffset(ms("2026-07-01T12:00:00Z"), "America/New_York")).toBe("-04:00");
  });

  it("UO-04 New_York 겨울 → -05:00", () => {
    expect(utcOffset(ms("2026-12-01T12:00:00Z"), "America/New_York")).toBe("-05:00");
  });

  it("UO-05 Asia/Kolkata → +05:30", () => {
    expect(utcOffset(anyMoment, "Asia/Kolkata")).toBe("+05:30");
  });

  it("UO-06 Asia/Kathmandu → +05:45", () => {
    expect(utcOffset(anyMoment, "Asia/Kathmandu")).toBe("+05:45");
  });
});

describe("formatModelMoment (T-229)", () => {
  const at = Date.parse("2026-10-26T15:30:00Z");

  it("T-229 FM-01 formatNextRun 과 바이트 동일 — 서울·뉴욕·UTC", () => {
    for (const zone of ["Asia/Seoul", "America/New_York", "UTC"]) {
      expect(formatModelMoment(at, zone)).toBe(formatNextRun(at, zone));
    }
  });

  it("T-229 FM-02 형식 — 날짜 (요일) 시:분 UTC 오프셋", () => {
    expect(formatModelMoment(at, "Asia/Seoul")).toBe("2026-10-27 (Tue) 00:30 UTC+09:00");
  });

  it("T-229 FM-03 오프셋 0 은 +00:00", () => {
    expect(formatModelMoment(Date.parse("2026-01-01T00:00:00Z"), "UTC")).toBe("2026-01-01 (Thu) 00:00 UTC+00:00");
  });
});
