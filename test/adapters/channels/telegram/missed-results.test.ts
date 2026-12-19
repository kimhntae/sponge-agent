import { describe, expect, it } from "vitest";
import { missedMessage } from "../../../../src/adapters/channels/telegram/missed-results.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { splitForTelegram } from "../../../../src/adapters/channels/telegram/split.js";
import type { HeldFile, InboxBatch } from "../../../../src/contracts/projects/missed-inbox-file.js";

type Project = ReturnType<typeof telegramText>["project"];
type Copy = Project;
const copy = (locale: "ko" | "en"): Copy => telegramText(locale).project;
const ko = copy("ko");
const en = copy("en");
const messageOf = (missed: InboxBatch, c: Copy = ko) => missedMessage(missed, (file) => ({ ok: true, file }), c);
/** The message's words as one text (T-2014 E1: the wording did not change when it became segments). */
const formatMissedForTelegram = (missed: InboxBatch, c: Copy) => messageOf(missed, c)?.segments.map((segment) => segment.text).join("");
const ts = (h: number, m: number) => new Date(2026, 9, 23, h, m).getTime();
type Kind = "cronResult" | "securityAlert" | "notice";
const item = (text: string, at: number, kind: Kind = "cronResult") => ({ kind, sessionKey: "project:daily:tg:7", text, ts: at });

describe("formatMissedForTelegram (T-163)", () => {
  it("C16 보관분 2건 — 머리줄 뒤에 시각·종류를 단 항목이 보관 순서대로 (T-235 개정)", () => {
    const text = formatMissedForTelegram(
      { items: [item("⏰ [daily] 첫째", ts(9, 5)), item("⚠️ 시스템 작업 실패", ts(16, 44), "notice")], dropped: 0 },
      ko,
    );
    expect(text).toBe("📬 놓친 결과 2건\n\n[10-23 09:05 · 예약 결과] ⏰ [daily] 첫째\n\n[10-23 16:44 · 알림] ⚠️ 시스템 작업 실패");
  });

  it("T-235 N13 세 종류가 각자 라벨로 갈린다 — ko·en", () => {
    const missed = {
      items: [item("a", ts(1, 0), "cronResult"), item("b", ts(1, 1), "securityAlert"), item("c", ts(1, 2), "notice")],
      dropped: 0,
    };
    expect(formatMissedForTelegram(missed, ko)?.split("\n\n").slice(1)).toEqual([
      "[10-23 01:00 · 예약 결과] a",
      "[10-23 01:01 · 보안 경고] b",
      "[10-23 01:02 · 알림] c",
    ]);
    expect(formatMissedForTelegram(missed, en)?.split("\n\n").slice(1)).toEqual([
      "[10-23 01:00 · scheduled result] a",
      "[10-23 01:01 · security alert] b",
      "[10-23 01:02 · notice] c",
    ]);
  });

  it("C17 넘쳐 버려진 건수를 머리줄에 붙인다", () => {
    const text = formatMissedForTelegram({ items: [item("a", ts(1, 0))], dropped: 3 }, ko);
    expect(text?.split("\n")[0]).toBe("📬 놓친 결과 1건 (그 전에 3건 더 있었음)");
  });

  it("C18 비어 있으면 보낼 텍스트가 없다", () => {
    expect(formatMissedForTelegram({ items: [], dropped: 0 }, ko)).toBeUndefined();
  });

  it("C19 항목 없이 버려진 수만 있으면 그것만 알린다", () => {
    expect(formatMissedForTelegram({ items: [], dropped: 2 }, ko)).toBe("📬 놓친 결과 0건 (그 전에 2건 더 있었음)");
  });

  it("C20 영어 문구에는 한글이 없고, 긴 보관분은 4096자 이하 조각으로 나뉜다", () => {
    const one = formatMissedForTelegram({ items: [item("x", ts(1, 0))], dropped: 1 }, en);
    expect(one?.split("\n")[0]).toBe("📬 1 missed result (1 more before that)");
    expect(one).not.toMatch(/[가-힣]/);
    const long = formatMissedForTelegram({ items: Array.from({ length: 5 }, (_, i) => item(`${i}`.repeat(2000), ts(1, i))), dropped: 0 }, en)!;
    const parts = splitForTelegram(long);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(4096);
    expect(parts.join("").replace(/\s/g, "")).toBe(long.replace(/\s/g, ""));
  });
});

describe("formatMissedForTelegram — 보관함 손상 표지 (T-1317)", () => {
  const backupPath = "/state/daily/missed-notifications.json.corrupt-5";
  const corrupt = (lost?: number) => ({ kind: "corrupt" as const, ts: 5, backupPath, ...(lost !== undefined ? { lost } : {}) });
  const unreadable = { kind: "unreadable" as const, ts: 6 };

  it("DM-T1 표지만 있어도 보낼 텍스트가 있고 머리줄은 없다", () => {
    const text = formatMissedForTelegram({ items: [], dropped: 0, damage: [corrupt(2)] }, ko);
    expect(text).toBeDefined();
    expect(text).toContain(backupPath);
    expect(text).not.toContain("놓친 결과");
  });

  it("DM-T2 표지 문구가 알림 머리줄보다 앞, 같은 텍스트 안", () => {
    const text = formatMissedForTelegram({ items: [item("a", ts(1, 0))], dropped: 0, damage: [corrupt(1)] }, ko)!;
    const blocks = text.split("\n\n");
    expect(blocks[0]).toContain(backupPath);
    expect(blocks[1]).toBe("📬 놓친 결과 1건");
    expect(blocks[2]).toBe("[10-23 01:00 · 예약 결과] a");
  });

  it("DM-T3 lost 있음·없음·unreadable — ko·en, en 에 한글 없음, 조각은 4096자 이하", () => {
    const one = (d: ReturnType<typeof corrupt> | typeof unreadable, c: Copy) =>
      formatMissedForTelegram({ items: [], dropped: 0, damage: [d] }, c) ?? "";
    expect(one(corrupt(3), ko)).toContain("3건");
    expect(one(corrupt(), ko)).toContain("일부");
    expect(one(unreadable, ko)).not.toBe(one(corrupt(), ko));
    expect(one(corrupt(3), en)).toContain("3 notifications");
    expect(one(corrupt(), en)).toContain("some notifications");
    for (const d of [corrupt(3), corrupt(), unreadable]) expect(one(d, en)).not.toMatch(/[가-힣]/);
    const long = formatMissedForTelegram(
      { items: [item("가".repeat(3000), ts(1, 0)), item("나".repeat(3000), ts(1, 1))], dropped: 0, damage: [corrupt(), unreadable] },
      ko,
    )!;
    expect(splitForTelegram(long).every((part) => part.length <= 4096)).toBe(true);
  });
});

describe("missedMessage — 조각마다 자기 서식 (T-2014)", () => {
  it("T-2014 E2 항목 본문만 자기 서식을 따르고 머리줄·손상 문구·라벨은 보통 글이다", () => {
    const message = messageOf({
      items: [{ ...item("**a**", ts(1, 0)), format: "markdown" }, item("*b*", ts(1, 1), "notice")],
      dropped: 0,
      damage: [{ kind: "unreadable", ts: 6 }],
    })!;
    expect(message.segments.filter((segment) => segment.format === "markdown")).toEqual([{ text: "**a**", format: "markdown" }]);
    expect(message.segments.some((segment) => segment.text === "")).toBe(false);
  });

  it("T-2014 E3 못 보내는 파일의 이유 줄은 markdown 항목에서도 보통 글이고 파일 이름이 그대로다", () => {
    const name = "a_b_*c*.pdf";
    const file: HeldFile = { path: "/x", name, kind: "document" };
    for (const reason of ["gone", "moved", "too-large"] as const) {
      const batch: InboxBatch = { items: [{ ...item("**a**", ts(1, 0)), format: "markdown", files: [file] }], dropped: 0 };
      const last = missedMessage(batch, () => ({ ok: false, reason }), ko)!.segments.at(-1)!;
      expect(last.format).toBe("plain");
      expect(last.text).toContain(name);
    }
  });
});
