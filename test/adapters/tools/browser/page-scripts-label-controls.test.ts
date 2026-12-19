/**
 * 입력칸은 숨고 label 만 눌리는 라디오·체크박스 (T-2032 design §5 L·C2). Ant Design Radio.Button·Bootstrap 4 버튼형의 모양이다.
 */
import { describe, expect, it } from "vitest";
import { LaidOutPage } from "../../../helpers/laid-out-page.js";

const HIDDEN = {
  "크기 0 (Ant Design)": 'data-b="10,10,0,0" style="opacity:0;pointer-events:none;position:absolute;z-index:-1"',
  "pointer-events 없음": 'data-b="10,10,16,16" style="pointer-events:none"',
  "투명하고 그림 뒤": 'data-b="10,10,16,16" style="opacity:0;position:absolute;z-index:-1"',
  "clip 으로 숨김 (Bootstrap 4)": 'data-b="10,10,13,13" style="position:absolute;clip:rect(0px, 0px, 0px, 0px);pointer-events:none"',
  "display 없음": 'style="display:none"',
} as const;
const GONE = HIDDEN["크기 0 (Ant Design)"];
const around = (type: string, hidden: string, attrs = "", text = "서울", label = "") =>
  `<label id="l" ${label} data-b="10,10,100,30"><input id="i" type="${type}" ${attrs} ${hidden}><span id="s" data-b="20,12,80,20">${text}</span></label>`;
const apart = (type: string, hidden: string) => `<p><input id="i" type="${type}" ${hidden}></p><label id="l" for="i" data-b="10,10,100,30">서울</label>`;
const far = (html: string) => html.replace(/data-b="(\d+),(\d+),/g, (_m, x: string, y: string) => `data-b="${x},${String(Number(y) + 2000)},`);
const lines = (html: string) => new LaidOutPage(html).read().elements;

describe.each(["radio", "checkbox"])("label 이 %s 칸 대신 번호를 받는다 (T-2032)", (type) => {
  it.each(Object.entries(HIDDEN))("L1·L2 (T-2032) %s — 품은 label·떨어진 label, 화면 안·밖", (_name, hidden) => {
    for (const html of [around(type, hidden), apart(type, hidden)]) {
      for (const one of [html, far(html)]) expect(lines(one), one).toEqual([{ n: 1, kind: `input:${type}`, label: "서울" }]);
    }
  });

  it("L3 (T-2032) 켜짐은 칸의 지금 값이고 label 의 role 은 나오지 않는다", () => {
    const t = new LaidOutPage(around(type, GONE, "", "서울", 'role="tab"'));
    t.id("i").checked = true;
    expect(t.read().elements).toEqual([{ n: 1, kind: `input:${type}`, label: "서울", states: ["checked"] }]);
    t.id("i").checked = false;
    expect(t.read().elements[0]!.states).toBeUndefined();
    t.id("i").setAttribute("role", "switch");
    expect(t.read().elements[0]!.states).toEqual(["unchecked"]);
    t.read();
    expect(t.describe()).toMatchObject({ ok: true, tag: "input", kind: `input:${type}`, inputType: type, role: "switch", toggles: ["unchecked"] });
  });

  it("L4 PM-29 (T-2032) label 의 글과 칸의 이름이 다르면 둘 다 보인다", () => {
    expect(lines(around(type, GONE, 'aria-label="탈퇴"', "소식 받기"))[0]!.label).toBe("탈퇴: 소식 받기");
    expect(lines(around(type, GONE, 'aria-label="서울"'))[0]!.label).toBe("서울");
    expect(lines(`<b id="n">탈퇴</b>${around(type, GONE, 'aria-labelledby="n"', "소식")}`)[0]!.label).toBe("탈퇴: 소식");
    expect(lines(`${around(type, GONE, "", "소식")}<label for="i">회원</label>`)[0]!.label).toBe("회원: 소식");
  });

  it("L5 (T-2032) 칸이 스스로 눌리면 칸만 나온다", () => {
    for (const own of ['data-b="11,14,8,8"', 'data-b="11,14,8,8" style="opacity:0;position:absolute;z-index:1"']) {
      for (const one of [around(type, own), far(around(type, own))]) {
        const t = new LaidOutPage(one);
        expect(t.read().elements, one).toHaveLength(1);
        expect(t.target()).toMatchObject({ ok: true, x: 15 });
      }
      const listed = new LaidOutPage(around(type, own, "", "서울", 'role="tab"'));
      expect(listed.read().elements.map((e) => e.kind)).toEqual([`input:${type}`]);
    }
  });

  it("L6 (T-2032) 사본이나 품은 옵션이 번호를 받았으면 그 줄만 나온다", () => {
    expect(lines(`<label data-b="10,10,100,30"><input type="${type}" ${GONE}><span role="${type}" data-b="10,10,16,16"></span>서울</label>`).map((e) => e.kind)).toEqual([type]);
    expect(lines(`<div role="option" data-b="0,0,300,40">${around(type, GONE)}</div>`).map((e) => e.kind)).toEqual(["option"]);
  });

  it.each([
    ["disabled 칸", around("T", GONE, "disabled")],
    ["aria-disabled 칸", around("T", GONE, 'aria-disabled="true"')],
    ["움직이는 칸이 없는 label", `<input type="T" ${GONE}><label data-b="10,10,100,30">서울</label>`],
    ["다른 칸을 움직이는 label", `<label for="o" data-b="10,10,100,30">서울<input id="i" type="T" ${GONE}></label><input id="o" type="text" style="display:none">`],
    ["보이지 않는 label", `<label style="visibility:hidden" data-b="10,10,100,30">서울<input type="T" ${GONE}></label>`],
    ["누르기를 안 받는 label", `<label style="pointer-events:none" data-b="10,10,100,30">서울<input type="T" ${GONE}></label>`],
  ])("L7 (T-2032) 줄을 더하지 않는다: %s", (_name, html) => {
    const own = html.replaceAll('"T"', `"${type}"`);
    expect(lines(own)).toEqual([]);
    expect(lines(far(own))).toEqual([]);
  });

  it("L8 (T-2032) label 이 둘이어도 한 줄이다", () => {
    expect(lines(`${around(type, GONE)}<label for="i" data-b="10,60,100,30">회원</label>`)).toEqual([{ n: 1, kind: `input:${type}`, label: "회원: 서울" }]);
  });

  it("L9 PM-29 (T-2032) 다른 요소에 덮인 label 은 번호를 받지 않는다", () => {
    expect(lines(`${around(type, GONE)}<div data-b="0,0,400,400">머리띠</div>`)).toEqual([]);
  });
});

describe("label 안에 다른 누를 것이 있으면 (T-2032 D9)", () => {
  const inside = (inner: string, text = "") =>
    `<label id="l" data-b="10,10,200,30" ${text}><input id="i" type="checkbox" ${GONE}>${inner}동의</label>`;
  const LINK = '<a id="a" href="/terms" data-b="60,10,120,30">약관</a>';

  it.each([["링크", LINK], ["버튼", '<button id="a" data-b="60,10,120,30">결제하기</button>'], ["다른 label", '<label id="a" for="x" data-b="60,10,120,30">결제</label>'], ["onclick", '<b id="a" onclick="pay()" data-b="60,10,120,30">결제</b>']])(
    "L10 PM-29 (T-2032) 가운데가 %s 이면 그 밖의 글을 누르고, 자리가 없으면 번호가 없다",
    (_name, inner) => {
      for (const html of [inside(inner, 'data-t="12,10,40,30"'), far(inside(inner, 'data-t="12,2010,40,30"'))]) {
        const t = new LaidOutPage(html);
        const n = t.read().elements.find((e) => e.kind === "input:checkbox")?.n;
        expect(n, html).toBeDefined();
        expect(t.target(n)).toMatchObject({ ok: true, x: 32 });
        const y = t.target(n) as { y: number };
        expect(t.target(n, [100, y.y])).toMatchObject({ ok: false, reason: "covered" });
      }
      const full = new LaidOutPage(inside(inner.replace("60,10,120,30", "10,10,200,30")));
      expect(full.read().elements.filter((e) => e.kind === "input:checkbox")).toEqual([]);
    },
  );

  it("L7b PM-29 (T-2032) 링크·버튼 안에 든 label 은 번호를 받지 않는다", () => {
    for (const [open, close] of [['<a href="/x" data-b="0,0,300,50">', "</a>"], ['<button data-b="0,0,300,50">', "</button>"], ['<div role="button" data-b="0,0,300,50">', "</div>"]]) {
      expect(lines(`${open!}${around("checkbox", GONE)}${close!}`).map((e) => e.kind)).not.toContain("input:checkbox");
    }
  });
});

describe("읽은 뒤 label 이 다른 칸을 움직이면 (T-2032 D8)", () => {
  const twin = `<input id="j" type="checkbox" ${GONE}>`;
  it.each<[string, string, (t: LaidOutPage) => void]>([
    ["for 가 같은 모양의 다른 칸을 가리킴", apart("checkbox", GONE) + twin, (t) => t.id("l").setAttribute("for", "j")],
    ["for 가 사라짐", apart("checkbox", GONE) + twin, (t) => t.id("l").removeAttribute("for")],
    ["안쪽 칸이 같은 id 의 새 칸으로 바뀜", around("checkbox", GONE), (t) => t.id("i").replaceWith(t.id("i").cloneNode())],
    ["칸이 파일 칸이 됨", around("checkbox", GONE), (t) => t.id("i").setAttribute("type", "file")],
    ["label 이 버튼 안으로 옮겨짐", `${around("checkbox", GONE)}<button id="pay" data-b="0,100,300,50"></button>`, (t) => t.id("pay").append(t.id("l"))],
  ])("P4·P5 PM-29 (T-2032) %s", (_name, html, change) => {
    const t = new LaidOutPage(html);
    expect(t.read().elements[0]).toMatchObject({ kind: "input:checkbox" });
    expect(t.describe()).toMatchObject({ ok: true });
    change(t);
    t.equip();
    expect(t.describe()).toEqual({ ok: false, reason: "rewired" });
    expect(t.target()).toEqual({ ok: false, reason: "rewired" });
  });
});

it("C2 (T-2032) 쌍이 4배면 묻는 횟수도 5배 안이다", () => {
  const cost = (count: number) => {
    const t = new LaidOutPage(Array.from({ length: count }, (_, i) => `<label data-b="10,${String(i * 40)},100,30"><input type="radio" ${GONE}>a</label>`).join(""), count * 40);
    t.read();
    return t.asks;
  };
  expect(cost(160)).toBeLessThanOrEqual(cost(40) * 5);
});
