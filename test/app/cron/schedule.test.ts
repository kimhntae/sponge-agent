import { describe, it, expect } from "vitest";
import { parseAtScheduleMs, nextRunAfter } from "../../../src/app/cron/schedule.js";
import type { CronSchedule } from "../../../src/app/cron/types.js";

// 모든 케이스가 nowMs를 인자로 고정 주입한다 — fake timer·실제 시각 의존 0건.
const NOW = 1_000_000;

describe("parseAtScheduleMs", () => {
  it("B-01: 유효한 ISO 시각 → epoch ms", () => {
    const schedule: CronSchedule = { kind: "at", at: "2026-07-26T10:00:00Z" };
    expect(parseAtScheduleMs(schedule)).toBe(Date.parse("2026-07-26T10:00:00Z"));
  });

  it("B-02: 앞뒤 공백을 trim한다", () => {
    const padded: CronSchedule = { kind: "at", at: "  2026-07-26T10:00:00Z  " };
    expect(parseAtScheduleMs(padded)).toBe(Date.parse("2026-07-26T10:00:00Z"));
  });

  it("B-03: 과거 시각도 파싱한다 — 다운타임 중 놓친 잡 복구 판정용", () => {
    const past: CronSchedule = { kind: "at", at: "2020-01-01T00:00:00Z" };
    expect(parseAtScheduleMs(past)).toBe(Date.parse("2020-01-01T00:00:00Z"));
  });

  it("B-04: 파싱 불가 → undefined", () => {
    expect(parseAtScheduleMs({ kind: "at", at: "not-a-date" })).toBeUndefined();
    expect(parseAtScheduleMs({ kind: "at", at: "" })).toBeUndefined();
  });

  it("B-05: at이 아닌 스케줄 → undefined", () => {
    expect(parseAtScheduleMs({ kind: "every", everyMs: 60_000 })).toBeUndefined();
    expect(parseAtScheduleMs({ kind: "cron", expr: "* * * * *" })).toBeUndefined();
  });
});

describe("nextRunAfter — at 분기", () => {
  it("B-06: 미래 시각 → 그 시각", () => {
    const at = new Date(NOW + 60_000).toISOString();
    expect(nextRunAfter({ kind: "at", at }, NOW)).toBe(NOW + 60_000);
  });

  it("B-07: 과거 시각 → undefined", () => {
    const at = new Date(NOW - 1).toISOString();
    expect(nextRunAfter({ kind: "at", at }, NOW)).toBeUndefined();
  });

  it("B-08: nowMs와 정확히 같은 시각 → undefined (strict future)", () => {
    const at = new Date(NOW).toISOString();
    expect(nextRunAfter({ kind: "at", at }, NOW)).toBeUndefined();
  });

  it("B-09: 파싱 불가 → undefined", () => {
    expect(nextRunAfter({ kind: "at", at: "garbage" }, NOW)).toBeUndefined();
  });
});

describe("nextRunAfter — every 분기 (WARN-02)", () => {
  it("B-10: anchor 미지정 → nowMs 기준 한 주기 뒤", () => {
    expect(nextRunAfter({ kind: "every", everyMs: 60_000 }, NOW)).toBe(NOW + 60_000);
  });

  it("B-11: anchor === nowMs → 한 주기 뒤", () => {
    expect(
      nextRunAfter({ kind: "every", everyMs: 60_000, anchorMs: NOW }, NOW),
    ).toBe(NOW + 60_000);
  });

  // B-12·B-13이 WARN-02 그 자체다. 수정 전 코드는 ceil을 써서 정확히 배수일 때
  // nowMs를 그대로 돌려주고, scheduler의 due 판정(now >= nextRunAtMs)이 이를
  // 즉시 due로 보아 한 주기를 통째로 건너뛴다.
  it("B-12: elapsed가 everyMs의 정확한 1배수 → 다음 주기 (nowMs 아님)", () => {
    expect(
      nextRunAfter({ kind: "every", everyMs: 60_000, anchorMs: NOW - 60_000 }, NOW),
    ).toBe(NOW + 60_000);
  });

  it("B-13: elapsed가 everyMs의 정확한 5배수 → 다음 주기 (nowMs 아님)", () => {
    expect(
      nextRunAfter({ kind: "every", everyMs: 60_000, anchorMs: NOW - 300_000 }, NOW),
    ).toBe(NOW + 60_000);
  });

  it("B-14: elapsed가 비배수 → 다음 경계로 올림", () => {
    expect(
      nextRunAfter({ kind: "every", everyMs: 60_000, anchorMs: NOW - 30_000 }, NOW),
    ).toBe(NOW + 30_000);
  });

  it("B-15: anchor가 미래 → anchor 그대로", () => {
    expect(
      nextRunAfter({ kind: "every", everyMs: 60_000, anchorMs: NOW + 1_000_000 }, NOW),
    ).toBe(NOW + 1_000_000);
  });

  it("B-16: everyMs 0 → 1ms로 클램프, 미래 반환", () => {
    const next = nextRunAfter({ kind: "every", everyMs: 0 }, NOW);
    expect(next).toBe(NOW + 1);
  });

  it("B-17: everyMs 음수 → 1ms로 클램프, 미래 반환", () => {
    const next = nextRunAfter({ kind: "every", everyMs: -5 }, NOW);
    expect(next).toBe(NOW + 1);
  });

  it("B-18: everyMs 소수 → floor 적용된 정수 간격", () => {
    const next = nextRunAfter({ kind: "every", everyMs: 1.7 }, NOW);
    expect(next).toBe(NOW + 1);
    expect(Number.isInteger(next)).toBe(true);
  });

  it("B-19: 불변식 — every는 어떤 입력에도 항상 nowMs보다 큰 값을 반환한다", () => {
    const cases: CronSchedule[] = [
      { kind: "every", everyMs: 60_000 },
      { kind: "every", everyMs: 60_000, anchorMs: NOW },
      { kind: "every", everyMs: 60_000, anchorMs: NOW - 60_000 },
      { kind: "every", everyMs: 60_000, anchorMs: NOW - 300_000 },
      { kind: "every", everyMs: 60_000, anchorMs: NOW - 30_000 },
      { kind: "every", everyMs: 60_000, anchorMs: NOW + 1_000_000 },
      { kind: "every", everyMs: 0 },
      { kind: "every", everyMs: -5 },
      { kind: "every", everyMs: 1.7 },
      { kind: "every", everyMs: 1, anchorMs: 0 },
      { kind: "every", everyMs: 1000, anchorMs: NOW - 1000 },
    ];
    for (const schedule of cases) {
      const next = nextRunAfter(schedule, NOW);
      expect(next).toBeDefined();
      expect(next!).toBeGreaterThan(NOW);
    }
  });
});

describe("nextRunAfter — cron 분기", () => {
  it("B-20: 매분 표현식 → 60초 이내 미래", () => {
    const next = nextRunAfter({ kind: "cron", expr: "* * * * *" }, NOW);
    expect(next).toBeDefined();
    expect(next!).toBeGreaterThan(NOW);
    expect(next!).toBeLessThanOrEqual(NOW + 60_000);
  });

  it("B-21: 빈 표현식 → undefined", () => {
    expect(nextRunAfter({ kind: "cron", expr: "" }, NOW)).toBeUndefined();
    expect(nextRunAfter({ kind: "cron", expr: "   " }, NOW)).toBeUndefined();
  });

  it("B-22: 잘못된 표현식 → undefined (throw 없음)", () => {
    expect(() =>
      nextRunAfter({ kind: "cron", expr: "not a cron" }, NOW),
    ).not.toThrow();
    expect(nextRunAfter({ kind: "cron", expr: "not a cron" }, NOW)).toBeUndefined();
  });

  it("B-23: tz가 실제로 반영된다 — 서로 다른 tz는 다른 결과", () => {
    const seoul = nextRunAfter({ kind: "cron", expr: "0 9 * * *", tz: "Asia/Seoul" }, NOW);
    const utc = nextRunAfter({ kind: "cron", expr: "0 9 * * *", tz: "UTC" }, NOW);
    expect(seoul).toBeDefined();
    expect(utc).toBeDefined();
    expect(seoul).not.toBe(utc);
  });

  it("B-24: 공백 tz → 시스템 tz로 폴백, throw 없음", () => {
    const next = nextRunAfter({ kind: "cron", expr: "* * * * *", tz: "  " }, NOW);
    expect(next).toBeDefined();
    expect(next!).toBeGreaterThan(NOW);
  });

  it("B-25: 잘못된 tz → undefined (croner throw를 흡수)", () => {
    expect(() =>
      nextRunAfter({ kind: "cron", expr: "* * * * *", tz: "Invalid/Zone" }, NOW),
    ).not.toThrow();
    expect(
      nextRunAfter({ kind: "cron", expr: "* * * * *", tz: "Invalid/Zone" }, NOW),
    ).toBeUndefined();
  });
});

// P-8 재작성 전후로 cron 분기 결과가 같은지 지킨다. B-30 의 기대값은 재작성 전 코드의 출력이다.
describe("nextRunAfter — cron 분기 경계 (P-8)", () => {
  const at = (iso: string): number => Date.parse(iso);
  const noon = (nowIso: string) => nextRunAfter({ kind: "cron", expr: "0 12 * * *", tz: "UTC" }, at(nowIso));

  it("B-26: 밀리초가 섞인 기준 시각이 발화 초 안에 있으면 다음 날로 간다", () => {
    expect(noon("2026-01-01T12:00:00.500Z")).toBe(at("2026-01-02T12:00:00.000Z"));
  });

  it("B-27: 기준 시각이 발화 시각과 정확히 같으면 다음 날 (strict future)", () => {
    expect(noon("2026-01-01T12:00:00.000Z")).toBe(at("2026-01-02T12:00:00.000Z"));
  });

  it("B-28: 발화 1ms 전이면 그 발화 시각", () => {
    expect(noon("2026-01-01T11:59:59.999Z")).toBe(at("2026-01-01T12:00:00.000Z"));
  });

  it("B-29: 불변식 — 결과는 항상 nowMs 보다 뒤이고 초 단위로 맞춰져 있다", () => {
    const exprs = ["* * * * *", "0 12 * * *", "*/10 * * * * *"];
    const tzs = ["UTC", "Asia/Seoul", "America/New_York"];
    const start = at("2026-03-01T00:00:00.000Z");
    for (const expr of exprs) {
      for (const tz of tzs) {
        // 표본 150개 — croner 를 매번 새로 만들어 1000개×9조합은 전체 스위트 부하에서 30초 제한을 넘었다.
        for (let i = 0; i < 150; i++) {
          // 고정 간격 + 밀리초 오프셋으로 ms 자리까지 흩뿌린다 — 난수 없음.
          const nowMs = start + i * 52_793_447 + ((i * 7) % 1000);
          const next = nextRunAfter({ kind: "cron", expr, tz }, nowMs);
          if (next === undefined) continue;
          expect(next).toBeGreaterThan(nowMs);
          expect(next % 1000).toBe(0);
        }
      }
    }
  });

  it.each([
    ["0 12 * * *", "UTC", "2026-03-08T06:59:59.500Z", "2026-03-08T12:00:00.000Z"],
    ["0 12 * * *", "UTC", "2026-11-01T05:30:00.000Z", "2026-11-01T12:00:00.000Z"],
    ["0 12 * * *", "UTC", "2026-12-31T23:59:59.999Z", "2027-01-01T12:00:00.000Z"],
    ["0 12 * * *", "UTC", "2026-02-28T15:00:00.000Z", "2026-03-01T12:00:00.000Z"],
    ["0 12 * * *", "Asia/Seoul", "2026-03-08T06:59:59.500Z", "2026-03-09T03:00:00.000Z"],
    ["0 12 * * *", "Asia/Seoul", "2026-11-01T05:30:00.000Z", "2026-11-02T03:00:00.000Z"],
    ["0 12 * * *", "Asia/Seoul", "2026-12-31T23:59:59.999Z", "2027-01-01T03:00:00.000Z"],
    ["0 12 * * *", "Asia/Seoul", "2026-02-28T15:00:00.000Z", "2026-03-01T03:00:00.000Z"],
    ["0 12 * * *", "America/New_York", "2026-03-08T06:59:59.500Z", "2026-03-08T16:00:00.000Z"],
    ["0 12 * * *", "America/New_York", "2026-11-01T05:30:00.000Z", "2026-11-01T17:00:00.000Z"],
    ["0 12 * * *", "America/New_York", "2026-12-31T23:59:59.999Z", "2027-01-01T17:00:00.000Z"],
    ["0 12 * * *", "America/New_York", "2026-02-28T15:00:00.000Z", "2026-02-28T17:00:00.000Z"],
    ["30 2 * * *", "UTC", "2026-03-08T06:59:59.500Z", "2026-03-09T02:30:00.000Z"],
    ["30 2 * * *", "UTC", "2026-11-01T05:30:00.000Z", "2026-11-02T02:30:00.000Z"],
    ["30 2 * * *", "UTC", "2026-12-31T23:59:59.999Z", "2027-01-01T02:30:00.000Z"],
    ["30 2 * * *", "UTC", "2026-02-28T15:00:00.000Z", "2026-03-01T02:30:00.000Z"],
    ["30 2 * * *", "Asia/Seoul", "2026-03-08T06:59:59.500Z", "2026-03-08T17:30:00.000Z"],
    ["30 2 * * *", "Asia/Seoul", "2026-11-01T05:30:00.000Z", "2026-11-01T17:30:00.000Z"],
    ["30 2 * * *", "Asia/Seoul", "2026-12-31T23:59:59.999Z", "2027-01-01T17:30:00.000Z"],
    ["30 2 * * *", "Asia/Seoul", "2026-02-28T15:00:00.000Z", "2026-02-28T17:30:00.000Z"],
    ["30 2 * * *", "America/New_York", "2026-03-08T06:59:59.500Z", "2026-03-08T07:30:00.000Z"],
    ["30 2 * * *", "America/New_York", "2026-11-01T05:30:00.000Z", "2026-11-01T07:30:00.000Z"],
    ["30 2 * * *", "America/New_York", "2026-12-31T23:59:59.999Z", "2027-01-01T07:30:00.000Z"],
    ["30 2 * * *", "America/New_York", "2026-02-28T15:00:00.000Z", "2026-03-01T07:30:00.000Z"],
    ["0 0 1 * *", "UTC", "2026-03-08T06:59:59.500Z", "2026-04-01T00:00:00.000Z"],
    ["0 0 1 * *", "UTC", "2026-11-01T05:30:00.000Z", "2026-12-01T00:00:00.000Z"],
    ["0 0 1 * *", "UTC", "2026-12-31T23:59:59.999Z", "2027-01-01T00:00:00.000Z"],
    ["0 0 1 * *", "UTC", "2026-02-28T15:00:00.000Z", "2026-03-01T00:00:00.000Z"],
    ["0 0 1 * *", "Asia/Seoul", "2026-03-08T06:59:59.500Z", "2026-03-31T15:00:00.000Z"],
    ["0 0 1 * *", "Asia/Seoul", "2026-11-01T05:30:00.000Z", "2026-11-30T15:00:00.000Z"],
    ["0 0 1 * *", "Asia/Seoul", "2026-12-31T23:59:59.999Z", "2027-01-31T15:00:00.000Z"],
    ["0 0 1 * *", "Asia/Seoul", "2026-02-28T15:00:00.000Z", "2026-03-31T15:00:00.000Z"],
    ["0 0 1 * *", "America/New_York", "2026-03-08T06:59:59.500Z", "2026-04-01T04:00:00.000Z"],
    ["0 0 1 * *", "America/New_York", "2026-11-01T05:30:00.000Z", "2026-12-01T05:00:00.000Z"],
    ["0 0 1 * *", "America/New_York", "2026-12-31T23:59:59.999Z", "2027-01-01T05:00:00.000Z"],
    ["0 0 1 * *", "America/New_York", "2026-02-28T15:00:00.000Z", "2026-03-01T05:00:00.000Z"],
    ["*/15 * * * *", "UTC", "2026-03-08T06:59:59.500Z", "2026-03-08T07:00:00.000Z"],
    ["*/15 * * * *", "UTC", "2026-11-01T05:30:00.000Z", "2026-11-01T05:45:00.000Z"],
    ["*/15 * * * *", "UTC", "2026-12-31T23:59:59.999Z", "2027-01-01T00:00:00.000Z"],
    ["*/15 * * * *", "UTC", "2026-02-28T15:00:00.000Z", "2026-02-28T15:15:00.000Z"],
    ["*/15 * * * *", "Asia/Seoul", "2026-03-08T06:59:59.500Z", "2026-03-08T07:00:00.000Z"],
    ["*/15 * * * *", "Asia/Seoul", "2026-11-01T05:30:00.000Z", "2026-11-01T05:45:00.000Z"],
    ["*/15 * * * *", "Asia/Seoul", "2026-12-31T23:59:59.999Z", "2027-01-01T00:00:00.000Z"],
    ["*/15 * * * *", "Asia/Seoul", "2026-02-28T15:00:00.000Z", "2026-02-28T15:15:00.000Z"],
    ["*/15 * * * *", "America/New_York", "2026-03-08T06:59:59.500Z", "2026-03-08T07:00:00.000Z"],
    ["*/15 * * * *", "America/New_York", "2026-11-01T05:30:00.000Z", "2026-11-01T05:45:00.000Z"],
    ["*/15 * * * *", "America/New_York", "2026-12-31T23:59:59.999Z", "2027-01-01T00:00:00.000Z"],
    ["*/15 * * * *", "America/New_York", "2026-02-28T15:00:00.000Z", "2026-02-28T15:15:00.000Z"],
  ] as Array<[string, string, string, string | undefined]>)("B-30: 특성 고정 — %s @ %s, now %s → %s", (expr, tz, nowIso, expected) => {
    const next = nextRunAfter({ kind: "cron", expr, tz }, at(nowIso));
    expect(next === undefined ? undefined : new Date(next).toISOString()).toBe(expected);
  });
});

// T-216 이 분기를 다시 쓰기 전에 기존 코드의 출력으로 먼저 고정했다.
describe("nextRunAfter — 재작성 전후 동일 (T-216)", () => {
  const nowAt = Date.parse("2026-10-27T00:00:00Z");

  it.each([
    ["미래 ISO", "2026-10-28T00:00:00Z", Date.parse("2026-10-28T00:00:00Z")],
    ["과거 ISO", "2026-10-26T00:00:00Z", undefined],
    ["기준 시각과 같음", "2026-10-27T00:00:00Z", undefined],
    ["앞뒤 공백 붙은 미래", "  2026-10-28T00:00:00Z \n", Date.parse("2026-10-28T00:00:00Z")],
    ["파싱 불가", "next tuesday-ish", undefined],
    ["빈 문자열", "", undefined],
    ["날짜만", "2026-11-01", Date.parse("2026-11-01")],
    ["오프셋 없는 시각", "2026-11-01T09:00:00", Date.parse("2026-11-01T09:00:00")],
  ] as Array<[string, string, number | undefined]>)("C1 at — %s", (_label, at, expected) => {
    expect(nextRunAfter({ kind: "at", at }, nowAt)).toBe(expected);
  });

  it("C2 every — 음수 anchor 는 0 으로 맞춘다", () => {
    expect(nextRunAfter({ kind: "every", everyMs: 3_000, anchorMs: -5_000 }, 10_000)).toBe(12_000);
  });

  it("C3 every — 소수 anchor 는 내림한다", () => {
    expect(nextRunAfter({ kind: "every", everyMs: 1_000, anchorMs: 1_000.9 }, 2_500)).toBe(3_000);
  });

  it("C4 every — anchor 가 1ms 미래면 anchor 그대로", () => {
    expect(nextRunAfter({ kind: "every", everyMs: 60_000, anchorMs: NOW + 1 }, NOW)).toBe(NOW + 1);
  });

  it("C5 알 수 없는 kind 는 조용히 지나가지 않고 던진다", () => {
    // 경계 밖 객체 — 손으로 고친 job 파일을 흉내 낸다.
    const unknown = { kind: "weekly" } as unknown as CronSchedule;
    expect(() => nextRunAfter(unknown, NOW)).toThrow();
  });
});
