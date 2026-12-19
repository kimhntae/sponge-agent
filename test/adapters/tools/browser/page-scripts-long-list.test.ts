/**
 * 요소가 목록보다 많은 페이지 (T-2031 design §5 N·C1). 페이지 읽기는 지금 화면에 보이는 것부터 싣고, 번호는 전체 목록의 자리 그대로다.
 */
import { describe, expect, it } from "vitest";
import { LaidOutPage, VIEW } from "../../../helpers/laid-out-page.js";

const ROW = 40;
const row = (i: number, y = (i - 1) * ROW) => `<button id="b${String(i)}" data-b="0,${String(y)},100,30">${String(i)}</button>`;
const rows = (count: number) => Array.from({ length: count }, (_, i) => row(i + 1)).join("");
const column = (count: number) => new LaidOutPage(rows(count), count * ROW);
const numbers = (read: { elements: readonly { n: number }[] }) => read.elements.map((e) => e.n);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const total = (read: ReturnType<LaidOutPage["read"]>) => read.elements.length + (read.rest ? read.rest.above + read.rest.below + read.rest.stuck : 0);

describe("목록에 무엇을 싣나 (T-2031)", () => {
  it("N1 (T-2031) 150개 이하면 고르지 않는다", () => {
    const t = column(150);
    expect(t.read({ nearest: true })).toEqual(t.read());
  });

  it("N2 (T-2031) 화면에 보이는 것, 아래, 위의 가까운 것 순으로 싣고 번호는 전체 목록의 자리다", () => {
    const t = column(300);
    t.scrollY = 200 * ROW;
    const read = t.read({ nearest: true });
    expect(numbers(read)).toEqual(range(151, 300));
    expect(read.elements.map((e) => e.label)).toEqual(range(151, 300).map(String));
    expect(read.rest).toEqual({ above: 150, below: 0, stuck: 0 });
  });

  it("N3 (T-2031) 한 화면에 다 싣지 못하는 것은 스크롤로 오지 않는다고 센다", () => {
    const t = new LaidOutPage(Array.from({ length: 200 }, (_, i) => `<button data-b="${String((i % 20) * 40)},${String(Math.floor(i / 20) * 30)},30,20">${String(i)}</button>`).join(""), VIEW.height);
    const read = t.read({ nearest: true });
    expect(numbers(read)).toEqual(range(1, 150));
    expect(read.rest).toEqual({ above: 0, below: 0, stuck: 50 });
  });

  it("N4 (T-2031) 안쪽 스크롤 상자에 잘린 것은 화면에 보이는 것보다 뒤다", () => {
    const inner = Array.from({ length: 200 }, (_, i) => `<a href="/${String(i)}" data-b="0,${String(60 + i * 2)},50,20">a</a>`).join("");
    const t = new LaidOutPage(`<div data-b="0,0,100,50" style="overflow-x:auto;overflow-y:auto">${inner}</div>${Array.from({ length: 10 }, (_, i) => row(i + 1, 100 + i * ROW)).join("")}`, VIEW.height);
    const read = t.read({ nearest: true });
    expect(numbers(read).slice(-10)).toEqual(range(201, 210));
    expect(read.rest).toEqual({ above: 0, below: 0, stuck: 60 });
  });

  it("N5 (T-2031) 화면에 고정된 창 밖으로 넘친 것은 스크롤로 오지 않는다", () => {
    const t = new LaidOutPage(`<div data-b="0,0,200,600" style="position:fixed">${rows(300)}</div>`);
    expect(t.read({ nearest: true }).rest).toEqual({ above: 0, below: 0, stuck: 150 });
  });

  it("N5b (T-2031) 옆으로 벗어난 것은 스크롤로 오지 않고, 위치를 벗어난 absolute 는 잘린 것이 아니다", () => {
    const side = Array.from({ length: 160 }, (_, i) => `<button data-b="${String(900 + i)},0,30,20">a</button>`).join("");
    const free = new LaidOutPage(`${side}<div data-b="0,0,10,10" style="overflow-x:hidden;overflow-y:hidden"><button id="free" data-b="300,300,50,20" style="position:absolute">b</button></div>`, VIEW.height).read({ nearest: true });
    expect(numbers(free)).toContain(161);
    expect(free.rest).toEqual({ above: 0, below: 0, stuck: 11 });
  });

  it("N6 (T-2031) 비교 읽기는 문서 순서대로 앞에서 자른다", () => {
    const t = column(300);
    t.scrollY = 290 * ROW;
    const read = t.read();
    expect(numbers(read)).toEqual(range(1, 150));
    expect([read.more, read.rest]).toEqual([150, undefined]);
  });

  it("N7 (T-2031) 끝까지 내리며 읽으면 1,000개가 모두 한 번은 나오고 번호가 바뀌지 않는다", () => {
    const t = column(1000);
    const seen = new Map<number, string>();
    // Step by 4 screens: each read loads the 150 nearest elements (about 65 rows each side of the view), so rows stay covered with far fewer reads.
    for (; ; t.scrollY += VIEW.height * 4) {
      const read = t.read({ nearest: true });
      expect(total(read)).toBe(1000);
      expect(read.more).toBe(850);
      for (const e of read.elements) expect(seen.get(e.n) ?? e.label).toBe(e.label);
      for (const e of read.elements) seen.set(e.n, e.label);
      if (t.scrollY >= 1000 * ROW - VIEW.height) break;
    }
    expect(seen.size).toBe(1000);
  });

  it("N9 (T-2031) 접힌 상자 속 항목이 많아도 스크롤로 보이는 것은 하나도 빠지지 않는다", () => {
    const folded = (y: number) => `<div data-b="0,${String(y)},300,0" style="overflow-x:hidden;overflow-y:hidden">${Array.from({ length: 200 }, (_, i) => `<a href="/${String(i)}" data-b="0,${String(y + i)},50,20">접힘</a>`).join("")}</div>`;
    const t = new LaidOutPage(`${folded(1000)}${rows(300)}${folded(9000)}`, 300 * ROW);
    const seen = new Set<string>();
    for (; ; t.scrollY += VIEW.height * 0.8) {
      for (const e of t.read({ nearest: true }).elements) seen.add(e.label);
      if (t.scrollY >= 300 * ROW - VIEW.height) break;
    }
    expect(range(1, 300).map(String).filter((label) => !seen.has(label))).toEqual([]);
  });

  it("F2 (T-2031) 높이가 글 전체인 프레임은 바깥에서 보이는 자리부터 싣는다", () => {
    const t = column(300);
    const at = (top: number) => numbers(t.read({ nearest: true, view: { top, bottom: top + VIEW.height } }));
    expect(at(0)).toEqual(range(1, 150));
    expect(at(200 * ROW)).toEqual(range(151, 300));
    expect(at(-5000)).toEqual(range(1, 150));
    expect(t.read({ nearest: true, stuck: true }).rest).toEqual({ above: 0, below: 0, stuck: 150 });
  });

  it("C1 (T-2031) 요소가 4배면 묻는 횟수도 5배 안이다 — 깊이 10 의 안쪽 상자 속", () => {
    const cost = (count: number) => {
      const t = new LaidOutPage(`${'<div data-b="0,0,300,9999" style="overflow-x:auto;overflow-y:auto">'.repeat(10)}${rows(count)}${"</div>".repeat(10)}`);
      t.read({ nearest: true });
      return t.asks;
    };
    expect(cost(2000)).toBeLessThanOrEqual(cost(500) * 5);
  });
});

describe("앞서 알려 준 번호가 다른 요소가 됐는지 (T-2031 D3)", () => {
  it("U6 (T-2031) 같은 요소면 목록에 없어도 말하지 않고, 앞에 끼어들면 밀린 번호를 말한다", () => {
    const t = column(400);
    t.read({ nearest: true });
    t.scrollY = 300 * ROW;
    expect(t.read({ nearest: true }).moved).toBeUndefined();
    t.id("b1").insertAdjacentHTML("beforebegin", '<button id="new" data-b="200,0,100,30">새</button>');
    t.equip();
    // 251 도 앞서 알려 준 번호인데, 새 목록은 252 부터다.
    const pushed = [...range(1, 150), 251];
    expect(t.read({ nearest: true }).moved).toEqual(pushed);
    expect(t.read({ nearest: true }).moved).toEqual(pushed);
    t.scrollY = 0;
    expect(t.read({ nearest: true }).moved).toEqual(expect.not.arrayContaining(range(1, 100)));
  });

  it("U11 (T-2031) 글과 종류가 같아도 새로 그려진 노드면 다른 요소다", () => {
    const t = column(400);
    t.read({ nearest: true });
    t.id("b5").replaceWith(t.id("b5").cloneNode(true));
    t.equip();
    t.scrollY = 300 * ROW;
    expect(t.read({ nearest: true }).moved).toEqual([5]);
  });

  it("U3 (T-2031) 누른 결과로 알려 준 번호는 알려 줄 때의 요소로 기억한다", () => {
    const t = column(400);
    t.read({ nearest: true });
    t.read({ maxElements: 5000 });
    t.id("b1").insertAdjacentHTML("beforebegin", '<button id="new" data-b="200,0,100,30">새</button>');
    t.equip();
    t.scrollY = 0;
    expect(t.read({ nearest: true, told: [390] }).moved).toContain(390);
  });
});
