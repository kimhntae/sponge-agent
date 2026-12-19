/**
 * 가려 쓴 글·화면에만 보이는 글의 판정 (T-2039 design §5 L8~L10·K·M2~M4, spec PM-29).
 */
import { describe, expect, it } from "vitest";
import { becameRisky, decideLoggedInAction, riskyName, type ElementTexts } from "../../../src/core/security/browser-action.js";
import type { BrowserWindowKind } from "../../../src/contracts/security/browser-grants.js";

const PAGE = "https://x.com/p";
type Over = { window?: BrowserWindowKind; marked?: boolean; pressAllowed?: boolean; tag?: string; role?: string; href?: string };

function decide(texts: ElementTexts, over: Over = {}) {
  const { window = "logged-in", marked, pressAllowed = true, tag = "button", ...facts } = over;
  return decideLoggedInAction({ window, operation: "click", element: { tag, ...facts, ...texts }, pageUrl: PAGE, pressAllowed, ...(marked !== undefined ? { marked } : {}) });
}
const why = (texts: ElementTexts, over: Over = {}) => {
  const decision = decide(texts, over);
  return decision.asks ? decision.why : "unasked";
};

describe("세션 범위 뒤의 가린 글 (T-2039)", () => {
  it("PM-29 L8·L9 수상한 글과 다 읽지 못한 글은 obscured 로 묻는다", () => {
    for (const texts of [{ label: "다​음" }, { label: "‮다음‬" }, { label: "Nехt" }, { label: "다음", seenCut: true }, { label: "다음", seen: ["도​움말"] }]) {
      expect(why(texts), JSON.stringify(texts)).toBe("obscured");
    }
  });

  it("PM-29 L10 이유는 위험한 말 → 글자 없음 → 수상한 글 → 표시 순서다", () => {
    expect(why({ label: "결​제" }, { marked: true })).toBe("danger-word");
    expect(why({ label: "ㅤ" }, { marked: true })).toBe("no-text");
    expect(why({ label: "다​음" }, { marked: true })).toBe("obscured");
    expect(why({ label: "다음" }, { marked: true })).toBe("marked");
    expect(why({ label: "다음" })).toBe("unasked");
  });

  it("PM-29 이름 밖의 글에 위험한 말이 있으면 묻는다", () => {
    expect(why({ label: "다음", seen: ["다음", "결제"] })).toBe("danger-word");
    expect(why({ label: "", seen: ["결제"] })).toBe("danger-word");
    expect(why({ label: "다음", seen: ["다음", "도움말"] })).toBe("unasked");
  });

  it("PM-29 M2 다른 글을 더해 묻던 것이 묻지 않게 되는 조합은 없다", () => {
    for (const label of ["다음", "결제", "", "›", "다​음"])
      for (const marked of [undefined, false, true])
        for (const pressAllowed of [false, true])
          for (const kind of [{}, { tag: "div", role: "tab" }, { tag: "a", href: "https://x.com/next" }])
            for (const seen of [[], ["다음"], ["결제"]])
              for (const seenCut of [false, true]) {
                const over = { pressAllowed, ...kind, ...(marked !== undefined ? { marked } : {}) };
                if (decide({ label }, over).asks) expect(decide({ label, seen, seenCut }, over).asks).toBe(true);
              }
  });

  it("PM-29 M3 이름에 글자가 없으면 다른 글이 있어도 지금처럼 묻는다", () => {
    for (const label of ["", "›"]) expect(why({ label, seen: ["다음"] })).toBe("no-text");
  });

  it("PM-29 M4 익명 창과 표시 없는 탭·링크는 지금처럼 묻지 않는다", () => {
    const texts = { label: "결​제", seen: ["결제"] };
    expect(decide(texts, { window: "anonymous" }).asks).toBe(false);
    expect(decide(texts, { tag: "div", role: "tab" }).asks).toBe(false);
    expect(decide(texts, { tag: "a", href: "https://x.com/next" }).asks).toBe(false);
  });
});

describe("창의 이름과 직전 재확인 (T-2039)", () => {
  it("PM-29 이름 밖의 위험한 글은 이름 뒤에 붙고, 이름이 이미 말하면 그대로다", () => {
    expect(riskyName({ label: "다음", seen: ["다음", "결제"] })).toBe("다음: 결제");
    expect(riskyName({ label: "", seen: ["결제"] })).toBe("결제");
    expect(riskyName({ label: "결제하기", seen: ["결제하기", "바로 결제"] })).toBe("결제하기");
    expect(riskyName({ label: "예약 취소", seen: ["예약 취소", "결제"] })).toBe("예약 취소: 결제");
    expect(riskyName({ label: "다음", seen: ["다음", "도움말"] })).toBe("다음");
    expect(riskyName({ label: "다음", seen: [`${"가".repeat(400)} 결제`] })).toContain("결제");
  });

  it("PM-29 새 위험만 바뀐 것으로 본다", () => {
    const before = { label: "다음", seen: ["다음", "결제"] };
    expect(becameRisky({ label: "다음", seen: ["삭제"] }, before)).toBe(true);
    expect(becameRisky({ label: "다음", seen: ["결제", "3"] }, before)).toBe(false);
    expect(becameRisky(before, { label: "다음" })).toBe(true);
    expect(becameRisky({ label: "다음", seen: ["도​움"] }, { label: "다음" })).toBe(true);
    expect(becameRisky({ label: "다음", seen: ["4"] }, { label: "다음", seen: ["3"] })).toBe(false);
  });
});
