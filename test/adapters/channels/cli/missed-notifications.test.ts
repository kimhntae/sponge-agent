import { describe, it, expect } from "vitest";
import { buildMissedMessages as buildMissedMessagesIn } from "../../../../src/adapters/channels/cli/missed-notifications.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";

const buildMissedMessages = (missed: Parameters<typeof buildMissedMessagesIn>[0], locale: "ko" | "en" = "ko") =>
  buildMissedMessagesIn(missed, cliText(locale).missed);

const cron = { kind: "cronResult" as const, sessionKey: "project:p:cli:main", text: "⏰ 리포트\n\n끝", ts: new Date(2026, 8, 29, 9, 5).getTime() };
const alert = { kind: "securityAlert" as const, sessionKey: "project:p:cli:main", text: "🚨 설정 변경 감지", ts: new Date(2026, 8, 29, 9, 6).getTime() };

describe("buildMissedMessages (R2-6)", () => {
  it("비어 있으면 아무것도 표시하지 않는다", () => {
    expect(buildMissedMessages(undefined)).toEqual([]);
    expect(buildMissedMessages({ items: [], dropped: 0 })).toEqual([]);
  });

  it("머리말에 건수, 항목은 시각과 본문 — 보안 경고만 경고 색", () => {
    const messages = buildMissedMessages({ items: [cron, alert], dropped: 0 });
    expect(messages[0]?.text).toContain("놓친 결과 2건");
    expect(messages[0]?.text).not.toContain("더 있었음");
    expect(messages[1]).toEqual({ text: "[09-29 09:05 · 예약 결과] ⏰ 리포트\n\n끝" });
    expect(messages[2]).toEqual({ text: "[09-29 09:06 · 보안 경고] 🚨 설정 변경 감지", level: "warning" });
  });

  it("넘친 건수는 'N건 더 있었음'으로 알린다 (R2-5)", () => {
    const messages = buildMissedMessages({ items: [cron], dropped: 3 });
    expect(messages[0]?.text).toContain("놓친 결과 1건");
    expect(messages[0]?.text).toContain("3건 더 있었음");
  });

  it("RD-08 늦게 실행된 예약의 결과는 보관 시각 뒤에 예약·실행 시각 줄이 그대로 이어진다", () => {
    const text = "⏰ cron: 브리핑\n(10-08 22:18 예약 · 10-09 00:01 실행 — 1시간 43분 늦음)\n\n결과";
    const item = { kind: "cronResult" as const, sessionKey: "project:p:cli:main", text, ts: new Date(2026, 9, 9, 0, 2).getTime() };
    const messages = buildMissedMessages({ items: [item], dropped: 0 });
    expect(messages[1]).toEqual({ text: `[10-09 00:02 · 예약 결과] ${text}` });
  });

  it("T-235 N10 세 종류가 각자 라벨로 갈린다 — 도착 순서 그대로, 경고 색은 보안 경고만", () => {
    const notice = { kind: "notice" as const, sessionKey: "project:p:cli:main", text: "⚠️ 시스템 작업 실패", ts: new Date(2026, 8, 29, 9, 7).getTime() };
    const ko = buildMissedMessages({ items: [cron, alert, notice], dropped: 0 });
    expect(ko[0]?.text).toContain("놓친 결과 3건");
    expect(ko.slice(1)).toEqual([
      { text: "[09-29 09:05 · 예약 결과] ⏰ 리포트\n\n끝" },
      { text: "[09-29 09:06 · 보안 경고] 🚨 설정 변경 감지", level: "warning" },
      { text: "[09-29 09:07 · 알림] ⚠️ 시스템 작업 실패" },
    ]);
    const en = buildMissedMessages({ items: [cron, alert, notice], dropped: 0 }, "en");
    expect(en.slice(1).map((m) => m.text.split("]")[0])).toEqual([
      "[09-29 09:05 · scheduled result",
      "[09-29 09:06 · security alert",
      "[09-29 09:07 · notice",
    ]);
  });

  it("items가 0이어도 dropped가 있으면 알린다", () => {
    expect(buildMissedMessages({ items: [], dropped: 2 })[0]?.text).toContain("2건 더 있었음");
  });
});

describe("buildMissedMessages — 보관함 손상 표지 (T-1317)", () => {
  const backupPath = "/state/p/missed-notifications.json.corrupt-5";
  const corrupt = (lost?: number) => ({ kind: "corrupt" as const, ts: 5, backupPath, ...(lost !== undefined ? { lost } : {}) });
  const unreadable = { kind: "unreadable" as const, ts: 6 };

  it("DM-V1 표지만 있으면 경고 줄만 — 머리줄 없음", () => {
    const messages = buildMissedMessages({ items: [], dropped: 0, damage: [corrupt(2)] });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.level).toBe("warning");
    expect(messages.some((m) => m.text.includes("놓친 결과"))).toBe(false);
  });

  it("DM-V2 표지 두 줄이 머리줄·알림 줄보다 앞, 알림 줄은 그대로", () => {
    const messages = buildMissedMessages({ items: [cron, alert], dropped: 0, damage: [corrupt(), unreadable] });
    expect(messages.slice(0, 2).every((m) => m.level === "warning")).toBe(true);
    expect(messages[2]?.text).toContain("놓친 결과 2건");
    expect(messages[3]).toEqual({ text: "[09-29 09:05 · 예약 결과] ⏰ 리포트\n\n끝" });
    expect(messages[4]).toEqual({ text: "[09-29 09:06 · 보안 경고] 🚨 설정 변경 감지", level: "warning" });
  });

  it("DM-V3 lost 있음은 개수·경로, 없음은 '일부', unreadable 은 다른 문구 — ko·en", () => {
    const line = (d: ReturnType<typeof corrupt> | typeof unreadable, locale: "ko" | "en") =>
      buildMissedMessages({ items: [], dropped: 0, damage: [d] }, locale)[0]?.text ?? "";
    expect(line(corrupt(3), "ko")).toContain("3건");
    expect(line(corrupt(3), "ko")).toContain(backupPath);
    expect(line(corrupt(), "ko")).toContain("일부");
    expect(line(corrupt(), "ko")).toContain(backupPath);
    expect(line(unreadable, "ko")).not.toBe(line(corrupt(), "ko"));
    expect(line(corrupt(3), "en")).toContain("3 notifications");
    expect(line(corrupt(1), "en")).toContain("1 notification was");
    expect(line(corrupt(), "en")).toContain("some notifications");
    for (const d of [corrupt(3), corrupt(), unreadable]) expect(line(d, "en")).not.toMatch(/[가-힣]/);
  });

  it("DM-V4 damage 가 없거나 빈 배열이면 기존처럼 아무것도 표시하지 않는다", () => {
    expect(buildMissedMessages({ items: [], dropped: 0 })).toEqual([]);
    expect(buildMissedMessages({ items: [], dropped: 0, damage: [] })).toEqual([]);
  });
});
