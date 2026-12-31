/**
 * 접속 기록 한 줄의 계약 (T-1501 §5 V-01~V-05).
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  VISIT_BLOCK_REASONS,
  VISIT_LOG_VERSION,
  isVisitLine,
  pressLabel,
  type VisitAddressReason,
  type VisitBlockReason,
  type VisitLine,
} from "../../../src/contracts/browser/visit-log.js";
import type { GuardNote } from "../../../src/core/security/browser-navigation.js";
import type { BrowserAccessVerdict } from "../../../src/core/security/browser-access.js";
import type { BrowserUrlRefusal } from "../../../src/core/security/browser-url.js";

const LINE: VisitLine = {
  v: VISIT_LOG_VERSION,
  at: "2026-11-25T01:02:03.000Z",
  sessionKey: "project:alpha:cli:main",
  window: "anonymous",
  run: "conversation",
  address: "ex.com/a/b",
  outcome: "opened",
};

describe("visit-log 계약", () => {
  it("V-01 모든 칸이 맞는 opened 줄은 받는다", () => {
    expect(isVisitLine(LINE)).toBe(true);
  });

  it("V-02 blocked + inner + addressReason 줄", () => {
    const line = { ...LINE, outcome: "blocked", reason: "inner", addressReason: "loopback" };
    expect(isVisitLine(line)).toBe(true);
  });

  it("T-1942 N1 blocked + no-answer 줄은 받는다", () => {
    expect(isVisitLine({ ...LINE, outcome: "blocked", reason: "no-answer" })).toBe(true);
  });

  it.each([
    ["window", { window: "incognito" }],
    ["run", { run: "cron" }],
    ["outcome", { outcome: "maybe" }],
    ["reason", { outcome: "blocked", reason: "whatever" }],
    ["모르는 칸", { extra: 1 }],
  ])("V-03 %s 가 목록 밖이면 거절", (_name, patch) => {
    expect(isVisitLine({ ...LINE, ...patch })).toBe(false);
  });

  it.each([
    ["301자", "a".repeat(301)],
    ["줄바꿈", "ex.com/a\nb"],
    ["NUL", "ex.com/\u0000"],
  ])("V-04 address 가 %s 이면 거절", (_name, address) => {
    expect(isVisitLine({ ...LINE, address })).toBe(false);
  });

  it("V-05 다음 판(v:4) 줄은 거절", () => {
    expect(isVisitLine({ ...LINE, v: 4 })).toBe(false);
  });

  it("R1 판정 라벨(이동 가드 노트·접근 판정의 거부 사유·주소 거부 사유)이 사유 목록에 모두 든다 — 라벨이 늘면 typecheck 가 깨진다", () => {
    expectTypeOf<GuardNote["kind"]>().toMatchTypeOf<VisitBlockReason>();
    expectTypeOf<Extract<BrowserAccessVerdict, { kind: "deny" }>["reason"]>().toMatchTypeOf<VisitBlockReason>();
    expectTypeOf<BrowserUrlRefusal>().toEqualTypeOf<VisitAddressReason>();
    for (const reason of ["other-site", "inner", "new-tab-form", "user-denied", "no-answer", "approval-unavailable", "scheduled-page-limit"]) {
      expect(VISIT_BLOCK_REASONS).toContain(reason);
    }
  });
});

describe("방문 기록 줄 판 (T-1737)", () => {
  it("T-1737 C4 v 없는 줄은 1판으로 받는다", () => {
    const { v: _v, ...noV } = LINE;
    expect(isVisitLine(noV)).toBe(true);
  });

  it("T-1737 C5 지금 판(v:3) 줄은 받는다", () => {
    expect(isVisitLine({ ...LINE, v: VISIT_LOG_VERSION })).toBe(true);
  });
});

describe("누르기 줄 (spec PM-29, T-1859 C32–C34)", () => {
  const PRESSED = {
    ...LINE,
    window: "logged-in",
    outcome: "pressed",
    press: { kind: "button", label: "다음", by: "session" },
  } as const;

  it("PM-29 지금 판은 3 — 누르기 줄(2판)과 답 없음(3판, T-1942)을 더하며 판을 올렸다", () => {
    expect(VISIT_LOG_VERSION).toBe(3);
  });

  it("PM-29 누르기 줄은 묻지 않음·승인 둘 다 받는다 (C33)", () => {
    expect(isVisitLine(PRESSED)).toBe(true);
    expect(isVisitLine({ ...PRESSED, press: { ...PRESSED.press, by: "asked" } })).toBe(true);
  });

  it.each([
    ["글자 81자", { press: { ...PRESSED.press, label: "a".repeat(81) } }],
    ["글자 제어문자", { press: { ...PRESSED.press, label: "a\nb" } }],
    ["by 목록 밖", { press: { ...PRESSED.press, by: "other" } }],
    ["pressed 인데 press 없음", { press: undefined }],
    ["opened 인데 press 있음", { outcome: "opened" }],
  ])("PM-29 %s 이면 거절 (C34)", (_name, patch) => {
    const line: Record<string, unknown> = { ...PRESSED, ...patch };
    if (line["press"] === undefined) delete line["press"];
    expect(isVisitLine(line)).toBe(false);
  });

  it("PM-29 pressLabel 은 제어문자를 공백으로 바꾸고 80자로 자른다", () => {
    expect(pressLabel("a\nb")).toBe("a b");
    const cut = pressLabel("가".repeat(200));
    expect(cut).toHaveLength(80);
    expect(isVisitLine({ ...PRESSED, press: { ...PRESSED.press, label: cut } })).toBe(true);
  });
});
