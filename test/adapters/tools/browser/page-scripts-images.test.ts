/**
 * 큰 이미지 스크립트 (T-1987, design 20261213_t1987-image-sheets §5 P1~P10) — 작은 배치 모델 위에서 실제 글을 돌린다.
 */
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { IMAGES_SCRIPT, PAGE_SCRIPTS, SHEET_SCRIPT, callScript } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { parseImageCounts, parseImageLook } from "../../../../src/contracts/tools/browser.js";
import { cellPlace } from "../../../../src/core/browser/image-sheet.js";
import { FakeBoxModel, FakeImagePage, type FakeImageInput } from "../../../helpers/fake-image-page.js";

function open(images: FakeImageInput[], height?: number) {
  const page = new FakeImagePage(images, height);
  const world = page.newWorld();
  const answers: unknown[] = [];
  const ask = (arg: Record<string, unknown>) => {
    const value = page.run(world, callScript(IMAGES_SCRIPT, arg));
    answers.push(value);
    return value;
  };
  const number = () => {
    const counts = parseImageCounts(ask({ op: "number", minWidth: 300, minHeight: 150 }));
    if (!counts.ok) throw new Error("unexpected counts");
    return counts.value;
  };
  const show = (n: number, over: Record<string, unknown> = {}) => {
    const look = parseImageLook(ask({ op: "show", n, top: 0, bottom: 1, pad: 0, ...over }));
    if (!look.ok) throw new Error("unexpected place");
    return look.value;
  };
  ask({ op: "start", create: true });
  return { page, ask, number, show, answers };
}

describe("IMAGES_SCRIPT", () => {
  it("P0 문법 오류가 없고 목록에 있으며 기다리거나 누르지 않고, 로그인 상태를 읽지 않는다 (PM-27·PM-29)", () => {
    for (const script of [IMAGES_SCRIPT, SHEET_SCRIPT]) {
      expect(() => new vm.Script(script)).not.toThrow();
      expect(PAGE_SCRIPTS).toContain(script);
      for (const forbidden of ["cookie", "localStorage", "sessionStorage", "indexedDB", "fetch(", "XMLHttpRequest", "setTimeout"]) {
        expect(script, forbidden).not.toContain(forbidden);
      }
    }
    for (const forbidden of [".focus(", ".click(", "dispatchEvent", ".submit(", ".value =", "setAttribute", ".style", "classList"]) {
      expect(IMAGES_SCRIPT, forbidden).not.toContain(forbidden);
    }
  });

  it("P1 300×150 부터 문서 순서로 번호를 주고 나머지는 센다", () => {
    const { number, show } = open([
      { top: 0, width: 300, height: 150 },
      { top: 200, width: 299, height: 150 },
      { top: 400, width: 300, height: 149 },
      { top: 600, width: 400, height: 200 },
      { top: 900, width: 500, height: 200 },
      { top: 900, width: 0, height: 0 },
    ]);
    expect(number()).toEqual({ count: 3, small: 2, noRoom: 1 });
    expect([1, 2, 3].map((n) => show(n)).map((look) => (look.state === "shown" ? look.imageWidth : look.state))).toEqual([300, 400, 500]);
  });

  it("P2 앞쪽에 새 이미지가 생겨도 준 번호는 그대로고 새 것은 다음 번호다", () => {
    const { page, number, show } = open([{ top: 100, width: 400 }, { top: 900, width: 500 }]);
    number();
    page.add({ top: 1700, width: 600 }, 0);
    expect(number().count).toBe(3);
    expect([1, 2, 3].map((n) => show(n)).map((look) => (look.state === "shown" ? look.imageWidth : look.state))).toEqual([400, 500, 600]);
  });

  it("P3 자리가 없거나 접힌 상자 밖이면 hidden 이고 그 상자를 스크롤하지 않는다", () => {
    const fold = new FakeBoxModel(0, 500, 3000, "hidden");
    const { page, number, show } = open([{ top: 0, height: 400, box: fold }, { top: 900, box: fold, lazy: true }, { top: 3000 }], 5000);
    number();
    expect(show(1).state).toBe("shown");
    expect(show(2).state).toBe("hidden");
    page.images[2]!.height = 0;
    expect(show(3).state).toBe("hidden");
    expect(fold.scrollTop).toBe(0);
  });

  it("P4 고정된 덮개가 가리면 covered, 구석의 작은 버튼은 아니다", () => {
    const { page, number, show } = open([{ top: 0, height: 900 }]);
    number();
    page.covers = [{ top: 0, bottom: 800, position: "fixed" }];
    expect(show(1).state).toBe("covered");
    page.covers = [{ top: 960, bottom: 1000, position: "fixed" }];
    expect(show(1).state).toBe("shown");
  });

  it("P5 주소나 크기가 달라지면 changed — 2px 까지는 같은 이미지다", () => {
    const { page, number, show } = open([{ top: 0 }, { top: 700 }, { top: 1400 }, { top: 2100 }]);
    number();
    for (const n of [1, 2, 3, 4]) show(n, { mark: true });
    page.images[0]!.src = "https://cdn.a.com/other.webp";
    page.images[1]!.width += 2;
    page.images[2]!.width += 3;
    expect([1, 2, 3].map((n) => show(n).state)).toEqual(["changed", "shown", "changed"]);
    page.images[3]!.isConnected = false;
    expect(show(4).state).toBe("changed");
    expect(show(9).state).toBe("unknown");
  });

  it("P6 아직 안 떴거나 자리만 채운 작은 그림이면 loading", () => {
    const { number, show } = open([{ top: 0, never: true }, { top: 700, naturalWidth: 10 }]);
    number();
    expect([show(1).state, show(2).state]).toEqual(["loading", "loading"]);
  });

  it("P7 스크롤되는 안쪽 상자는 스크롤해 데려오고 창과 상자를 돌려놓는다", () => {
    const inner = new FakeBoxModel(1500, 700, 4000, "auto");
    inner.scrollTop = 120;
    const { page, ask, number, show } = open([{ top: 4300, height: 500, box: inner }], 6000);
    page.y = 333;
    ask({ op: "start", create: true });
    number();
    const look = show(1);
    expect(look.state).toBe("shown");
    expect(inner.scrollTop).not.toBe(120);
    const r = page.rectOf(page.images[0]!);
    expect(r.top).toBeGreaterThanOrEqual(0);
    expect(r.bottom).toBeLessThanOrEqual(page.view);
    ask({ op: "home" });
    expect([page.y, inner.scrollTop]).toEqual([333, 120]);
  });

  it("PM-27 P8 어느 답에도 이미지의 주소·대체 글·바이트가 없다", () => {
    const { number, show, answers } = open([
      { top: 0, src: "https://cdn.a.com/1.webp?token=secret" },
      { top: 700, src: "data:image/png;base64,AAAA" },
      { top: 1400, src: "https://cdn.a.com/3.webp?token=secret", never: true },
    ]);
    number();
    for (const n of [1, 2, 3, 4]) show(n, { mark: true });
    for (const word of ["secret", "http", "data:", "cdn", "치수표", "AAAA"]) expect(JSON.stringify(answers), word).not.toContain(word);
  });

  it("P9 목록이 없는 새 세계는 none 이라고 답한다", () => {
    const page = new FakeImagePage([{ top: 0 }]);
    const world = page.newWorld();
    for (const arg of [{ op: "start" }, { op: "show", n: 1, top: 0, bottom: 1 }, { op: "number" }]) {
      expect(page.run(world, callScript(IMAGES_SCRIPT, arg))).toEqual({ state: "none" });
    }
    expect(page.y).toBe(0);
  });

  it("srcset 으로 고른 이미지는 밀도로 나뉜 원본 너비를 믿지 않는다", () => {
    const { number, show } = open([{ top: 0, naturalWidth: 400, srcset: "a 720w" }, { top: 700, naturalWidth: 400 }]);
    number();
    expect([show(1), show(2)].map((look) => (look.state === "shown" ? look.naturalWidth : look.state))).toEqual([1600, 400]);
  });
});

describe("SHEET_SCRIPT", () => {
  it.each([20, 3])("P10 %i칸을 번호와 함께 제자리에 놓고 다 뜬 뒤 답한다", async (count) => {
    const { document } = parseHTML("<html><body><p>앞 모음</p></body></html>");
    const cells = Array.from({ length: count }, (_, i) => ({ label: `${String(i + 1)}.1`, ...cellPlace(i), width: 240, height: 180, jpeg: `J${String(i)}` }));
    const drawn = vm.runInContext(callScript(SHEET_SCRIPT, { cells, cellWidth: 240, labelHeight: 20 }), vm.createContext({ document, window: {}, Promise, Error })) as Promise<unknown>;
    let done = false;
    void drawn.then(() => (done = true));
    const images = [...document.querySelectorAll("img")] as unknown as Array<{ onload: () => void; getAttribute(name: string): string }>;
    await Promise.resolve();
    expect(done).toBe(false);
    for (const image of images) image.onload();
    expect(await drawn).toEqual({ cells: count });
    expect([...document.querySelectorAll("div")].map((d) => d.textContent)).toEqual(cells.map((c) => c.label));
    expect(images.map((i) => i.getAttribute("src"))).toEqual(cells.map((c) => `data:image/jpeg;base64,${c.jpeg}`));
    for (const el of document.querySelectorAll("div, img")) {
      const [left, top, width, height] = ["left", "top", "width", "height"].map((k) => Number(new RegExp(`(?:^|;)${k}:([\\d.]+)px`).exec(el.getAttribute("style") ?? "")?.[1]));
      expect(left! + width!).toBeLessThanOrEqual(1240);
      expect(top! + height!).toBeLessThanOrEqual(1096);
    }
    expect(document.querySelector("p")).toBeNull();
  });
});
