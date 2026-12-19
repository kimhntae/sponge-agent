/** 프레임 안 칸과 글자 칸처럼 보이는 요소에 치기 (T-1983 design §5 T, spec PM-27·PM-29). 포커스의 사실은 page-scripts.test.ts. */
import { describe, expect, it } from "vitest";
import { framePageTools, type FakeDoc, type FakeElement } from "../../../helpers/fake-frame-page.js";

const WINDOWS = ["anonymous", "logged-in"] as const;
const FIELD: FakeElement = { kind: "input:text", tag: "input", label: "검색" };
const BOX: FakeElement = { kind: "textbox", tag: "div", label: "본문" };
const by = (tag: string, label = "") => ({ tag, label });
const holder = (place: string, tag: string, label = "") => ({ ok: true, holder: { place, tag, name: "", by: by(tag, label) } });

/** 맨 위 [1] 칸 > F [2] 칸·[3] 글자 칸처럼 보이는 요소 > 숨은 입력 프레임 H. */
const tree = (hidden: Partial<FakeDoc> = {}): FakeDoc => ({
  id: "T", url: "https://a.com/p", elements: [FIELD],
  children: [{ id: "F", url: "https://a.com/f", elements: [FIELD, BOX], children: [{ id: "H", url: "about:blank", origin: "https://a.com", shown: false, ...hidden }] }],
});
async function setup(window: (typeof WINDOWS)[number], over: Parameters<typeof framePageTools>[1] = {}, doc = tree()) {
  const t = framePageTools(doc, over);
  await t.open(window);
  t.page.hit = { frameId: "F", tag: "DIV" };
  t.page.log.length = 0;
  return t;
}
const PRESS = "press 110,70";

describe("프레임 안 보통 칸", () => {
  it("PM-29 T-01·T-14 포커스가 모든 단계에서 맞으면 승인 한 번에 글자를 넣고 전과 같은 문장으로 답한다", async () => {
    for (const window of WINDOWS) {
      const t = await setup(window);
      expect(await t.type(2)).toBe("Typed into element 2.");
      expect(t.inputs()).toEqual(["text 글자"]);
      expect(t.asked).toHaveLength(window === "logged-in" ? 1 : 0);
    }
  });

  it("PM-29 T-02 바깥 문서의 포커스가 그 프레임이 아니면 두 창 모두 글자를 보내지 않는다", async () => {
    for (const window of WINDOWS) {
      for (const [reason, tag, said] of [["left", "input", "moved out of that frame to input"], ["frame", "iframe", "into a frame"]] as const) {
        const t = await setup(window);
        t.page.answers.set("focus", (doc, arg) => (doc.id === "T" && arg["frame"] === "F" ? { ok: false, reason, by: by(tag) } : undefined));
        expect(await t.type(2, true), window).toContain(said);
        expect(t.inputs()).toEqual([]);
      }
    }
  });

  it("PM-29 T-03 Enter 직전에 포커스가 벗어나거나 프레임이 바뀌면 Enter 를 보내지 않고 글자는 들어갔다고 말한다", async () => {
    for (const window of WINDOWS) {
      const t = await setup(window);
      t.page.answers.set("focus", (doc) => (doc.id === "T" && t.inputs().length > 0 ? { ok: false, reason: "left", by: by("input") } : undefined));
      expect(await t.type(2, true)).toMatch(/^Typed into element 2, but Enter was not pressed/);
      expect(t.inputs()).toEqual(["text 글자"]);
      const moved = await setup(window);
      moved.page.answers.set("place", (doc) => (doc.id === "F" && moved.inputs().length > 0 ? { url: "https://evil.com/", origin: "https://evil.com" } : undefined));
      expect(await moved.type(2, true)).toMatch(/^Typed into element 2, but Enter was not pressed/);
      expect(moved.inputs()).toEqual(["text 글자"]);
    }
  });

  it("T-04 맨 위 문서의 칸은 익명 창에서 전과 같이 Enter 직전에만 묻는다", async () => {
    const t = await setup("anonymous");
    await t.type(1);
    expect(t.page.count("focus")).toBe(0);
    await t.type(1, true);
    expect(t.page.log.filter((one) => one.script === "focus").map((one) => one.arg)).toEqual([{ n: 1 }]);
  });
});

describe("글자 칸처럼 보이는 요소", () => {
  it("PM-29 T-05·T-07·T-14 누른 뒤 포커스가 그 요소의 칸이면 승인 한 번에 넣고, 커서 자리에 넣었다고 말한다", async () => {
    for (const window of WINDOWS) {
      const t = await setup(window, { pressScopes: { pressAllowed: () => true, addPress: () => undefined } });
      expect(await t.type(3)).toMatch(/^Typed into element 3\.\n.*where the page put the cursor/);
      expect(t.inputs()).toEqual([PRESS, "text 글자"]);
      expect(t.asked).toHaveLength(window === "logged-in" ? 1 : 0);
    }
  });

  it("PM-29 T-05 숨은 입력 프레임이 포커스를 받으면 그 프레임의 칸인지 물어보고 넣는다 — 늦게 생긴 프레임도", async () => {
    for (const late of [false, true]) {
      const t = await setup("logged-in");
      let asked = 0;
      t.page.answers.set("focus", (doc, arg) => {
        if (doc.id === "F" && arg["pressed"] === true) {
          asked += 1;
          return late && asked === 1 ? { ok: false, reason: "frame", by: by("iframe") } : { ok: true, into: "H" };
        }
        return undefined;
      });
      expect(await t.type(3, true)).toContain("pressed Enter");
      expect(t.inputs()).toEqual([PRESS, "text 글자", "keyDown", "keyUp"]);
      expect(t.page.log.some((one) => one.doc === "H" && one.arg["receiver"] === true)).toBe(true);
      expect(t.asked).toHaveLength(1);
    }
  });

  it("PM-29 T-06·PM-27 T-08·T-09 다른 칸·버튼·프레임·비밀번호 칸·포커스 없음이면 넣지 않고 무엇인지 말한다", async () => {
    const cases: Array<[unknown, string]> = [
      [holder("elsewhere", "input", "댓글"), 'input "댓글"'],
      [holder("elsewhere", "button", "발행"), 'button "발행"'],
      [{ ok: false, reason: "frame", by: by("iframe") }, "on iframe"],
      [holder("elsewhere", "body"), "on body"],
      [{ ok: true, into: "H" }, "on input"],
    ];
    for (const window of WINDOWS) {
      for (const [answer, said] of cases) {
        const t = await setup(window);
        t.page.answers.set("focus", (_doc, arg) => (arg["pressed"] === true ? answer : arg["receiver"] === true ? holder("elsewhere", "input") : undefined));
        const out = await t.type(3, true);
        expect(out).toMatch(/^Not typed — element 3 was pressed/);
        expect(out).toContain(said);
        expect(t.inputs()).toEqual([PRESS]);
      }
    }
  });

  it("PM-29 T-07 사용자가 거절하면 누르지도 않는다", async () => {
    const t = await setup("logged-in", { answer: "deny" });
    expect(await t.type(3)).toContain("answered no");
    expect(t.inputs()).toEqual([]);
  });

  it("PM-29 T-10 숨은 프레임이 승인 없는 호스트이거나 주소가 없으면 넣지 않는다", async () => {
    for (const hidden of [{ url: "https://b.com/in" }, { url: "data:text/html,x", origin: "null" }, { url: "about:blank", origin: "null" }]) {
      const t = await setup("logged-in", {}, tree(hidden));
      t.page.answers.set("focus", (_doc, arg) => (arg["pressed"] === true ? { ok: true, into: "H" } : undefined));
      expect(await t.type(3), hidden.url).toContain("Not typed");
      expect(t.inputs()).toEqual([PRESS]);
    }
  });

  it("PM-29 T-11 글자 뒤 포커스가 다른 칸으로 가면 Enter 를 보내지 않는다", async () => {
    const t = await setup("logged-in");
    t.page.answers.set("focus", (_doc, arg) => (arg["pressed"] === true && t.inputs().length > 1 ? holder("elsewhere", "input", "송금") : undefined));
    expect(await t.type(3, true)).toMatch(/^Typed into element 3, but Enter was not pressed.*송금/);
    expect(t.inputs()).toEqual([PRESS, "text 글자"]);
  });

  it("PM-29 T-12 누르기가 막히면 글자도 넣지 않는다", async () => {
    const covered = await setup("logged-in");
    covered.page.answers.set("step", () => ({ ok: false, reason: "covered", by: by("div") }));
    const other = await setup("logged-in");
    other.page.hit = { frameId: "X" };
    for (const t of [covered, other]) {
      expect(await t.type(3)).toContain("Not pressed");
      expect(t.inputs()).toEqual([]);
    }
  });
});
