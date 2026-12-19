/**
 * 로그인한 창 누르기의 세션 범위 (spec PM-29 2026-12-03 개정, T-1859 design §5 C1–C16).
 */
import { describe, expect, it } from "vitest";
import {
  decideLoggedInAction,
  type BrowserElementFacts,
  type BrowserOperation,
  type LoggedInActionDecision,
} from "../../../src/core/security/browser-action.js";
import type { BrowserWindowKind } from "../../../src/contracts/security/browser-grants.js";
import { DANGER_WORDS } from "../../../src/contracts/security/browser-danger-words.js";

const PAGE = "https://x.com/p";
const BUTTON = { tag: "button" } as const;
const TAB = { tag: "div", role: "tab" } as const;
const LINK = { tag: "a", href: "https://x.com/next" } as const;

function decide(
  element: Omit<BrowserElementFacts, "label"> & { label?: string },
  opts: { pressAllowed?: boolean; marked?: boolean; operation?: BrowserOperation; window?: BrowserWindowKind } = {},
): LoggedInActionDecision {
  return decideLoggedInAction({
    window: opts.window ?? "logged-in",
    operation: opts.operation ?? "click",
    element: { label: "다음", ...element },
    pageUrl: PAGE,
    pressAllowed: opts.pressAllowed ?? false,
    ...(opts.marked !== undefined ? { marked: opts.marked } : {}),
  });
}

const asks = (why?: string, offersSession = false) => ({
  asks: true,
  action: "click",
  offersSession,
  ...(why !== undefined ? { why } : {}),
});

describe("decideLoggedInAction — 세션 범위 (PM-29)", () => {
  it("PM-29 익명 창은 위험한 말·표시와 무관하게 묻지 않는다 (C1)", () => {
    expect(decide({ ...BUTTON, label: "결제하기" }, { window: "anonymous", marked: true })).toEqual({ asks: false });
    expect(decide({ tag: "input", inputType: "search" }, { window: "anonymous", operation: "type" })).toEqual({ asks: false });
  });

  it("PM-29 탭·다른 문서 링크는 표시가 없거나 false 면 범위와 무관하게 묻지 않는다 (C2)", () => {
    for (const element of [TAB, LINK]) {
      for (const pressAllowed of [false, true]) {
        expect(decide(element, { pressAllowed })).toEqual({ asks: false });
        expect(decide(element, { pressAllowed, marked: false })).toEqual({ asks: false });
      }
    }
  });

  it("PM-29 에이전트가 표시한 탭·링크는 묻는다 — 범위 없으면 세션 제안, 있으면 why marked (C2b·D13)", () => {
    for (const element of [TAB, LINK]) {
      expect(decide(element, { marked: true })).toEqual(asks(undefined, true));
      expect(decide(element, { marked: true, pressAllowed: true })).toEqual(asks("marked"));
    }
  });

  it("PM-29 범위 없는 버튼은 묻고 세션을 제안한다 — 표시 false 도 같다 (C3·C4)", () => {
    expect(decide(BUTTON)).toEqual(asks(undefined, true));
    expect(decide(BUTTON, { marked: false })).toEqual(asks(undefined, true));
  });

  it("PM-29 범위 없을 때 위험한 버튼의 첫 질문도 세션을 제안한다 (C5·C6·D14)", () => {
    for (const label of ["주문하기", "Delete", "Post"]) expect(decide({ ...BUTTON, label })).toEqual(asks(undefined, true));
  });

  it("PM-29 세션 범위를 고른 뒤 날짜·다음 버튼은 묻지 않고 눌린다 (C7·C8)", () => {
    for (const label of ["15:30", "다음", "좌석 선택", "Next"]) {
      expect(decide({ ...BUTTON, label }, { pressAllowed: true })).toEqual({ asks: false, by: "session" });
    }
  });

  it("PM-29 세션 범위가 있어도 위험한 말(한국어)이 든 버튼은 묻는다 (C9)", () => {
    for (const word of DANGER_WORDS.ko) {
      expect(decide({ ...BUTTON, label: word }, { pressAllowed: true })).toEqual(asks("danger-word"));
    }
    for (const label of ["결제 하기", "바로구매", "예매하기", "결제하기"]) {
      expect(decide({ ...BUTTON, label }, { pressAllowed: true })).toEqual(asks("danger-word"));
    }
  });

  it("PM-29 세션 범위가 있어도 위험한 말(영어, 단어 단위·대소문자 무시)은 묻는다 (C10)", () => {
    for (const word of DANGER_WORDS.en) {
      expect(decide({ ...BUTTON, label: word.toUpperCase() }, { pressAllowed: true })).toEqual(asks("danger-word"));
    }
    for (const label of ["CheckOut", "Buy now", "Place order"]) {
      expect(decide({ ...BUTTON, label }, { pressAllowed: true })).toEqual(asks("danger-word"));
    }
  });

  it("PM-29 영어는 단어 단위라 다른 단어 안의 글자는 걸리지 않는다 (C10b)", () => {
    for (const label of ["Booking history", "Payment info", "Sender", "Reorder", "Postal code"]) {
      expect(decide({ ...BUTTON, label }, { pressAllowed: true })).toEqual({ asks: false, by: "session" });
    }
  });

  it("PM-29 흔한 말(확인·저장·등록·변경)은 위험한 말이 아니다 (C10c)", () => {
    for (const label of ["확인", "저장", "등록", "변경", "Save", "Confirm"]) {
      expect(decide({ ...BUTTON, label }, { pressAllowed: true })).toEqual({ asks: false, by: "session" });
    }
  });

  it("PM-29 글자 없는 버튼은 세션 범위가 있어도 묻는다 (C11·D4)", () => {
    for (const label of ["", "   ", "›", "×", "★", "…"]) {
      expect(decide({ ...BUTTON, label }, { pressAllowed: true })).toEqual(asks("no-text"));
    }
  });

  it("PM-29 글자·숫자가 하나라도 있으면 글자 없는 버튼이 아니다 (C11b)", () => {
    for (const label of ["1", "A"]) expect(decide({ ...BUTTON, label }, { pressAllowed: true })).toEqual({ asks: false, by: "session" });
  });

  it("PM-29 에이전트가 표시한 누르기는 세션 범위가 있어도 묻는다 (C12)", () => {
    expect(decide(BUTTON, { pressAllowed: true, marked: true })).toEqual(asks("marked"));
  });

  it("PM-29 이유가 겹치면 sponge 의 판단이 먼저다 — 위험한 말, 글자 없음, 표시 순 (C13b·C13c·C13d·D12)", () => {
    expect(decide({ ...BUTTON, label: "결제" }, { pressAllowed: true, marked: true })).toEqual(asks("danger-word"));
    expect(decide({ ...BUTTON, label: "›" }, { pressAllowed: true, marked: true })).toEqual(asks("no-text"));
    expect(decide({ ...BUTTON, label: "결제" }, { pressAllowed: true })).toEqual(asks("danger-word"));
    expect(decide({ ...BUTTON, label: "›" }, { pressAllowed: true })).toEqual(asks("no-text"));
    expect(decide({ ...BUTTON, label: "다음" }, { pressAllowed: true, marked: true })).toEqual(asks("marked"));
  });

  it("PM-29 글자 입력·제출은 세션 범위가 있어도 매번 묻고 세션을 제안하지 않는다 (C14)", () => {
    for (const operation of ["type", "submit"] as const) {
      for (const pressAllowed of [false, true]) {
        expect(decide({ tag: "input", inputType: "search" }, { operation, pressAllowed })).toEqual({
          asks: true,
          action: operation,
          offersSession: false,
        });
      }
    }
  });
});

describe("decideLoggedInAction — 표시는 묻게만 한다 (C13 속성)", () => {
  const windows: BrowserWindowKind[] = ["anonymous", "logged-in"];
  const operations: BrowserOperation[] = ["click", "type", "submit"];
  const elements: Array<Omit<BrowserElementFacts, "label">> = [
    BUTTON,
    TAB,
    LINK,
    { tag: "a", href: "#top" },
    { tag: "input", inputType: "submit" },
    { tag: "custom-widget", role: "mystery" },
  ];
  const labels = ["다음", "15:30", "결제하기", "Delete", "Booking", "", "›"];
  const cases = windows.flatMap((window) =>
    operations.flatMap((operation) =>
      elements.flatMap((element) =>
        labels.flatMap((label) => [false, true].map((pressAllowed) => ({ window, operation, element, label, pressAllowed }))),
      ),
    ),
  );

  it("PM-29 표시 false 는 표시 없음과 결과가 같고, 표시 true 는 묻지 않음을 묻는다로만 바꾼다", () => {
    for (const c of cases) {
      const base = { window: c.window, operation: c.operation, element: { ...c.element, label: c.label }, pageUrl: PAGE, pressAllowed: c.pressAllowed };
      const none = decideLoggedInAction(base);
      const off = decideLoggedInAction({ ...base, marked: false });
      const on = decideLoggedInAction({ ...base, marked: true });
      expect(off, JSON.stringify(c)).toEqual(none);
      if (none.asks) expect(on.asks, JSON.stringify(c)).toBe(true);
      if (c.window === "logged-in") expect(on.asks, JSON.stringify(c)).toBe(true);
      else expect(on, JSON.stringify(c)).toEqual({ asks: false });
    }
  });

  it.each(["combobox", "radio", "switch"])("PM-29 직접 만든 %s 는 세션 범위 전에는 묻고, 범위가 있어도 위험한 값·글 없음·표시면 묻는다 (C17, T-2021)", (role) => {
    const el = { tag: "div", role };
    expect(decide(el)).toEqual(asks(undefined, true));
    expect(decide({ ...el, label: "과일: 사과" }, { pressAllowed: true })).toEqual({ asks: false, by: "session" });
    expect(decide({ ...el, label: "과일: 결제하기" }, { pressAllowed: true })).toEqual(asks("danger-word"));
    expect(decide({ ...el, label: "" }, { pressAllowed: true })).toEqual(asks("no-text"));
    expect(decide({ ...el, label: "과일: 사과" }, { pressAllowed: true, marked: true })).toEqual(asks("marked"));
  });

  it.each(["radio", "checkbox"])("PM-29 원래 %s 칸은 세션 범위 전에는 묻고, 범위가 있어도 위험한 이름·이름 없음·표시면 묻는다 (C18, T-2026)", (inputType) => {
    const el = { tag: "input", inputType };
    expect(decide({ ...el, label: "서울" })).toEqual(asks(undefined, true));
    expect(decide({ ...el, label: "서울" }, { pressAllowed: true })).toEqual({ asks: false, by: "session" });
    expect(decide({ ...el, label: "결제하기" }, { pressAllowed: true })).toEqual(asks("danger-word"));
    expect(decide({ ...el, label: "" }, { pressAllowed: true })).toEqual(asks("no-text"));
    expect(decide({ ...el, label: "서울" }, { pressAllowed: true, marked: true })).toEqual(asks("marked"));
  });

  it("PM-14 판정 입력에 bypass 가 없어 bypass 세션에서도 같은 버튼을 묻는다 (C15)", () => {
    // The decision takes no bypass input at all: the same press asks whatever the session's bypass is.
    expect(decide(BUTTON)).toEqual(asks(undefined, true));
  });
});
