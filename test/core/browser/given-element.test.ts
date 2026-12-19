/**
 * 번호가 지금 가리키는 요소가 번호를 준 때의 그 요소인가 (T-2033 design §5 G).
 */
import { describe, expect, it } from "vitest";
import { driftOf, type ElementNow, type GivenElement } from "../../../src/core/browser/given-element.js";

const A = "https://a.com";
const given = (over: Partial<GivenElement> = {}): GivenElement => ({ kind: "button", name: "담기", ...over });
const now = (over: Partial<ElementNow> = {}): ElementNow => ({ kind: "button", name: "담기", gone: false, ...over });
const named = (then: string, later: string, to?: [string | undefined, string | undefined]) =>
  driftOf(given({ name: then, ...(to?.[0] ? { to: to[0] } : {}) }), now({ name: later, ...(to?.[1] ? { to: to[1] } : {}) }), true);

describe("같은 노드 (T-2033 D4)", () => {
  it.each([["좋아요 12", "좋아요 13"], ["12,000원", "9,900원"], ["3분 전", "4분 전"], ["남은 시간 03:12", "남은 시간 03:09"], ["장바구니", "장바구니 (1)"], ["♡ 12", "♡ 13"]])("G1 (T-2033) 수만 다른 이름은 같다: %s → %s", (then, later) => {
    expect(named(then, later)).toBeUndefined();
  });

  it.each([["담기", "바로 결제"], ["삭제", "삭제 취소"], ["3분 전", "3시간 전"], ["담기", ""], ["", "결제"], ["♡", "♥"]])("G2 PM-29 (T-2033) 글이 다르면 다르다: %s → %s", (then, later) => {
    expect(named(then, later)).toBe("changed");
  });

  it("G3·G4 (T-2033) 수뿐인 이름은 주소가 같을 때만 같다", () => {
    expect(named("14", "15", [`${A}/cart`, `${A}/cart`])).toBeUndefined();
    expect(named("14", "15", [`${A}/d/14`, `${A}/d/15`])).toBe("changed");
    expect(named("14", "15")).toBe("changed");
    expect(named("14", "14")).toBeUndefined();
  });

  it.each([["/p?id=1", "/p?id=1&utm=x", undefined], ["/p", "/p?ref=2", undefined], ["/p/1", "/p/2", "changed"], ["/p?id=1", "/p?id=2", "changed"], ["/p?id=1", "/p", "changed"]])("G5·G6 (T-2033) 주소 %s → %s", (then, later, drift) => {
    expect(named("보기", "보기", [A + then, A + later])).toBe(drift);
  });

  it("G6 (T-2033) 호스트가 다르거나 주소가 없어지면 다르고, 없던 주소가 생긴 것은 같다", () => {
    expect(named("보기", "보기", [`${A}/p`, "https://b.com/p"])).toBe("changed");
    expect(named("보기", "보기", [`${A}/p`, undefined])).toBe("changed");
    expect(named("보기", "보기", [undefined, `${A}/p`])).toBeUndefined();
  });

  it("G1·G2 (T-2033) 100자에서 잘린 이름은 둘 다 있는 데까지 견준다", () => {
    const long = (price: string, first = "인기 코인") => `${first} ${price} ${"비트코인 이더리움 ".repeat(20)}`.slice(0, 100);
    expect(named(long("$9.1"), long("$47,221.24"))).toBeUndefined();
    expect(named(long("$9.1"), long("$9.1", "새 코인"))).toBe("changed");
    expect(named(long("$9.1"), "")).toBe("changed");
  });

  it("G7 PM-29 (T-2033) 종류가 다르면 다르다", () => {
    expect(driftOf(given(), now({ kind: "link" }), true)).toBe("changed");
    expect(driftOf(given({ kind: "textbox" }), now(), true)).toBe("changed");
  });

  it("G2 (T-2033) 칸은 이름이 없어지거나 생겨도 같은 칸이지만, 다른 이름이 되면 다르다", () => {
    const field = (then: string, later: string, kind = "input:text") => driftOf(given({ kind, name: then }), now({ kind, name: later }), true);
    expect([field("검색어", ""), field("", "검색어"), field("메모", "", "textarea")]).toEqual([undefined, undefined, undefined]);
    expect([field("검색어", "송금 계좌"), field("켜기", "", "input:checkbox"), field("보내기", "", "input:submit")]).toEqual(["changed", "changed", "changed"]);
  });
});

describe("둘레 (T-2033 D5)", () => {
  it.each([[12, 4, undefined], [3, 1, undefined], [undefined, 0, undefined], [12, 3, "around"], [1, 0, "around"]] as const)("G8·G9·G10 (T-2033) %s개 중 %s개 남음 → %s", (near, kept, drift) => {
    expect(driftOf(given(near === undefined ? {} : { near }), now({ kept }), true)).toBe(drift);
  });
});

describe("다른 노드 (T-2033 D3)", () => {
  it("G11 (T-2033) 다시 그려진 같은 요소는 같다", () => {
    expect(driftOf(given({ near: 3, to: `${A}/p` }), now({ gone: true, kept: 3, to: `${A}/p` }), false)).toBeUndefined();
  });

  it.each<[string, Partial<GivenElement>, Partial<ElementNow>]>([
    ["옛 노드가 남아 있다", {}, { gone: false }],
    ["똑같은 것이 여럿이었다", { twin: true }, {}],
    ["이름이 다르다", {}, { name: "결제" }],
    ["주소가 다르다", { to: `${A}/p` }, { to: `${A}/q` }],
    ["둘레가 다르다", { near: 3 }, { kept: 0 }],
  ])("G12 PM-29 (T-2033) %s → 다른 요소", (_why, then, later) => {
    expect(driftOf(given(then), now({ gone: true, ...later }), false)).toBe("another");
  });
});

describe("마우스가 닿은 뒤 (T-2033 D7)", () => {
  const hovered = (name: string, content?: string, over: Partial<ElementNow> = {}) =>
    driftOf(given({ name: "메뉴", to: `${A}/m` }), now({ name, to: `${A}/m`, ...(content ? { content } : {}), ...over }), true, now({ name: "메뉴", content: "메뉴 하나" }));

  it("S12 (T-2033) 이름이 덧붙거나 든 글이 그대로면 같고, 주소는 보지 않는다", () => {
    expect([hovered("메뉴 하나", "메뉴 하나"), hovered("하나", "메뉴 하나"), hovered("메뉴 (새 창)"), hovered("메뉴", undefined, { to: `${A}/r?u=m` })]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("S5·S12 PM-29 (T-2033) 이름이 바뀌고 든 글도 다르거나 모르면 다르다", () => {
    expect([hovered("결제", "결제"), hovered("결제"), hovered("메뉴", undefined, { kind: "link" })]).toEqual(["changed", "changed", "changed"]);
  });
});
