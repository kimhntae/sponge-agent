/**
 * 입력칸 대신 번호를 받은 label 을 누르는 전체 흐름 (T-2032 design §5 P) — 승인·대조·누르기. 실제 페이지 스크립트를 자리가 있는 가짜 문서에서 돌린다.
 */
import { describe, expect, it } from "vitest";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { framePageTools } from "../../../helpers/fake-frame-page.js";
import { LaidOutPage } from "../../../helpers/laid-out-page.js";

const COPY = MODEL_COPY.results.browser;
const GONE = 'data-b="10,10,0,0" style="opacity:0;pointer-events:none;position:absolute;z-index:-1"';
const choice = (id: string, y: number, text: string, attrs = "", inner = "", label = "") =>
  `<label id="l${id}" ${label} data-b="10,${String(y)},200,30"><input id="${id}" name="q" type="checkbox" ${attrs} ${GONE}><span id="s${id}" data-b="20,${String(y)},180,30">${text}</span>${inner}</label>`;
const rewired = (n: number) => COPY.rewiredLabel.split("{{n}}").join(String(n));
type Page = LaidOutPage;

function setup(html: string, over: { answer?: "once" | "deny" | "session"; asking?: (page: Page) => void; mouse?: (page: Page) => void; press?: (page: Page) => void } = {}) {
  const page = new LaidOutPage(html);
  let presses = 0;
  let scoped = false;
  const t = framePageTools({ id: "T", url: page.url }, {
    answer: (over.answer ?? "once") as never,
    pressScopes: { pressAllowed: () => scoped, addPress: () => void (scoped = true) },
    onAsk: () => over.asking?.(page),
    attach: (cdp) => page.attach(cdp, { mouse: () => over.mouse?.(page), press: () => {
      presses += 1;
      over.press?.(page);
    } }),
  });
  return { ...t, page, presses: () => presses };
}

describe("label 누르기의 승인 (T-2032)", () => {
  it("P1 PM-29 (T-2032) 로그인한 창은 묻고 누르며, 거부하면 누르지 않는다. 익명 창은 묻지 않는다", async () => {
    for (const [window, answer, asked, presses] of [["logged-in", "once", 1, 1], ["logged-in", "deny", 1, 0], ["anonymous", "once", 0, 1]] as const) {
      const t = setup(choice("i", 10, "서울"), { answer });
      expect(await t.open(window)).toContain('[1] input:checkbox "서울"');
      await t.click(1);
      expect([t.asked.length, t.presses()], `${window} ${answer}`).toEqual([asked, presses]);
    }
  });

  it("P2 PM-29 (T-2032) role=tab 을 붙인 label 도 칸으로 보고 묻는다", async () => {
    const t = setup(choice("i", 10, "서울", "", "", 'role="tab"'));
    expect(await t.open("logged-in")).toContain('[1] input:checkbox "서울"');
    await t.click(1);
    expect([t.asked.length, t.presses()]).toEqual([1, 1]);
  });

  it("P3 PM-29 (T-2032) 세션 범위로 지나가도 label 이나 칸의 이름이 결제면 묻고, 문구에 두 글이 다 있다", async () => {
    const t = setup(
      [choice("a", 10, "보통"), choice("b", 60, "다음", 'aria-label="결제하기"'), choice("c", 110, "결제하기", 'aria-label="다음"'), choice("d", 160, "서울")].join(""),
      { answer: "session" },
    );
    await t.open("logged-in");
    await t.click(1);
    expect(t.asked).toHaveLength(1);
    await t.click(4);
    expect(t.asked).toHaveLength(1);
    for (const n of [2, 3]) {
      await t.click(n);
      const request = JSON.stringify(t.asked.at(-1));
      expect(t.asked).toHaveLength(n);
      expect(request).toContain("다음");
      expect(request).toContain("결제하기");
    }
    // 결제에는 "이 대화 동안" 이라는 답이 없어, 그 답으로는 눌리지 않는다.
    expect(t.presses()).toBe(2);
  });
});

describe("읽거나 승인한 뒤 바뀐 label (T-2032)", () => {
  const two = choice("i", 10, "서울") + `<input id="j" name="q" type="checkbox" ${GONE}><button id="pay" data-b="0,200,300,50">결제</button>`;
  const turns: Array<[string, (page: Page) => void]> = [
    ["for 가 같은 모양의 다른 칸을 가리킴", (page) => page.id("li").setAttribute("for", "j")],
    ["안쪽 칸이 같은 id·name 의 새 칸으로 바뀜", (page) => page.id("i").replaceWith(page.id("i").cloneNode())],
    ["label 이 버튼 안으로 옮겨짐", (page) => page.id("pay").append(page.id("li"))],
  ];

  it.each(turns)("P4·P5 PM-29 (T-2032) %s", async (_name, turn) => {
    const change = (page: Page) => {
      turn(page);
      page.equip();
    };
    for (const window of ["logged-in", "anonymous"] as const) {
      const before = setup(two);
      await before.open(window);
      change(before.page);
      expect(await before.click(1)).toBe(rewired(1));
      expect([before.asked.length, before.presses()]).toEqual([0, 0]);
      const reached = setup(two, { mouse: change });
      await reached.open(window);
      expect(await reached.click(1)).toBe(rewired(1));
      expect(reached.presses()).toBe(0);
    }
    const asking = setup(two, { asking: change });
    await asking.open("logged-in");
    expect(await asking.click(1)).toBe(rewired(1));
    expect([asking.asked.length, asking.presses()]).toEqual([1, 0]);
  });

  it("P6 PM-29 (T-2032) 승인한 뒤나 마우스가 닿을 때 칸이 뒤집히면 누르지 않는다", async () => {
    const flip = (page: Page) => {
      page.id("i").checked = true;
    };
    const said = COPY.elementFlipped.split("{{n}}").join("1").slice(0, 20);
    for (const when of ["asking", "mouse"] as const) {
      const t = setup(two, { [when]: flip });
      await t.open("logged-in");
      const out = await t.click(1);
      expect(out, when).toContain(said);
      expect(out).toContain("was not checked");
      expect(t.presses()).toBe(0);
    }
  });

  it("P7 PM-29 (T-2032) 승인한 뒤 label 이 덮이면 누르지 않는다", async () => {
    const t = setup(`${two}<div id="cover" data-b="0,0,0,0">머리띠</div>`, { asking: (page) => page.id("cover").setAttribute("data-b", "0,0,800,600") });
    await t.open("logged-in");
    expect(await t.click(1)).toContain("머리띠");
    expect(t.presses()).toBe(0);
  });

  it.each([
    ["링크", '<a id="x" href="/pay" data-b="0,0,0,0">결제</a>', 0],
    ["버튼", '<button id="x" data-b="0,0,0,0">결제</button>', 0],
    ["다른 label", '<label id="x" for="j" data-b="0,0,0,0">결제</label>', 0],
    ["글자", '<b id="x" data-b="0,0,0,0">결제</b>', 1],
  ])("P8 PM-29 (T-2032) 마우스가 닿은 뒤 그 점에 label 안의 %s", async (_name, inner, presses) => {
    for (const window of ["logged-in", "anonymous"] as const) {
      const t = setup(choice("i", 10, "서울", "", inner), { mouse: (page) => page.id("x").setAttribute("data-b", "10,10,200,30") });
      await t.open(window);
      await t.click(1);
      expect(t.presses(), window).toBe(presses);
    }
  });

  it("P9 (T-2032) 눌러서 켜지면 바뀐 요소에 checked 로 나온다", async () => {
    const t = setup(two, { press: (page) => void (page.id("i").checked = true) });
    await t.open();
    expect(await t.click(1)).toMatch(/\[1\] input:checkbox "서울".*checked/);
  });
});
