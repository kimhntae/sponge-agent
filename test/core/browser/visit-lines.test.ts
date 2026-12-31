/**
 * `/browser history` 의 줄 (T-1501 §5 H-06).
 */
import { describe, expect, it } from "vitest";
import type { VisitLine } from "../../../src/contracts/browser/visit-log.js";
import { formatVisitLine, VISIT_SHOWN_ADDRESS_MAX } from "../../../src/core/browser/visit-lines.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";

const LABELS = ownerCommandText("ko").browser.visit;
const AT = "2026-11-25T01:02:03.000Z";

function local(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const BASE: VisitLine = {
  v: 3,
  at: AT,
  sessionKey: "project:alpha:cli:main",
  window: "anonymous",
  run: "conversation",
  address: "ex.com/p",
  outcome: "opened",
};

describe("formatVisitLine", () => {
  it("H-06 열림 줄 — 현지 시각·창 종류·주체·열림·주소", () => {
    expect(formatVisitLine(BASE, LABELS)).toBe(`${local(AT)}  익명 창·대화  ✓ 열림  ex.com/p`);
  });

  it("H-06 막힘 줄 — 사유가 괄호로", () => {
    const line: VisitLine = { ...BASE, window: "login", run: "user", sessionKey: "", outcome: "blocked", reason: "other-site" };
    expect(formatVisitLine(line, LABELS)).toBe(`${local(AT)}  로그인 창(/browser login)·사용자  ⛔ 막힘(승인 없는 사이트)  ex.com/p`);
  });

  it.each([
    ["ko", "⛔ 막힘(답 없음)"],
    ["en", "(no answer)"],
  ] as const)("T-1942 N5 %s 답 없음 줄은 거부 줄과 다른 사유를 보인다", (locale, shown) => {
    const labels = ownerCommandText(locale).browser.visit;
    const unanswered = formatVisitLine({ ...BASE, outcome: "blocked", reason: "no-answer" }, labels);
    expect(unanswered).toContain(shown);
    expect(unanswered).not.toBe(formatVisitLine({ ...BASE, outcome: "blocked", reason: "user-denied" }, labels));
  });

  it("H-06 81자 이상 주소는 80자로 줄인다", () => {
    const shown = formatVisitLine({ ...BASE, address: `ex.com/${"a".repeat(200)}` }, LABELS).split("  ").at(-1) ?? "";
    expect(shown).toHaveLength(VISIT_SHOWN_ADDRESS_MAX);
    expect(shown.endsWith("…")).toBe(true);
  });

  it("빈 주소는 '웹 주소 아님'", () => {
    expect(formatVisitLine({ ...BASE, address: "", outcome: "blocked", reason: "inner-address" }, LABELS)).toContain("(웹 주소 아님)");
  });
});

describe("formatVisitLine — 누르기 줄 (spec PM-29, T-1859 C36)", () => {
  const pressed = (by: "asked" | "session"): VisitLine => ({
    ...BASE,
    window: "logged-in",
    outcome: "pressed",
    press: { kind: "button", label: "15:30", by },
  });

  it("PM-29 ko 누르기 줄은 묻지 않음·승인을 가르고 요소 종류와 글자를 보인다", () => {
    expect(formatVisitLine(pressed("session"), LABELS)).toBe(
      `${local(AT)}  로그인한 창·대화  👆 눌림(묻지 않음 — 세션 허용)  button "15:30"  ex.com/p`,
    );
    expect(formatVisitLine(pressed("asked"), LABELS)).toBe(`${local(AT)}  로그인한 창·대화  👆 눌림(승인)  button "15:30"  ex.com/p`);
  });

  it("PM-29 en 누르기 줄", () => {
    const en = ownerCommandText("en").browser.visit;
    expect(formatVisitLine(pressed("session"), en)).toContain("pressed (not asked");
    expect(formatVisitLine(pressed("asked"), en)).toContain("pressed (approved)");
  });
});

describe("누르기 줄의 이름 (T-2039)", () => {
  const pressed = (label: string): VisitLine => ({ ...BASE, window: "logged-in", outcome: "pressed", press: { kind: "button", label, by: "asked" } });

  it("PM-29 H1 옛 기록의 방향·폭 없는 문자와 줄바꿈도 그릴 때 빠진다", () => {
    const line = formatVisitLine(pressed("취\u200b소\u202e\u2028하기"), LABELS);
    expect(line).toBe(formatVisitLine(pressed("취소 하기"), LABELS));
  });

  it("PM-29 H4 보통 이름의 줄은 그대로다", () => {
    for (const locale of ["ko", "en"] as const) expect(formatVisitLine(pressed("Add Element"), ownerCommandText(locale).browser.visit)).toContain('  button "Add Element"  ');
  });
});
