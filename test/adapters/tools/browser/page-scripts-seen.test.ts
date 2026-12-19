/**
 * 누르기를 판정할 화면 글 (T-2039 design §5 P1~P12, spec PM-29) — 실제 DESCRIBE_SCRIPT 를 가짜 자리 위에서 돌린다.
 * 실제 Chrome 의 답(스타일로 그린 글·숨김)은 2026-12-14 에 따로 재서 맞췄다.
 */
import { describe, expect, it } from "vitest";
import { LaidOutPage } from "../../../helpers/laid-out-page.js";
import { decideLoggedInAction } from "../../../../src/core/security/browser-action.js";

const AT = 'data-b="10,10,100,30"';
const button = (inner: string, attributes = "") => `<button ${AT} ${attributes}>${inner}</button>`;

function look(html: string, prepare?: (page: LaidOutPage) => void) {
  const page = new LaidOutPage(html);
  prepare?.(page);
  page.read();
  const described = page.describe();
  if (!described.ok) throw new Error(described.reason);
  const decision = decideLoggedInAction({ window: "logged-in", operation: "click", element: described, pageUrl: page.url, pressAllowed: true });
  return { described, seen: described.seen ?? [], why: decision.asks ? decision.why : "unasked" };
}
const joined = (texts: readonly string[]) => texts.map((text) => text.replace(/\s/g, ""));

describe("DESCRIBE_SCRIPT 의 seen (T-2039)", () => {
  it("PM-29 P1 보통 버튼은 이름 그대로다", () => {
    const { described, seen } = look(button("결제"));
    expect([described.label, seen, described.seenCut]).toEqual(["결제", ["결제"], undefined]);
  });

  it("PM-29 P2 aria-label 에 가린 화면 글도 본다", () => {
    const { described, seen, why } = look(button("결제", 'aria-label="다음"'));
    expect(described.label).toBe("다음");
    expect(seen).toEqual(["다음", "결제"]);
    expect(why).toBe("danger-word");
  });

  it.each([
    ["앞", button("제", `data-before='"결"'`), "결제"],
    ["뒤", button("결", `data-after='"제"'`), "결제"],
    ["이스케이프", button("다음", `data-after='"\\acb0 제" / "x"'`), "결제"],
    ["안쪽 요소", button(`<span data-before='"결제"'></span>`, 'aria-label="다음"'), "결제"],
    ["마우스가 닿으면 뜨는 말풍선", button("다음", `data-after='"삭제"' data-after-style="opacity: 0"`), "삭제"],
  ])("PM-29 P3 스타일로 그린 글을 제자리에서 읽는다 — %s", (_name, html, word) => {
    const { seen, why } = look(html);
    expect(joined(seen).some((text) => text.includes(word))).toBe(true);
    expect(seen.join("")).not.toContain('"');
    expect(why).toBe("danger-word");
  });

  it("PM-29 P4 글이 아닌 content 는 아무것도 더하지 않는다", () => {
    for (const content of ["none", "normal", "url(x.png)", "counter(a)", '""']) expect(look(button("다음", `data-before='${content}'`)).seen).toEqual(["다음"]);
  });

  it.each(["font-size: 0px", "opacity: 0", "visibility: hidden", "display: none"])("PM-29 P5 %s 인 군말은 글자 사이를 끊지 못한다", (style) => {
    const { seen, why } = look(button(`결<span style="${style}">군말</span>제`));
    expect(joined(seen)).toContain("결제");
    expect(why).toBe("danger-word");
  });

  it("PM-29 P6 자리를 나눈 글자와 사이를 띄운 낱말도 읽는다", () => {
    expect(look(button("<span>p</span><span>a</span><span>y</span>")).why).toBe("danger-word");
    const inline = "display: inline";
    expect(look(button(`<i style="${inline}">Next</i><i style="${inline}; margin-left: 8px">Pay</i>`)).why).toBe("danger-word");
  });

  it("PM-29 P7 100자 뒤의 글도 읽는다", () => {
    const { described, why } = look(button(`${"가".repeat(101)} 결제`));
    expect(described.label).toHaveLength(100);
    expect(why).toBe("danger-word");
  });

  it.each([
    ["title", button("다음", 'title="결제"')],
    ["안쪽 그림의 alt", button('다음 <img alt="결제">')],
    ["SVG 글", button("<svg><text>결제</text></svg>", 'aria-label="다음"')],
    ["버튼 값", `<input type="submit" ${AT} aria-label="다음" value="결제">`],
    ["체크박스의 label", `<input type="checkbox" id="c" ${AT} aria-label="동의"><label for="c">결제 동의</label>`],
  ])("PM-29 P8 %s 도 읽는다", (_name, html) => {
    expect(look(html).why).toBe("danger-word");
  });

  it("PM-29 P9 열린 shadow root 안의 글을 읽는다", () => {
    const { seen } = look(button('<x-a id="host"></x-a>', 'aria-label="다음"'), (page) => {
      const host = page.id("host");
      const inside = host.cloneNode();
      inside.insertAdjacentHTML("beforeend", "<span>결제</span>");
      Object.defineProperty(host, "shadowRoot", { value: inside });
    });
    expect(seen).toEqual(["다음", "결제"]);
  });

  it.each([
    ["글자 칸", `<input type="text" ${AT} value="비밀글" placeholder="검색">`],
    ["textarea", `<textarea ${AT} placeholder="메모">비밀글</textarea>`],
    ["select", `<select ${AT} aria-label="정렬"><option>결제순</option></select>`],
  ])("PM-29 P10 %s 에는 판정할 글이 없고 칸의 값도 실리지 않는다", (_name, html) => {
    const { described } = look(html);
    expect(described.seen).toBeUndefined();
  });

  it("PM-29 P10 버튼 안의 칸에 친 글은 실리지 않는다", () => {
    expect(look(`<div role="button" ${AT}>다음<input value="비밀글"></div>`).seen.join()).not.toContain("비밀글");
  });

  it("PM-29 P11 펼치기 전 하위 메뉴의 글은 세지 않는다", () => {
    const { seen, why } = look(button('메뉴<span style="display: none">삭제</span>', 'aria-label="메뉴"'));
    expect([seen, why]).toEqual([["메뉴"], "unasked"]);
  });

  it("PM-29 P12 다 읽지 못할 만큼 길면 그렇다고 말한다", () => {
    for (const inner of ["가".repeat(20_001), "<i>가</i>".repeat(2_001)]) {
      const { described, why } = look(button(inner, 'aria-label="다음"'));
      expect([described.seenCut, why]).toEqual([true, "obscured"]);
    }
  });
});
