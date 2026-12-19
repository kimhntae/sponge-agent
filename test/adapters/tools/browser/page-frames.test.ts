/** 프레임을 읽는 양의 상한 (T-1983 design §5 L). */
import { describe, expect, it } from "vitest";
import { FRAMES_LOOKED_AT, FRAMES_READ } from "../../../../src/adapters/tools/browser/page-frames.js";
import { framePageTools, type FakeDoc, type FakeElement } from "../../../helpers/fake-frame-page.js";

const URL_A = "https://a.com/p";
const button = (label: string): FakeElement => ({ kind: "button", label });
const frames = (n: number): FakeDoc[] => Array.from({ length: n }, (_, i) => ({ id: `F${String(i)}`, url: `https://a.com/f${String(i)}`, text: `글${String(i)}.`, elements: [button(`단추${String(i)}.`)] }));
const top = (children: FakeDoc[], over: Partial<FakeDoc> = {}): FakeDoc => ({ id: "T", url: URL_A, text: "맨 위", children, ...over });

describe("프레임 읽기 상한", () => {
  it("L-01 프레임 20개까지 읽고 넘은 것은 수로 말한다", async () => {
    const all = await framePageTools(top(frames(FRAMES_READ))).open();
    expect(all).toContain("글19.");
    expect(all).not.toContain("were not read");
    const over = await framePageTools(top(frames(FRAMES_READ + 1))).open();
    expect(over).toContain("글19.");
    expect(over).not.toContain("글20.");
    expect(over).toContain("were not read (1): a.com");
  });

  it("L-02 세 단계까지 읽고 네 번째는 세기만 한다", async () => {
    const nest = (depth: number): FakeDoc => ({ id: `D${String(depth)}`, url: "https://a.com/d", text: `단계${String(depth)}`, ...(depth < 4 ? { children: [nest(depth + 1)] } : {}) });
    const out = await framePageTools(top([nest(1)])).open();
    expect(out).toContain("단계3");
    expect(out).not.toContain("단계4");
    expect(out).toContain("were not read (1)");
  });

  it("L-03 60개까지만 살피고 나머지는 센다", async () => {
    const t = framePageTools(top(frames(FRAMES_LOOKED_AT + 1)));
    t.page.answers.set("others", (doc, arg) => (doc.id === "T" ? Array<string>(61 - (arg["ids"] as string[]).length).fill("a.com") : undefined));
    const out = await t.open();
    expect(t.page.count("owner")).toBeLessThanOrEqual(FRAMES_LOOKED_AT * 3);
    const passes = new Set(t.page.log.filter((one) => one.script === "owner").map((one) => one.arg["pass"]));
    for (const pass of passes) expect(t.page.log.filter((one) => one.script === "owner" && one.arg["pass"] === pass)).toHaveLength(FRAMES_LOOKED_AT);
    expect(out).toContain("were not read (41)");
  });

  it("L-04 맨 위 요소 150개와 프레임 요소 150개를 따로 싣고 잘렸다고 말한다", async () => {
    const many = (name: string) => Array.from({ length: 200 }, (_, i) => button(`${name}${String(i + 1)}.`));
    const t = framePageTools(top([{ id: "F", url: "https://a.com/f", elements: many("안") }], { elements: many("밖") }));
    const out = await t.open();
    expect(out).toContain('[150] button "밖150."');
    expect(out).not.toContain("밖151.");
    expect(out).toContain('[350] button "안150."');
    expect(out).not.toContain("안151.");
    expect(out).toContain("100 more elements not listed");
    // 싣지 않은 번호도 그 요소를 가리킨다.
    t.page.hit = { frameId: "F" };
    expect(await t.click(400)).toContain("Clicked element 400");
    expect(t.page.log.find((one) => one.script === "target")).toMatchObject({ doc: "F", arg: { n: 200 } });
  });

  it("L-05 글은 맨 위를 먼저 싣고 합쳐서 maxChars 를 넘지 않는다", async () => {
    const body = (out: string) => out.split("\n\n")[1]!;
    const shared = framePageTools(top([{ id: "F", url: "https://a.com/f", text: "안".repeat(900) }], { text: "밖".repeat(300) }));
    await shared.open();
    const out = await shared.read({ maxChars: 600 });
    expect(out).toContain("밖".repeat(300));
    expect(out).toContain("page text cut at 600");
    expect(out.slice(out.indexOf("밖"), out.indexOf("\n[page text cut"))).toHaveLength(600);
    const full = framePageTools(top([{ id: "F", url: "https://a.com/f", text: "안쪽" }], { text: "밖".repeat(900) }));
    await full.open();
    const cut = await full.read({ maxChars: 600 });
    expect(body(cut).startsWith("밖".repeat(600))).toBe(true);
    expect(cut).not.toContain("안쪽");
  });
});
