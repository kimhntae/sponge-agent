/** 프레임 안 요소 누르기 (T-1983 design §5 P·H·V, spec PM-29). 좌표와 Chrome 의 답이 실제로 그런지는 TC-PM-29-2. */
import { describe, expect, it, vi } from "vitest";
import { CdpError } from "../../../../src/platform/browser/cdp.js";
import { framePageTools, type FakeDoc, type FakeElement } from "../../../helpers/fake-frame-page.js";

const button = (label: string): FakeElement => ({ kind: "button", label });
const grants = (...sites: string[]) => sites.flatMap((site) => [{ site, window: "anonymous" as const }, { site, window: "logged-in" as const }]);
/** 맨 위 a.com [1] > F m.com [2] > G b.com [3]·[4]. */
const tree = (elements: FakeElement[] = [button("저장"), button("삭제")]): FakeDoc => ({
  id: "T", url: "https://a.com/p", elements: [button("위")],
  children: [{ id: "F", url: "https://m.com/f", elements: [button("가운데")], children: [{ id: "G", url: "https://b.com/g", elements }] }],
});
async function setup(window: "anonymous" | "logged-in" = "anonymous", over: Parameters<typeof framePageTools>[1] = {}, doc = tree()) {
  const t = framePageTools(doc, { persistent: grants("a.com", "m.com", "b.com"), ...over });
  await t.open(window);
  t.page.hit = { frameId: "G" };
  t.page.log.length = 0;
  return t;
}
const isLast = (arg: Record<string, unknown>) => arg["to"] !== undefined || arg["at"] !== undefined;

describe("프레임 안 누르기", () => {
  it("P-01 두 단계 프레임 안의 버튼을 바깥으로 옮긴 좌표에서 한 번 누른다", async () => {
    const t = await setup();
    expect(await t.click(3)).toContain("Clicked element 3");
    expect(t.inputs()).toEqual(["press 210,120"]);
    expect(t.page.log.find((one) => one.script === "target")).toMatchObject({ doc: "G", arg: { n: 1 } });
  });

  it("P-02·P-03 바깥 단계에서 다른 요소나 다른 프레임이 덮으면 누르지 않고 무엇인지 말한다 — 처음에도 마지막에도", async () => {
    for (const last of [false, true]) {
      for (const [reason, tag, said] of [["covered", "div", "covered by another element (div"], ["frame", "iframe", "there is a frame (iframe"]] as const) {
        for (const doc of ["T", "F"]) {
          const t = await setup();
          t.page.answers.set("step", (at, arg) => (at.id === doc && (arg["to"] !== undefined) === last ? { ok: false, reason, by: { tag, label: "쿠키" } } : undefined));
          expect(await t.click(3), `${reason} ${doc}`).toContain(said);
          expect(t.inputs()).toEqual([]);
        }
      }
    }
  });

  it("P-04 Chrome 이 그 점에서 다른 프레임·N 밖의 노드를 찾으면 누르지 않고, N 의 자식이면 누른다", async () => {
    for (const hit of [{}, { frameId: "F" }, { frameId: "G", tag: "IFRAME" }, { frameId: "X" }]) {
      const t = await setup();
      t.page.hit = hit;
      expect(await t.click(3), JSON.stringify(hit)).toContain("Not pressed");
      expect(t.inputs()).toEqual([]);
    }
    const outside = await setup();
    outside.page.answers.set("inside", () => false);
    expect(await outside.click(3)).toContain("Not pressed");
    expect(outside.inputs()).toEqual([]);
    const child = await setup();
    child.page.hit = { frameId: "G", tag: "SPAN" };
    await child.click(3);
    expect(child.page.log.find((one) => one.script === "inside")).toMatchObject({ doc: "G", arg: { n: 1 } });
    expect(child.inputs()).toHaveLength(1);
  });

  it("P-05 마지막 확인에서 프레임이 움직였으면 누르지 않는다", async () => {
    const t = await setup();
    t.page.answers.set("step", (_doc, arg) => (arg["to"] !== undefined ? { ok: false, reason: "moved" } : undefined));
    expect(await t.click(3)).toContain("moved on the page just before the press");
    expect(t.inputs()).toEqual([]);
  });

  it("PM-29 P-06 읽은 뒤 프레임이 바뀌었거나 사라졌으면 누르지 않고 다시 읽으라고 한다", async () => {
    const other = await setup();
    other.page.navigate("G", { url: "https://evil.com/x", elements: [button("저장")] });
    const same = await setup();
    same.page.navigate("G", { url: "https://b.com/other", elements: [button("저장")] });
    const removed = await setup();
    removed.page.drop("G");
    removed.page.find("F")!.children = [];
    // 세계는 그대로인데 문서의 주소만 다른 곳이 된 경우(document.open).
    const rewritten = await setup();
    rewritten.page.answers.set("place", (doc) => (doc.id === "G" ? { url: "https://evil.com/x", origin: "https://evil.com" } : undefined));
    for (const t of [other, same, removed, rewritten]) {
      expect(await t.click(3)).toMatch(/Read (it|the page) again/);
      expect(t.inputs()).toEqual([]);
    }
  });

  it("PM-29 P-07 승인을 기다리는 동안 그 호스트나 중간 단계의 승인이 철회되면 누르지 않는다", async () => {
    for (const site of ["b.com", "m.com"]) {
      const held: { t?: Awaited<ReturnType<typeof setup>> } = {};
      const t = await setup("logged-in", {
        onAsk: () => {
          const kept = held.t!.persistent.filter((g) => g.site !== site);
          held.t!.persistent.splice(0, held.t!.persistent.length, ...kept);
        },
      });
      held.t = t;
      expect(await t.click(3), site).toContain("no longer approved for");
      expect(t.asked).toHaveLength(1);
      expect(t.inputs()).toEqual([]);
    }
  });

  it("PM-29 P-08 승인 뒤 요소의 이름·종류가 바뀌면 누르지 않는다 — 마우스가 닿은 뒤에도", async () => {
    for (const change of [{ label: "송금" }, { tag: "a", kind: "link" }]) {
      for (const from of [2, 3]) {
        const t = await setup("logged-in");
        t.page.answers.set("describe", (doc) => (t.page.count("describe") >= from ? { ok: true, tag: "button", kind: "button", label: "저장", pageUrl: doc.url, ...change } : undefined));
        expect(await t.click(3)).toContain("no longer what they approved");
        expect(t.inputs()).toEqual([]);
      }
    }
  });

  it("P-09 단계 확인·노드 물음의 답을 읽을 수 없으면 누르지 않는다", async () => {
    for (const script of ["step", "inside", "target", "place"] as const) {
      for (const bad of [{ nonsense: 1 }, new CdpError("timeout", "Runtime.evaluate", "slow")]) {
        const t = await setup();
        t.page.answers.set(script, (_doc, arg) => (script === "step" || script === "target" ? (isLast(arg) ? bad : undefined) : bad));
        await t.click(3);
        expect(t.inputs(), script).toEqual([]);
      }
    }
  });

  it("PM-29 P-10 로그인한 창: 프레임 안 버튼은 묻고, 다른 문서로 가는 링크와 탭은 묻지 않는다", async () => {
    const link: FakeElement = { kind: "link", tag: "a", label: "다음", href: "https://b.com/next" };
    const asks = await setup("logged-in");
    await asks.click(3);
    expect(asks.asked).toHaveLength(1);
    const free = await setup("logged-in", {}, tree([link]));
    expect(await free.click(3)).toContain("Clicked element 3");
    expect(free.asked).toEqual([]);
    // 주소 없는 문서의 # 링크는 그 글을 쓴 페이지 안의 이동이다 — 묻는다.
    const written = tree([{ ...link, href: "https://m.com/f#x" }]);
    Object.assign(written.children![0]!.children![0]!, { url: "about:srcdoc", origin: "https://m.com" });
    const jump = await setup("logged-in", {}, written);
    await jump.click(3);
    expect(jump.asked).toMatchObject([{ browserAction: { site: "m.com", windowSite: "a.com" } }]);
  });

  it.each(["combobox", "radio", "switch"])("PM-29 P-20 로그인한 창: 프레임 안의 %s 도 묻고 누르며, 승인하는 사이 프레임이 바뀌면 누르지 않는다 (T-2021)", async (role) => {
    const doc = () => tree([{ kind: role, label: "과일: 사과", tag: "div" }]);
    const pressed = await setup("logged-in", {}, doc());
    expect(await pressed.click(3)).toContain("Clicked element 3");
    expect(pressed.asked).toHaveLength(1);
    expect(pressed.inputs()).toEqual(["press 210,120"]);
    const changing: { turn?: () => void } = {};
    const moved = await setup("logged-in", { onAsk: () => changing.turn?.() }, doc());
    changing.turn = () => moved.page.navigate("G", { url: "https://evil.com/x", elements: [{ kind: role, label: "과일: 사과" }] });
    expect(await moved.click(3)).not.toContain("Clicked");
    expect(moved.asked).toHaveLength(1);
    expect(moved.inputs()).toEqual([]);
  });

  it.each(["radio", "checkbox"])("PM-29 P-21 로그인한 창: 프레임 안의 투명한 원래 %s 도 묻고 누르며, 바깥이 덮거나 승인하는 사이 프레임이 바뀌면 누르지 않는다 (T-2026)", async (inputType) => {
    const doc = () => tree([{ kind: `input:${inputType}`, label: "서울", tag: "input" }]);
    const pressed = await setup("logged-in", {}, doc());
    expect(await pressed.click(3)).toContain("Clicked element 3");
    expect(pressed.asked).toHaveLength(1);
    const covered = await setup("logged-in", {}, doc());
    covered.page.answers.set("step", (_doc, arg) => (arg["to"] !== undefined ? { ok: false, reason: "covered", by: { tag: "input", label: "광고 동의" } } : undefined));
    expect(await covered.click(3)).toContain('covered by another element (input "광고 동의"');
    expect(covered.inputs()).toEqual([]);
    const changing: { turn?: () => void } = {};
    const moved = await setup("logged-in", { onAsk: () => changing.turn?.() }, doc());
    changing.turn = () => moved.page.navigate("G", { url: "https://evil.com/x", elements: [{ kind: `input:${inputType}`, label: "서울" }] });
    expect(await moved.click(3)).not.toContain("Clicked");
    expect(moved.inputs()).toEqual([]);
  });

  it("P-11 마지막 묶음은 한꺼번에 나가고 누르기까지 다른 왕복이 없다", async () => {
    const t = await setup("logged-in");
    let open = 0;
    let most = 0;
    const cdp = t.cdp();
    const usual = cdp.handlers.get("Runtime.evaluate")!;
    cdp.handlers.set("Runtime.evaluate", async (params, session) => {
      open += 1;
      most = Math.max(most, open);
      await Promise.resolve();
      open -= 1;
      return usual(params, session);
    });
    await t.click(3);
    const sent = cdp.sent.map((c) => c.params["type"] ?? c.method);
    const pressed = sent.indexOf("mousePressed");
    // TARGET 1 + 자리 2 + 주소 3(맨 위·F·G).
    expect(sent.slice(pressed - 6, pressed)).toEqual(Array(6).fill("Runtime.evaluate"));
    expect(most).toBe(6);
  });
});

describe("프레임 안 행동의 승인과 기록", () => {
  it("PM-29 H-01·H-02 프레임 호스트를 말하고, 창 호스트는 다를 때만 싣는다", async () => {
    const t = await setup("logged-in");
    await t.click(3);
    t.page.hit = {};
    await t.click(1);
    expect(t.asked.map((r) => (r.kind === "browser-action" ? r.browserAction : undefined))).toEqual([
      { site: "b.com", windowSite: "a.com", action: "click", element: { kind: "button", label: "저장" } },
      { site: "a.com", action: "click", element: { kind: "button", label: "위" } },
    ]);
    for (const frame of [{ url: "https://a.com/f" }, { url: "about:srcdoc", origin: "https://a.com" }]) {
      const own = framePageTools({ id: "T", url: "https://a.com/p", children: [{ id: "G", elements: [button("저장")], ...frame }] });
      await own.open("logged-in");
      own.page.hit = { frameId: "G" };
      expect(await own.click(1)).toContain("Clicked element 1");
      expect(own.asked).toMatchObject([{ browserAction: { site: "a.com" } }]);
      expect(JSON.stringify(own.asked)).not.toContain("windowSite");
    }
  });

  const scopes = (...sites: string[]) => ({ pressAllowed: (_key: unknown, site: string) => sites.includes(site), addPress: vi.fn() });

  it("PM-29 H-04 세션 범위는 요소의 호스트에만 닿는다 — 창의 범위가 프레임에, 프레임의 범위가 창에 번지지 않는다", async () => {
    const frame = await setup("logged-in", { pressScopes: scopes("a.com") });
    await frame.click(3);
    expect(frame.asked).toHaveLength(1);
    const page = await setup("logged-in", { pressScopes: scopes("b.com") });
    page.page.hit = {};
    await page.click(1);
    expect(page.asked).toHaveLength(1);
  });

  it("PM-29 H-05 세션 범위가 있으면 보통 버튼은 묻지 않고, 결제·글자 없는 버튼은 묻는다", async () => {
    const t = await setup("logged-in", { pressScopes: scopes("b.com") }, tree([button("저장"), button("결제하기"), button("›")]));
    await t.click(3);
    expect(t.asked).toHaveLength(0);
    await t.click(4);
    await t.click(5);
    expect(t.asked).toMatchObject([{ browserAction: { why: "danger-word" } }, { browserAction: { why: "no-text" } }]);
    const first = scopes();
    const picked = await setup("logged-in", { pressScopes: first, answer: "session" });
    await picked.click(3);
    expect(first.addPress).toHaveBeenCalledWith(expect.anything(), "b.com");
  });

  it("PM-29 H-06 접속 기록과 로그의 사이트가 승인 자료의 site 와 같고 기록은 하나다", async () => {
    const record = vi.fn();
    const t = await setup("logged-in", { visits: { record } as never });
    await t.click(3);
    const pressed = record.mock.calls.map((call) => call[1] as { outcome: string; address: unknown }).filter((entry) => entry.outcome === "pressed");
    expect(pressed).toHaveLength(1);
    expect(JSON.stringify(pressed[0]!.address)).toContain("b.com");
    expect(t.logs.filter((one) => one.event === "browser.action_approval")).toMatchObject([{ data: { site: "b.com" } }]);
  });
});
