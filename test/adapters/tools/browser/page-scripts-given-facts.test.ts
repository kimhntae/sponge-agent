/**
 * 번호를 줄 때와 지금의 사실을 페이지 스크립트가 어떻게 싣는가 (T-2033 design §5 P).
 */
import { describe, expect, it } from "vitest";
import { TARGET_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { LaidOutPage } from "../../../helpers/laid-out-page.js";

const add = (i: number) => `<button id="b${String(i)}" data-b="0,${String(i * 40)},90,30">담기</button>`;
const card = (i: number, text: string) => `<div><p>${text}</p>${add(i)}</div>`;
const givenOf = (page: LaidOutPage) => page.read().given!;

describe("번호를 줄 때의 사실 (T-2033 D5)", () => {
  it("P1·P2 (T-2033) 다른 칸에 없는 말만, 수는 빼고, 12개까지 적는다", () => {
    const words = Array.from({ length: 20 }, (_, i) => `말${String.fromCharCode(0xac00 + i)}`).join(" ");
    const page = new LaidOutPage(card(0, "사과 1,200원 무료배송") + card(1, "바나나 900원 무료배송") + card(2, words));
    const [apple, banana, many] = givenOf(page);
    expect([apple!.near, banana!.near, apple!.up]).toEqual([["사과"], ["바나나"], 1]);
    expect(many!.near).toHaveLength(12);
  });

  it("P3 (T-2033) 이름이 하나뿐이면 둘레가 없고, 가릴 수 없이 같으면 그렇다고 적는다", () => {
    expect(givenOf(new LaidOutPage(card(0, "사과")))).toEqual([{ n: 1, id: 1 }]);
    expect(givenOf(new LaidOutPage(add(0) + add(1)))).toEqual([{ n: 1, id: 1, twin: true }, { n: 2, id: 2, twin: true }]);
  });

  it("P2 (T-2033) 칸에 든 글은 이름에도 둘레에도 없다", () => {
    const page = new LaidOutPage([0, 1].map((i) => `<div><p>상품${String(i)}</p><textarea aria-label="메모" data-b="0,${String(i * 90)},90,30">비밀글${String(i)}</textarea>${add(i + 5)}</div>`).join(""));
    expect(JSON.stringify(givenOf(page))).not.toContain("비밀글");
    expect(JSON.stringify(page.ask(TARGET_SCRIPT, { n: 1, typing: false, given: { id: 1 } }))).not.toContain("비밀글");
  });

  it("P3 (T-2033) 아직 안 그려져 이름이 빈 요소는 든 글을 이름으로 적는다", () => {
    const page = new LaidOutPage(`<button id="b" data-b="0,0,90,30">Buy now</button>`);
    Object.defineProperty(page.id("b"), "innerText", { configurable: true, get: () => "" });
    const read = page.read();
    expect([read.elements[0]!.label, read.given![0]!.name]).toEqual(["", "Buy now"]);
  });

  it("P4 (T-2033) 다시 읽어도 노드의 표식은 그대로이고, 물었을 때만 지금의 사실을 같은 답에 싣는다", () => {
    const page = new LaidOutPage(card(0, "사과") + card(1, "바나나"));
    expect(page.read({ replaceList: false }).given).toEqual(page.read().given);
    expect(page.target(1)).not.toHaveProperty("now");
    page.id("b0").setAttribute("style", "pointer-events:none");
    expect(page.ask(TARGET_SCRIPT, { n: 1, typing: false, given: { id: 1, near: ["사과"], up: 1 } })).toMatchObject({ ok: false, reason: "covered", now: { id: 1, gone: false, kind: "button", name: "담기", kept: 1 } });
  });
});

describe("긴 페이지의 비용 (T-2033 W3)", () => {
  /** 읽는 동안 나무와 속성을 훑은 횟수. */
  const cost = (count: number, label: (i: number) => string) => {
    const depth = 10;
    const page = new LaidOutPage(Array.from({ length: count }, (_, i) => `${"<div>".repeat(depth)}<p>글${String(i)}</p><button data-b="0,${String(i)},9,9" aria-label="${label(i)}"></button>${"</div>".repeat(depth)}`).join(""));
    let steps = 0;
    const any = page.context["document"] as { querySelector(s: string): object };
    for (const name of ["firstChild", "nextSibling", "parentElement"]) {
      let at = any.querySelector("button");
      while (at && !Object.getOwnPropertyDescriptor(at, name)) at = Object.getPrototypeOf(at) as object;
      const own = Object.getOwnPropertyDescriptor(at, name)!;
      Object.defineProperty(at, name, { ...own, get(this: object) { steps += 1; return own.get!.call(this) as unknown; } });
      undo.push(() => void Object.defineProperty(at, name, own));
    }
    try {
      page.read({ maxElements: 5000 });
    } finally {
      for (const back of undo.splice(0)) back();
    }
    return steps + page.asks;
  };
  const undo: Array<() => void> = [];

  it.each([["모두 다른 이름", (i: number) => `단추${String.fromCharCode(0x4e00 + i)}`], ["모두 같은 이름", () => "담기"]] as const)("P5·P6 (T-2033) %s: 요소가 4배면 세는 횟수는 5배 이하", (_name, label) => {
    expect(cost(400, label) / cost(100, label)).toBeLessThanOrEqual(5);
  });
});
