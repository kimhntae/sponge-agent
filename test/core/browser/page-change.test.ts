/**
 * 누르기 앞뒤 두 읽기의 비교 (T-1864 design §5 C1~C18).
 * 요소는 종류·이름·주소로 문서 순서대로 짝짓고, 본문은 줄의 중복 집합 차, 이동은 `#` 을 뺀 주소로 본다.
 */
import { describe, expect, it } from "vitest";
import { comparePageReads } from "../../../src/core/browser/page-change.js";
import type { PageRead } from "../../../src/contracts/tools/browser.js";

type El = PageRead["elements"][number];

function read(elements: Array<Omit<El, "n">>, text = "", url = "https://a.com/p"): PageRead {
  return { title: "t", url, text, elements: elements.map((e, i) => ({ n: i + 1, ...e })), more: 0 };
}

const b = (label: string, extra: Partial<El> = {}): Omit<El, "n"> => ({ kind: "button", label, ...extra });
const tab = (label: string, selected = false): Omit<El, "n"> => ({ kind: "button", label, ...(selected ? { states: ["selected" as const] } : {}) });
const link = (label: string, href: string): Omit<El, "n"> => ({ kind: "link", label, href });

describe("comparePageReads", () => {
  it("C1 같은 두 읽기는 아무것도 바뀌지 않았다", () => {
    const r = read([b("A"), link("L", "https://a.com/x")], "a\nb");
    expect(comparePageReads(r, r)).toEqual({ moved: false, changed: [], gone: 0, newLines: [], renumbered: false });
  });

  it("C2 탭 두 개의 selected 가 옮겨 가고 패널 글 한 줄이 생긴다", () => {
    const before = read([b("Code"), tab("Maria", true), tab("Carl")], "head\nMaria text");
    const after = read([b("Code"), tab("Maria"), tab("Carl", true)], "head\nCarl text");
    const change = comparePageReads(before, after);
    expect(change.changed).toEqual([
      { n: 2, kind: "button", label: "Maria" },
      { n: 3, kind: "button", label: "Carl", states: ["selected"] },
    ]);
    expect(change.gone).toBe(0);
    expect(change.newLines).toEqual(["Carl text"]);
    expect(change.renumbered).toBe(false);
  });

  it("C3 중간에 요소 6개가 끼어들고 펼친 버튼이 expanded 가 되면 번호가 밀린다", () => {
    const head = [b("a"), b("b"), b("c"), b("d")];
    const before = read([...head, b("Billing"), b("Shipping"), b("Back")]);
    const inserted = ["Address 1", "Address 2", "City", "State", "Zip", "Country"].map((l) => ({ kind: "input:text", label: l }));
    const after = read([...head, b("Billing", { states: ["expanded"] }), ...inserted, b("Shipping"), b("Back")]);
    const change = comparePageReads(before, after);
    expect(change.changed.map((e) => [e.n, e.label])).toEqual([
      [5, "Billing"],
      [6, "Address 1"],
      [7, "Address 2"],
      [8, "City"],
      [9, "State"],
      [10, "Zip"],
      [11, "Country"],
    ]);
    expect(change.renumbered).toBe(true);
    expect(change.gone).toBe(0);
  });

  it("C4 맨 끝에만 붙으면 번호는 밀리지 않는다", () => {
    const before = read([b("a"), b("b")]);
    const after = read([b("a"), b("b"), b("x"), b("y"), b("z")]);
    const change = comparePageReads(before, after);
    expect(change.changed.map((e) => [e.n, e.label])).toEqual([
      [3, "x"],
      [4, "y"],
      [5, "z"],
    ]);
    expect(change.renumbered).toBe(false);
  });

  it("C5 앞쪽 두 요소가 사라지고 하나는 상태가 바뀐다", () => {
    const before = read([b("sub1"), b("sub2"), b("toggle", { states: ["expanded"] }), b("rest")]);
    const after = read([b("toggle"), b("rest")]);
    const change = comparePageReads(before, after);
    expect(change.gone).toBe(2);
    expect(change.changed).toEqual([{ n: 1, kind: "button", label: "toggle" }]);
    expect(change.renumbered).toBe(true);
  });

  it("C6 같은 키 셋 중 세 번째만 disabled 가 되면 그 하나만 바뀌었다", () => {
    const before = read([b("삭제"), b("삭제"), b("삭제")]);
    const after = read([b("삭제"), b("삭제"), b("삭제", { states: ["disabled"] })]);
    expect(comparePageReads(before, after).changed).toEqual([{ n: 3, kind: "button", label: "삭제", states: ["disabled"] }]);
  });

  it("C7 같은 키 링크 둘이 셋이 되면 세 번째만 새로 생겼다", () => {
    const more = link("더보기", "https://a.com/more");
    const change = comparePageReads(read([more, more]), read([more, more, more]));
    expect(change.changed).toEqual([{ n: 3, ...more }]);
    expect(change.gone).toBe(0);
  });

  it("C8 종류·이름이 같고 주소만 다르면 다른 요소다", () => {
    const change = comparePageReads(read([link("다음", "https://a.com/2")]), read([link("다음", "https://a.com/3")]));
    expect(change.gone).toBe(1);
    expect(change.changed).toEqual([{ n: 1, ...link("다음", "https://a.com/3") }]);
  });

  it.each([
    ["current", { current: "page" }],
    ["title", { title: "선택됨" }],
  ])("C9 짝은 같고 %s 만 다르면 바뀐 요소다", (_name, extra) => {
    const change = comparePageReads(read([b("A"), b("B")]), read([b("A"), b("B", extra)]));
    expect(change.changed).toEqual([{ n: 2, kind: "button", label: "B", ...extra }]);
    expect(change.gone).toBe(0);
  });

  it("C10 이름이 바뀌면 옛 요소는 사라지고 새 요소가 생긴다", () => {
    const change = comparePageReads(read([b("열기")]), read([b("닫기")]));
    expect(change.gone).toBe(1);
    expect(change.changed).toEqual([{ n: 1, kind: "button", label: "닫기" }]);
  });

  it("C11 본문 줄은 앞뒤 공백을 걷고 빈 줄은 세지 않는다", () => {
    expect(comparePageReads(read([], "a\nb"), read([], "a\n  c  \n\nb")).newLines).toEqual(["c"]);
  });

  it("C12 같은 줄이 하나 더 생기면 그 줄 하나가 새 줄이다", () => {
    expect(comparePageReads(read([], "가격\n합계"), read([], "가격\n합계\n가격")).newLines).toEqual(["가격"]);
  });

  it.each([
    ["사라지기만", "a\nb\nc", "a\nc"],
    ["순서만 바뀜", "a\nb\nc", "c\nb\na"],
  ])("C13 본문 줄이 %s 하면 새 줄이 없다", (_name, before, after) => {
    expect(comparePageReads(read([], before), read([], after)).newLines).toEqual([]);
  });

  it("C14 # 만 다른 주소는 이동이 아니다", () => {
    expect(comparePageReads(read([], "", "https://a.com/p"), read([], "", "https://a.com/p#sec")).moved).toBe(false);
  });

  it.each([
    ["경로", "https://a.com/p", "https://a.com/q"],
    ["쿼리", "https://a.com/p?x=1", "https://a.com/p?x=2"],
  ])("C15·C16 %s 이 다르면 이동이다", (_name, from, to) => {
    expect(comparePageReads(read([], "", from), read([], "", to)).moved).toBe(true);
  });

  it("C17 끝 요소 하나만 사라지면 번호는 밀리지 않는다", () => {
    const change = comparePageReads(read([b("a"), b("b"), b("c")]), read([b("a"), b("b")]));
    expect(change.gone).toBe(1);
    expect(change.renumbered).toBe(false);
    expect(change.changed).toEqual([]);
  });

  it("C18 새 줄과 바뀐 요소는 뒤 읽기의 문서 순서다", () => {
    const before = read([b("m")], "m");
    const after = read([b("z"), b("m"), b("a")], "z\nm\na");
    const change = comparePageReads(before, after);
    expect(change.changed.map((e) => e.label)).toEqual(["z", "a"]);
    expect(change.newLines).toEqual(["z", "a"]);
  });
});

describe("comparePageReads — 프레임 안 요소 (T-1983)", () => {
  it("G-01 종류와 이름이 같아도 프레임의 호스트가 다르면 다른 요소다", () => {
    const change = comparePageReads(read([b("확인", { frame: "a.com" })]), read([b("확인", { frame: "b.com" })]));
    expect([change.changed.length, change.gone]).toEqual([1, 1]);
    expect(comparePageReads(read([b("확인")]), read([b("확인", { frame: "a.com" })])).gone).toBe(1);
  });
  it("G-02 프레임의 호스트까지 같으면 상태 변화 하나로 본다", () => {
    const change = comparePageReads(read([b("탭", { frame: "a.com" })]), read([b("탭", { frame: "a.com", states: ["selected"] })]));
    expect(change.changed).toEqual([{ n: 1, kind: "button", label: "탭", frame: "a.com", states: ["selected"] }]);
    expect(change.gone).toBe(0);
  });
});
