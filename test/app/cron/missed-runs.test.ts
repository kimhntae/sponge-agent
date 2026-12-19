// T-873 — recurring occurrences that passed while the Gateway was down: found from the last-run record, written once per conversation.
import { describe, expect, it } from "vitest";
import { findMissedRuns, formatMissedDowntimeNotice, MISSED_RUN_COUNT_CAP } from "../../../src/app/cron/missed-runs.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TZ = "UTC";
const at = (iso: string): number => Date.parse(iso);

describe("findMissedRuns", () => {
  it("T-873 a daily cron whose occurrence passed since the last run is one missed run", () => {
    const missed = findMissedRuns({ kind: "cron", expr: "0 9 * * *", tz: TZ }, at("2026-11-07T09:00:00Z"), at("2026-11-08T12:00:00Z"));
    expect(missed).toEqual({ count: 1, firstMs: at("2026-11-08T09:00:00Z"), lastMs: at("2026-11-08T09:00:00Z") });
  });

  it("T-873 several occurrences give the count with the first and last time", () => {
    const missed = findMissedRuns({ kind: "cron", expr: "0 9 * * *", tz: TZ }, at("2026-11-05T09:00:00Z"), at("2026-11-08T12:00:00Z"));
    expect(missed).toEqual({ count: 3, firstMs: at("2026-11-06T09:00:00Z"), lastMs: at("2026-11-08T09:00:00Z") });
  });

  it("T-873 nothing passed since the last run is not a miss", () => {
    expect(findMissedRuns({ kind: "cron", expr: "0 9 * * *", tz: TZ }, at("2026-11-08T09:00:00Z"), at("2026-11-08T12:00:00Z"))).toBeUndefined();
  });

  it("T-873 an every-schedule counts its slots", () => {
    const last = at("2026-11-08T00:00:00Z");
    const missed = findMissedRuns({ kind: "every", everyMs: 6 * HOUR, anchorMs: last }, last, last + DAY - 1);
    expect(missed?.count).toBe(3);
  });

  it("T-873 a one-shot schedule is never reported here", () => {
    expect(findMissedRuns({ kind: "at", at: "2026-11-01T00:00:00Z" }, 0, at("2026-11-08T00:00:00Z"))).toBeUndefined();
  });

  it("T-873 counting stops at the cap", () => {
    const missed = findMissedRuns({ kind: "every", everyMs: 60_000, anchorMs: 0 }, 0, 10 * DAY);
    expect(missed?.count).toBe(MISSED_RUN_COUNT_CAP);
  });
});

describe("formatMissedDowntimeNotice", () => {
  it("T-873 one line per job under one header, a single run by its time and several by count and range", () => {
    const text = formatMissedDowntimeNotice(
      [
        { jobName: "crawl", missed: { count: 1, firstMs: at("2026-11-08T09:00:00Z"), lastMs: at("2026-11-08T09:00:00Z") } },
        { jobName: "report", missed: { count: 3, firstMs: at("2026-11-06T09:00:00Z"), lastMs: at("2026-11-08T09:00:00Z") } },
      ],
      "ko",
      TZ,
    );
    expect(text.split("\n")).toEqual([
      "⏰ Gateway 가 꺼져 있던 동안 아래 예약이 돌지 않았습니다 (놓친 회차는 실행하지 않았습니다):",
      '• "crawl" — 11-08 09:00',
      '• "report" — 3회 (11-06 09:00 ~ 11-08 09:00)',
    ]);
  });

  it("T-873 a capped count reads as at least that many", () => {
    const text = formatMissedDowntimeNotice(
      [{ jobName: "tick", missed: { count: MISSED_RUN_COUNT_CAP, firstMs: 0, lastMs: DAY } }],
      "en",
      TZ,
    );
    expect(text).toContain(`${MISSED_RUN_COUNT_CAP}+ runs`);
  });
});
