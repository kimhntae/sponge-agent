/**
 * 제출(browser_type submit)도 누르기처럼 — Enter 앞 읽기와 잠잠해질 때까지 기다린 뒤 읽기를 비교해 바뀐 것만,
 * 이동이면 새 화면 읽기 (T-1872 design §5 U1~U13).
 * 가짜 CDP 가 읽기 스크립트에 차례로 다른 페이지를 돌려준다: 열기 읽기 → Enter 직전 읽기 → 잠잠해진 뒤 읽기 → (이동이면) 새 화면 읽기.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { FOCUS_SCRIPT, READ_SCRIPT, SETTLE_PROBE_SCRIPT, TARGET_SCRIPT, WATCH_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { CdpError } from "../../../../src/platform/browser/cdp.js";
import type { BrowserSiteGrant } from "../../../../src/contracts/security/browser-grants.js";
import type { PageRead } from "../../../../src/contracts/tools/browser.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { fakeFleetDeps, flush, quietSettleAnswer, type FakeCdp } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");
const URL_P = "https://a.com/p";

type El = PageRead["elements"][number];
const page = (elements: El[], text = "head", url = URL_P, title = "A"): PageRead => ({ title, url, text, elements, more: 0 });
const button = (n: number, label: string, extra: Partial<El> = {}): El => ({ n, kind: "button", label, ...extra });
const box = (n: number, current?: string): El => ({ n, kind: "input:search", label: "검색", ...(current === undefined ? {} : { current }) });

type Answer = PageRead | "gone";
type Probe = { sinceStartMs: number; sinceLastMs: number; changes: number; press?: { arrived: boolean; same: boolean } };

interface Spec {
  probes?: Array<Probe | "gone">;
  watchGone?: boolean;
  /** Called when Enter's keyUp is sent — a submit that moves the main frame. */
  onEnter?: (cdp: FakeCdp) => void;
}

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-submit-");
});
afterEach(() => cleanupDir(home));

const probe = (sinceStartMs: number, sinceLastMs: number, changes = 0): Probe => ({ sinceStartMs, sinceLastMs, changes });
const ramp = (count: number, last: (i: number) => number, changes = 0) =>
  Array.from({ length: count }, (_, i) => probe((i + 1) * 100, last(i), changes));

function setup(answers: Answer[], spec: Spec = {}) {
  const reads: Array<{ contextId: unknown; replaceList: boolean; maxChars: number; maxElements: number }> = [];
  const waits: number[] = [];
  const probes: Array<{ contextId: unknown; stop: boolean }> = [];
  const probeList = spec.probes ?? ramp(5, (i) => (i + 1) * 100);
  let probeAnswer = 0;
  let opening = false;
  let next = 0;
  const session: BrowserSiteGrant[] = [];
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
    let world = 100;
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_P } } }));
    cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
    cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
    cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: URL_P, title: "A" }] }));
    cdp.handlers.set("Runtime.evaluate", async (params) => {
      const expression = String(params["expression"]);
      if (opening) {
        const quiet = quietSettleAnswer(expression);
        if (quiet !== undefined) return quiet;
      }
      if (expression.startsWith(WATCH_SCRIPT)) {
        if (spec.watchGone === true) throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
        return { result: { value: { ok: true } } };
      }
      if (expression.startsWith(SETTLE_PROBE_SCRIPT)) {
        const arg = JSON.parse(expression.slice(SETTLE_PROBE_SCRIPT.length + 1, -1)) as { stop: boolean };
        probes.push({ contextId: params["contextId"], stop: arg.stop });
        const answer = probeList[Math.min(probeAnswer, probeList.length - 1)]!;
        if (!arg.stop) probeAnswer += 1;
        if (answer === "gone") throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
        return { result: { value: answer } };
      }
      if (expression.startsWith(READ_SCRIPT)) {
        const args = JSON.parse(expression.slice(READ_SCRIPT.length + 1, -1)) as { maxChars: number; maxElements: number; replaceList: boolean };
        reads.push({ contextId: params["contextId"], ...args });
        const answer = answers[Math.min(next, answers.length - 1)]!;
        next += 1;
        if (answer === "gone") throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
        return { result: { value: answer } };
      }
      if (expression.startsWith(FOCUS_SCRIPT)) return { result: { value: { ok: true } } };
      if (expression.startsWith(TARGET_SCRIPT)) return { result: { value: { ok: true, x: 10, y: 20, kind: "input:search" } } };
      return { result: {} };
    });
    cdp.handlers.set("Input.dispatchKeyEvent", async (params) => {
      if (params["type"] === "keyUp") {
        spec.onEnter?.(cdp);
        await flush();
      }
      return {};
    });
  });
  const registry = toolRegistryForTest(
    createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: {
        view: () => ({ session, persistent: [] }),
        add: (_key, grant) => {
          session.push(grant);
          return { ok: true };
        },
      },
      sessionKey: KEY,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async () => "session" as never,
      homeDir: home,
      resolveHost: async () => ["93.184.216.34"],
      wait: async (ms) => {
        waits.push(ms);
        await flush();
      },
      now: () => new Date("2026-12-04T00:00:00Z"),
    }),
  );
  const cdp = () => fake.launched[0]!.cdp;
  const open = async () => {
    // An open waits for quiet too (T-1881); it gets "quiet at once" so the scripted answers stay the press's.
    opening = true;
    await registry.executeTool("browser_open", { url: URL_P });
    opening = false;
    waits.length = 0; // the open's own waits are not the submit's
  };
  const submit = async (element = 1, text = "강남") => String(await registry.executeTool("browser_type", { element, text, submit: true }));
  const readNow = async () => String(await registry.executeTool("browser_read", {}));
  return { registry, cdp, reads, waits, probes, open, submit, readNow };
}

const same = (n = 1, title = "A", url = URL_P) => COPY.submittedSame.replace("{{n}}", String(n)).replace("{{title}}", title).replace("{{url}}", url);
const moved = (n = 1) => COPY.submittedMoved.replace("{{n}}", String(n));
const nothing = (seconds: string) => COPY.submitNothingChanged.replace("{{seconds}}", seconds);
const still = (seconds: string) => COPY.submitStillChanging.replace("{{seconds}}", seconds);
const state = (s: keyof typeof COPY.elementState) => COPY.elementState[s];
const enterCount = (cdp: FakeCdp) => cdp.sent.filter((c) => c.method === "Input.dispatchKeyEvent").length;

describe("browser_type submit — 같은 화면이면 바뀐 것만 (T-1872)", () => {
  const before = page([box(1, "강남"), button(2, "뉴스", { states: ["selected"] }), button(3, "블로그")], "head");
  const after = page([box(1, "강남"), button(2, "뉴스"), button(3, "블로그", { states: ["selected"] })], "head\n강남 결과");

  it("U1 명령 순서 — 글자 → 목록 유지 읽기 → 관찰 → Enter → (대기 → 물음)* → 끊기 → 목록 갱신 읽기, 같은 world, 기록·1.5초 대기 없음", async () => {
    const ctx = setup([before, before, after], { probes: [probe(100, 60, 2), probe(300, 260, 2), probe(500, 500, 2)] });
    await ctx.open();
    const sentBefore = ctx.cdp().sent.length;
    await ctx.submit();
    const steps = ctx
      .cdp()
      .sent.slice(sentBefore)
      .map((c) => {
        const expression = String(c.params["expression"] ?? "");
        if (expression.startsWith(TARGET_SCRIPT)) return "target";
        if (expression.startsWith(READ_SCRIPT)) return expression.includes('"replaceList":false') ? "read-keep" : "read-replace";
        if (expression.startsWith(WATCH_SCRIPT)) return "watch";
        if (expression.startsWith(SETTLE_PROBE_SCRIPT)) return expression.includes('"stop":true') ? "stop" : "probe";
        if (c.method === "Input.insertText") return "text";
        if (c.method === "Input.dispatchKeyEvent") return `key:${String(c.params["type"])}`;
        if (c.method === "Page.getNavigationHistory") return "history";
        return undefined;
      })
      .filter((x) => x !== undefined);
    expect(steps).toEqual(["target", "text", "read-keep", "watch", "key:keyDown", "key:keyUp", "probe", "probe", "probe", "stop", "read-replace"]);
    const worldOf = ctx.reads[0]!.contextId;
    expect(ctx.reads.slice(1).every((r) => r.contextId === worldOf)).toBe(true);
    expect(ctx.probes.every((p) => p.contextId === worldOf)).toBe(true);
    expect(ctx.waits).toEqual([100, 100, 100]);
    expect(ctx.waits).not.toContain(1_500);
  });

  it("U2 바뀐 요소·새 글만, 다시 읽으라는 말 없음", async () => {
    const ctx = setup([before, before, after], { probes: [probe(500, 500, 1)] });
    await ctx.open();
    const out = await ctx.submit();
    expect(out).toBe(
      [same(), COPY.changedElementsHeader, '[2] button "뉴스"', `[3] button "블로그" (${state("selected")})`, COPY.newTextHeader, "강남 결과"].join("\n"),
    );
    expect(out).not.toContain("browser_read");
  });

  it("U3 아무것도 안 바뀌면 0.5초 — 제출의 바뀐 것 없음 문장, click 이라는 말 없음", async () => {
    const p = page([box(1)]);
    const ctx = setup([p]);
    await ctx.open();
    const out = await ctx.submit();
    expect(out).toBe([same(), nothing("0.5")].join("\n"));
    expect(out).not.toMatch(/click/i);
  });

  it("U4 상한 — 5초까지 계속 바뀌면 아직 바뀌는 중 줄", async () => {
    const ctx = setup([before, before, after], { probes: ramp(50, () => 50, 9) });
    await ctx.open();
    const out = await ctx.submit();
    expect(out.split("\n").at(-1)).toBe(still("5.0"));
    expect(out.split("\n")[0]).toBe(same());
  });

  it("U9 친 글자는 바뀐 것이 아니다 — Enter 앞 읽기가 이미 친 값을 담는다", async () => {
    const opened = page([box(1)]);
    const typed = page([box(1, "강남")]);
    const ctx = setup([opened, typed, typed]);
    await ctx.open();
    expect(await ctx.submit()).toBe([same(), nothing("0.5")].join("\n"));
  });

  it("U13 제출 뒤 새 글에 CAPTCHA 표지가 보이면 사용자에게 넘기라는 줄", async () => {
    const p = page([box(1)]);
    const bot = page([box(1)], "head\nPlease complete the captcha to continue");
    const ctx = setup([p, p, bot], { probes: [probe(500, 500, 1)] });
    await ctx.open();
    expect((await ctx.submit()).split("\n").at(-1)).toBe(COPY.captcha);
  });
});

describe("browser_type submit — 이동이면 새 화면 읽기 (T-1872)", () => {
  it("U5 주소 경로가 바뀌면 이동 머리 + browser_read 와 같은 글, 초·상한 줄 없음", async () => {
    const p = page([box(1)]);
    const results = page([button(1, "결과")], "results", "https://a.com/search?q=x", "Search");
    const ctx = setup([p, p, results], { probes: ramp(50, () => 50, 3) });
    await ctx.open();
    const out = await ctx.submit();
    expect(ctx.reads.at(-1)).toMatchObject({ maxChars: 12_000, maxElements: 150, replaceList: true });
    expect(out).toBe([moved(), await ctx.readNow()].join("\n"));
    expect(out).not.toContain(still("5.0"));
  });

  it("U6 기다리는 중 주 프레임이 새 문서로 옮기면 옛 world 에서 읽지 않고 새 화면 읽기", async () => {
    const p = page([box(1)]);
    const next = page([button(1, "b")], "next", "https://a.com/next", "Next");
    const ctx = setup([p, p, next], {
      onEnter: (cdp) => {
        const sessionId = cdp.sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
        cdp.emit({ method: "Page.frameNavigated", params: { frame: { id: "F", url: "https://a.com/next" } }, sessionId });
      },
    });
    await ctx.open();
    const out = await ctx.submit();
    expect(ctx.reads).toHaveLength(3);
    expect(ctx.reads[2]!.contextId).not.toBe(ctx.reads[0]!.contextId);
    expect(out).toBe([moved(), await ctx.readNow()].join("\n"));
  });
});

describe("browser_type submit — maxChars (T-1975)", () => {
  const marked = `${"a".repeat(15_000)}MARK15${"b".repeat(9_994)}MARK25${"c".repeat(4_994)}`;
  const submitWith = async (ctx: ReturnType<typeof setup>) =>
    String(await ctx.registry.executeTool("browser_type", { element: 1, text: "강남", submit: true, maxChars: 20_000 }));

  it("T-1975 P5 이동한 새 화면은 maxChars 로 읽고 그 크기에서 자른다", async () => {
    const p = page([box(1)]);
    const results = page([button(1, "결과")], marked, "https://a.com/search?q=x", "Search");
    const ctx = setup([p, p, results]);
    await ctx.open();
    const out = await submitWith(ctx);
    expect(ctx.reads.at(-1)).toMatchObject({ maxChars: 20_000, replaceList: true });
    expect(out).toContain("MARK15");
    expect(out).not.toContain("MARK25");
  });

  it("T-1975 P6 같은 화면의 새 글은 maxChars 에서 자른다", async () => {
    const before = page([box(1)], "head");
    const after = page([box(1)], `head\n${marked}`);
    const ctx = setup([before, before, after], { probes: [probe(500, 500, 1)] });
    await ctx.open();
    const out = await submitWith(ctx);
    expect(out).toContain("MARK15");
    expect(out).not.toContain("MARK25");
    expect(out.split("\n")).toContain(COPY.textCut.replace("{{maxChars}}", "20000"));
  });

  it("T-1975 P8 submit 없이 maxChars 를 줘도 결과는 typed 문장 그대로", async () => {
    const ctx = setup([page([box(1)])]);
    await ctx.open();
    const out = String(await ctx.registry.executeTool("browser_type", { element: 1, text: "강남", maxChars: 20_000 }));
    expect(out).toBe(COPY.typed.replace("{{n}}", "1"));
  });
});

describe("browser_type submit — 낡은 번호면 Enter 를 보내지 않는다 (T-1872)", () => {
  it("U7 Enter 앞 읽기가 world 를 잃으면 번호 낡음, Enter 0건", async () => {
    const p = page([box(1)]);
    const ctx = setup([p, "gone"]);
    await ctx.open();
    expect(await ctx.submit()).toBe(COPY.staleElements);
    expect(enterCount(ctx.cdp())).toBe(0);
  });

  it("U8 관찰 시작이 world 를 잃으면 번호 낡음, Enter 0건", async () => {
    const p = page([box(1)]);
    const ctx = setup([p], { watchGone: true });
    await ctx.open();
    expect(await ctx.submit()).toBe(COPY.staleElements);
    expect(enterCount(ctx.cdp())).toBe(0);
  });
});

describe("browser_type — 글자만 치기는 그대로 (T-1872)", () => {
  it("U10 submit 이 없으면 Enter·비교 읽기·관찰·대기 0건, 결과는 typed 문장", async () => {
    const p = page([box(1)]);
    const ctx = setup([p]);
    await ctx.open();
    const sentBefore = ctx.cdp().sent.length;
    const out = String(await ctx.registry.executeTool("browser_type", { element: 1, text: "강남" }));
    expect(out).toBe(COPY.typed.replace("{{n}}", "1"));
    const sent = ctx.cdp().sent.slice(sentBefore);
    expect(sent.filter((c) => c.method === "Input.dispatchKeyEvent")).toEqual([]);
    const scripted = (c: (typeof sent)[number]) => [READ_SCRIPT, WATCH_SCRIPT, SETTLE_PROBE_SCRIPT].some((x) => String(c.params["expression"] ?? "").startsWith(x));
    expect(sent.filter(scripted)).toEqual([]);
    expect(ctx.waits).toEqual([]);
  });
});

describe("browser_type submit — 모델 문구 (T-1872)", () => {
  it("U12 typedSubmitted 는 없고, 제출 문구 넷은 Enter 를 말하고 click·browser_read 를 말하지 않는다 — 누르기 문구는 그대로", () => {
    const copy: Record<string, unknown> = COPY;
    expect(copy["typedSubmitted"]).toBeUndefined();
    for (const key of ["submittedSame", "submittedMoved", "submitNothingChanged", "submitStillChanging"] as const) {
      expect(COPY[key]).toContain("Enter");
      expect(COPY[key]).not.toMatch(/click/i);
      expect(COPY[key]).not.toContain("browser_read");
    }
    expect(COPY.nothingChanged).toContain("after the click");
    expect(COPY.stillChanging).toContain("after the click");
    expect(MODEL_COPY.tools.browser_type).not.toContain("{{tool:browser_read}}");
    expect(MODEL_COPY.tools.browser_type).toMatch(/what Enter changed/);
  });
});

describe("browser_type submit — Enter 가 닿았는지 (T-2006)", () => {
  const typed = page([box(1, "강남"), button(2, "뉴스")], "head");
  const pressed = (arrived: boolean, same: boolean): Pick<Spec, "probes"> => ({ probes: [{ ...probe(500, 500), press: { arrived, same } }] });
  const unseen = () => COPY.submittedUnseen.replace("{{n}}", "1").replace("{{title}}", "A").replace("{{url}}", URL_P);
  const UNSEEN_MARK = "no key event was seen";
  const submitWith = async (answers: Answer[], spec: Spec) => {
    const ctx = setup(answers, spec);
    await ctx.open();
    return { ctx, out: await ctx.submit() };
  };

  it("B1·B9 키 이벤트를 못 봤고 화면도 그대로면 닿지 않았을 수 있다고 말하고, Enter 는 한 번뿐이다", async () => {
    const { ctx, out } = await submitWith([typed], pressed(false, true));
    expect(out).toBe([unseen(), nothing("0.5")].join("\n"));
    expect(out).not.toContain("{{");
    expect(enterCount(ctx.cdp())).toBe(2);
    expect(ctx.cdp().sent.filter((c) => c.method === "Input.insertText")).toHaveLength(1);
  });

  it.each<[string, Pick<Spec, "probes">]>([
    ["B2 닿았고 칸도 화면도 그대로", pressed(true, true)],
    ["B5 이벤트는 못 봤지만 칸이 달라짐", pressed(false, false)],
    ["B6 감시가 답을 주지 않음", {}],
  ])("%s — 지금 문장 그대로다", async (_name, spec) => {
    expect((await submitWith([typed], spec)).out).toBe([same(), nothing("0.5")].join("\n"));
  });

  it.each<[string, PageRead]>([
    ["B3 새 글", page([box(1, "강남"), button(2, "뉴스")], "head\n결과")],
    ["B3 다른 요소의 상태", page([box(1, "강남"), button(2, "뉴스", { states: ["selected"] })])],
    ["B3 새 요소", page([box(1, "강남"), button(2, "뉴스"), button(3, "새 단추")])],
    ["B3 사라진 요소", page([box(1, "강남")])],
    ["B4 친 칸이 비워짐", page([box(1), button(2, "뉴스")])],
  ])("%s 이 보이면 단정하지 않는다", async (_name, after) => {
    const { out } = await submitWith([typed, typed, after], pressed(false, true));
    expect(out.split("\n")[0]).toBe(same());
    expect(out).not.toContain(UNSEEN_MARK);
  });

  it("B7 주소가 바뀌면 이동이다", async () => {
    const next = page([button(1, "다음")], "next", "https://a.com/other", "B");
    const { out } = await submitWith([typed, typed, next, next], pressed(false, true));
    expect(out.split("\n")[0]).toBe(moved());
    expect(out).not.toContain(UNSEEN_MARK);
  });

  it("B7 새 문서로 넘어가 감시가 사라지면 이동이다", async () => {
    const next = page([button(1, "다음")], "next", "https://a.com/other", "B");
    const first = { ...probe(100, 60), press: { arrived: false, same: true } };
    const { out } = await submitWith([typed, typed, next], {
      probes: [first, "gone", ...ramp(6, (i) => (i + 1) * 100)],
      onEnter: (cdp) => void setImmediate(() => cdp.emit({ method: "Page.loadEventFired", params: {} } as never)),
    });
    expect(out.split("\n")[0]).toBe(moved());
    expect(out).not.toContain(UNSEEN_MARK);
  });

  it("B8 상한까지 바뀌는 중이면 그 줄이 함께 나오고, 보이는 변화가 있으면 단정하지 않는다", async () => {
    const busy = { probes: [{ ...probe(5000, 50, 9), press: { arrived: false, same: true } }] };
    expect((await submitWith([typed], busy)).out).toBe([unseen(), nothing("5.0"), still("5.0")].join("\n"));
    const after = page([box(1, "강남"), button(2, "뉴스")], "head\n결과");
    expect((await submitWith([typed, typed, after], busy)).out).not.toContain(UNSEEN_MARK);
  });

  it("B11 Enter 를 보내지 못하면 오류로 끝나고 다시 보내지 않는다", async () => {
    const ctx = setup([typed], pressed(false, true));
    await ctx.open();
    ctx.cdp().handlers.set("Input.dispatchKeyEvent", async () => {
      throw new CdpError("timeout", "Input.dispatchKeyEvent", "timed out");
    });
    const out = await ctx.submit().catch((error: unknown) => String(error));
    expect(out).not.toContain(UNSEEN_MARK);
    expect(enterCount(ctx.cdp())).toBe(1);
  });

  it("B12 제출만 요소 번호와 key 로 감시하고, 치기만 하면 감시도 키도 없다", async () => {
    const ctx = setup([typed], pressed(true, true));
    await ctx.open();
    const watches = () => ctx.cdp().sent.map((c) => String(c.params["expression"] ?? "")).filter((e) => e.startsWith(WATCH_SCRIPT)).map((e) => e.slice(WATCH_SCRIPT.length));
    const opened = watches();
    expect(opened.every((arg) => arg === "({})")).toBe(true);
    await ctx.registry.executeTool("browser_type", { element: 1, text: "강남" });
    expect(watches()).toEqual(opened);
    expect(enterCount(ctx.cdp())).toBe(0);
    await ctx.submit();
    expect(watches().slice(opened.length)).toEqual(['({"n":1,"by":"key"})']);
  });

  it("B13 문장은 단정하지도, 다시 보내라고 하지도 않는다", () => {
    expect(COPY.submittedUnseen).toContain("may not");
    expect(COPY.submittedUnseen).toContain("Enter");
    expect(COPY.submittedUnseen).not.toMatch(/again|retry|fail|click/i);
    expect(COPY.submittedUnseen.match(/\{\{.*?\}\}/g)).toEqual(["{{n}}", "{{title}}", "{{url}}"]);
  });
});
