/**
 * 누르기 결과에 바뀐 요소·새 글 — 이동이면 새 화면 읽기 (T-1864 design §5 K1~K12).
 * 가짜 CDP 가 읽기 스크립트에 차례로 다른 페이지를 돌려준다: 열기 읽기 → 누르기 직전 읽기 → 누른 뒤 읽기 → (이동이면) 새 화면 읽기.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import {
  READ_SCRIPT,
  SCROLL_SCRIPT,
  SETTLE_PROBE_SCRIPT,
  TARGET_SCRIPT,
  WATCH_SCRIPT,
} from "../../../../src/adapters/tools/browser/page-scripts.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { CdpError } from "../../../../src/platform/browser/cdp.js";
import type { BrowserSiteGrant } from "../../../../src/contracts/security/browser-grants.js";
import type { PageRead } from "../../../../src/contracts/tools/browser.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { fakeFleetDeps, flush, type FakeCdp, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");
const URL_P = "https://a.com/p";

type El = PageRead["elements"][number];
const page = (elements: El[], text = "head", url = URL_P, title = "A"): PageRead => ({ title, url, text, elements, more: 0 });
const button = (n: number, label: string, extra: Partial<El> = {}): El => ({ n, kind: "button", label, ...extra });

/** A read the fake answers: a page, or a protocol failure (the world went away). */
type Answer = PageRead | "gone";

interface ReadCall {
  contextId: unknown;
  args: { maxChars: number; maxElements: number; replaceList: boolean };
}

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-click-");
});
afterEach(() => cleanupDir(home));

/** What the settle questions answer (T-1867): answers in turn (the last repeats), "gone" for a lost world. */
interface SettleSpec {
  probes: Array<{ sinceStartMs: number; sinceLastMs: number; changes: number; press?: { arrived: boolean; same: boolean } } | "gone">;
  watchGone?: boolean;
  /** Called after the n-th wait (1-based) — S8 moves the window between questions. */
  onWait?: (n: number, cdp: FakeCdp) => void;
}

function setup(answers: Answer[], onPress?: (cdp: FakeCdp) => void, settleSpec?: SettleSpec) {
  const reads: ReadCall[] = [];
  const waits: number[] = [];
  const probes: Array<{ contextId: unknown; stop: boolean }> = [];
  let probeAnswer = 0;
  let opening = false;
  const session: BrowserSiteGrant[] = [];
  let next = 0;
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
      if (settleSpec !== undefined && expression.startsWith(WATCH_SCRIPT)) {
        if (settleSpec.watchGone === true) throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
        return { result: { value: { ok: true } } };
      }
      if (settleSpec !== undefined && expression.startsWith(SETTLE_PROBE_SCRIPT)) {
        const arg = JSON.parse(expression.slice(SETTLE_PROBE_SCRIPT.length + 1, -1)) as { stop: boolean };
        probes.push({ contextId: params["contextId"], stop: arg.stop });
        const answer = settleSpec.probes[Math.min(probeAnswer, settleSpec.probes.length - 1)]!;
        if (!arg.stop) probeAnswer += 1;
        if (answer === "gone") throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
        return { result: { value: answer } };
      }
      const settle = quietSettleAnswer(expression);
      if (settle !== undefined) return settle;
      if (expression.startsWith(READ_SCRIPT)) {
        const args = JSON.parse(expression.slice(READ_SCRIPT.length + 1, -1)) as ReadCall["args"];
        reads.push({ contextId: params["contextId"], args });
        const answer = answers[Math.min(next, answers.length - 1)]!;
        next += 1;
        if (answer === "gone") throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
        return { result: { value: answer } };
      }
      if (expression.startsWith(TARGET_SCRIPT)) return { result: { value: { ok: true, x: 10, y: 20, kind: "button" } } };
      if (expression.startsWith(SCROLL_SCRIPT)) return { result: { value: { y: 640, max: 4000 } } };
      return { result: {} };
    });
    cdp.handlers.set("Input.dispatchMouseEvent", async (params) => {
      if (params["type"] === "mouseReleased") {
        onPress?.(cdp);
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
        settleSpec?.onWait?.(waits.length, fake.launched[0]!.cdp);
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
  };
  const click = async (element = 1) => String(await registry.executeTool("browser_click", { element }));
  return { registry, cdp, reads, waits, probes, open, click };
}

const same = (n = 1, title = "A", url = URL_P) => COPY.clickedSame.replace("{{n}}", String(n)).replace("{{title}}", title).replace("{{url}}", url);
const state = (s: keyof typeof COPY.elementState) => COPY.elementState[s];

describe("browser_click — 같은 화면이면 바뀐 것만 (T-1864)", () => {
  it("K1 탭 상태 둘이 바뀌고 새 글 한 줄 — 머리·바뀐 요소·새 글, 다시 읽으라는 말 없음", async () => {
    const before = page([button(1, "Code"), button(2, "Maria", { states: ["selected"] }), button(3, "Carl")], "head\nMaria text");
    const after = page([button(1, "Code"), button(2, "Maria"), button(3, "Carl", { states: ["selected"] })], "head\nCarl text");
    const { open, click } = setup([before, before, after]);
    await open();
    const out = await click(3);
    expect(out).toBe(
      [same(3), COPY.changedElementsHeader, '[2] button "Maria"', `[3] button "Carl" (${state("selected")})`, COPY.newTextHeader, "Carl text"].join("\n"),
    );
    expect(out).not.toContain("browser_read");
  });

  it("K1b 투명한 체크박스가 켜지면 그 줄에 켜짐과 투명하다는 말이 함께 있다 (T-2026 C5)", async () => {
    const at = (states: El["states"]) => page([{ n: 1, kind: "input:checkbox", label: "서울", ...(states ? { states } : {}) }]);
    const before = at(["transparent"]);
    const { open, click } = setup([before, before, at(["checked", "transparent"])]);
    await open();
    expect(await click()).toBe([same(), COPY.changedElementsHeader, `[1] input:checkbox "서울" (${state("checked")}, ${state("transparent")})`].join("\n"));
  });

  it("K2 아무것도 바뀌지 않으면 머리와 바뀐 것 없음 두 줄", async () => {
    const p = page([button(1, "A")]);
    const { open, click } = setup([p]);
    await open();
    expect(await click()).toBe([same(), COPY.nothingChanged.replace("{{seconds}}", "0.5")].join("\n"));
  });

  it("K3 앞쪽 요소 둘이 사라지면 개수와 번호 밀림 줄", async () => {
    const before = page([button(1, "a"), button(2, "b"), button(3, "c"), button(4, "d")]);
    const after = page([button(1, "c"), button(2, "d")]);
    const { open, click } = setup([before, before, after]);
    await open();
    expect(await click()).toBe([same(), COPY.goneElements.replace("{{count}}", "2"), COPY.renumbered].join("\n"));
  });

  it("K4 명령 순서 — 좌표 → 목록 유지 읽기 → 누르기 → 목록 갱신 읽기, 두 읽기는 같은 world, 결과 번호로 다시 누를 수 있다", async () => {
    const before = page([button(1, "a")]);
    const after = page([button(1, "a"), button(2, "new")]);
    const { open, click, cdp, reads } = setup([before, before, after]);
    await open();
    const worldsBefore = cdp().methods().filter((m) => m === "Page.createIsolatedWorld").length;
    const sentBefore = cdp().sent.length;
    await click();
    const steps = cdp()
      .sent.slice(sentBefore)
      .map((c) => {
        const expression = String(c.params["expression"] ?? "");
        if (expression.startsWith(TARGET_SCRIPT)) return "target";
        if (expression.startsWith(READ_SCRIPT)) return expression.includes('"replaceList":false') ? "read-keep" : "read-replace";
        if (c.method === "Input.dispatchMouseEvent") return `mouse:${String(c.params["type"])}`;
        return undefined;
      })
      .filter((s) => s !== undefined);
    expect(steps).toEqual(["target", "read-keep", "mouse:mouseMoved", "target", "mouse:mousePressed", "mouse:mouseReleased", "read-replace"]);
    expect(cdp().methods().filter((m) => m === "Page.createIsolatedWorld").length).toBe(worldsBefore);
    const [, keep, replace] = reads;
    expect(keep!.contextId).toBe(reads[0]!.contextId);
    expect(replace!.contextId).toBe(reads[0]!.contextId);
    const again = await click(2);
    expect(again).not.toBe(COPY.staleElements);
    expect(again.split("\n")[0]).toBe(same(2));
  });

  it("K8 # 만 다른 주소는 같은 화면 — 새 world 를 만들지 않는다", async () => {
    const before = page([button(1, "a")]);
    const after = page([button(1, "a")], "head", `${URL_P}#sec`);
    const { open, click, cdp } = setup([before, before, after]);
    await open();
    const worlds = cdp().methods().filter((m) => m === "Page.createIsolatedWorld").length;
    expect((await click()).split("\n")[0]).toBe(same(1, "A", `${URL_P}#sec`));
    expect(cdp().methods().filter((m) => m === "Page.createIsolatedWorld").length).toBe(worlds);
  });

  it("K9 누르기 직전 읽기가 world 를 잃으면 번호가 낡았다고 답하고 누르지 않는다", async () => {
    const p = page([button(1, "a")]);
    const { open, click, cdp } = setup([p, "gone"]);
    await open();
    expect(await click()).toBe(COPY.staleElements);
    expect(cdp().methods()).not.toContain("Input.dispatchMouseEvent");
  });

  it("K10 결과는 읽기 한도(요소 150·글 12,000자)로 자르고, 비교 읽기는 200,000자·5,000개까지 받는다", async () => {
    const before = page([button(1, "a")], "head");
    const added = Array.from({ length: 200 }, (_, i) => button(i + 2, `new ${String(i)}`));
    const newText = Array.from({ length: 200 }, (_, i) => `${String(i).padStart(3, "0")} ${"x".repeat(95)}`).join("\n");
    const after = page([button(1, "a"), ...added], `head\n${newText}`);
    const { open, click, reads } = setup([before, before, after]);
    await open();
    const lines = (await click()).split("\n");
    expect(lines.filter((l) => /^\[\d+\]/.test(l)).length).toBe(150);
    expect(lines).toContain(COPY.moreElements.replace("{{count}}", "50"));
    const textStart = lines.indexOf(COPY.newTextHeader) + 1;
    const textEnd = lines.indexOf(COPY.textCut.replace("{{maxChars}}", "12000"));
    expect(textEnd).toBeGreaterThan(textStart);
    expect(lines.slice(textStart, textEnd).join("\n").length).toBeLessThanOrEqual(12_000);
    expect(reads.slice(1).map((r) => r.args)).toEqual([
      { maxChars: 200_000, maxElements: 5_000, replaceList: false },
      { maxChars: 200_000, maxElements: 5_000, replaceList: true },
    ]);
  });

  it("K10b 긴 본문의 40,000자 뒤에 생긴 줄도 바뀐 것으로 잡힌다", async () => {
    const long = Array.from({ length: 500 }, (_, i) => `line ${String(i)} ${"y".repeat(90)}`).join("\n");
    const before = page([button(1, "a")], long);
    const after = page([button(1, "a")], `${long}\nopened far below`);
    expect(long.length).toBeGreaterThan(40_000);
    const { open, click } = setup([before, before, after]);
    await open();
    expect(await click()).toBe([same(), COPY.newTextHeader, "opened far below"].join("\n"));
  });

  /** Text of 30,000 characters with a marker at 15,000 and another at 25,000 — inside and past a 20,000 cut. */
  const marked = `${"a".repeat(15_000)}MARK15${"b".repeat(9_994)}MARK25${"c".repeat(4_994)}`;

  it("T-1975 P3 같은 화면의 새 글은 maxChars 에서 자르고 안내에도 그 수를 적는다", async () => {
    const before = page([button(1, "a")], "head");
    const after = page([button(1, "a")], `head\n${marked}`);
    const { open, registry } = setup([before, before, after]);
    await open();
    const out = String(await registry.executeTool("browser_click", { element: 1, maxChars: 20_000 }));
    expect(out).toContain("MARK15");
    expect(out).not.toContain("MARK25");
    expect(out.split("\n")).toContain(COPY.textCut.replace("{{maxChars}}", "20000"));
  });

  it("T-1975 P4 maxChars 가 없으면 새 글은 12,000자에서 자른다", async () => {
    const before = page([button(1, "a")], "head");
    const after = page([button(1, "a")], `head\n${marked}`);
    const { open, click } = setup([before, before, after]);
    await open();
    const out = await click();
    expect(out).not.toContain("MARK15");
    expect(out.split("\n")).toContain(COPY.textCut.replace("{{maxChars}}", "12000"));
  });

  it("T-1975 P7 maxChars 를 작게 줘도 비교 읽기는 200,000자 그대로 — 40,000자 뒤의 변화가 잡힌다", async () => {
    const long = Array.from({ length: 500 }, (_, i) => `line ${String(i)} ${"y".repeat(90)}`).join("\n");
    const before = page([button(1, "a")], long);
    const after = page([button(1, "a")], `${long}\nopened far below`);
    const { open, registry, reads } = setup([before, before, after]);
    await open();
    const out = String(await registry.executeTool("browser_click", { element: 1, maxChars: 500 }));
    expect(out).toBe([same(), COPY.newTextHeader, "opened far below"].join("\n"));
    expect(reads.slice(1).map((r) => r.args.maxChars)).toEqual([200_000, 200_000]);
  });

  it("K11 누른 뒤 새 글에 CAPTCHA 표지가 보이면 사용자에게 넘기라는 줄", async () => {
    const before = page([button(1, "a")]);
    const after = page([button(1, "a")], "head\nPlease complete the captcha to continue");
    const { open, click } = setup([before, before, after]);
    await open();
    const out = await click();
    expect(out.split("\n").at(-1)).toBe(COPY.captcha);
  });

  it("K11c T-2015 누른 뒤 새 글이 Access Denied 뿐이면 CAPTCHA 가 아니라 말로 거절한 화면이라는 줄", async () => {
    const before = page([button(1, "a")]);
    const after = page([button(1, "a")], "head\nAccess Denied");
    const { open, click } = setup([before, before, after]);
    await open();
    const out = await click();
    expect(out.split("\n").at(-1)).toBe(COPY.deniedInWords);
    expect(out).not.toContain(COPY.captcha);
  });
});

describe("browser_click — 이동이면 새 화면 읽기 (T-1864)", () => {
  /** The full new page as `browser_read` gives it right after the click. */
  async function readNow(ctx: ReturnType<typeof setup>): Promise<string> {
    return String(await ctx.registry.executeTool("browser_read", {}));
  }

  it("K5 주소의 경로가 바뀌면(SPA) 이동 머리 + browser_read 와 같은 글, 새 world 에서 기본 한도로 읽는다", async () => {
    const before = page([button(1, "a")]);
    const moved = page([button(1, "Issue")], "issues", "https://a.com/issues", "Issues");
    const ctx = setup([before, before, moved]);
    await ctx.open();
    const worlds = ctx.cdp().methods().filter((m) => m === "Page.createIsolatedWorld").length;
    const out = await ctx.click();
    expect(ctx.cdp().methods().filter((m) => m === "Page.createIsolatedWorld").length).toBe(worlds + 1);
    expect(ctx.reads[3]!.args).toEqual({ maxChars: 12_000, maxElements: 150, replaceList: true, nearest: true });
    expect(out).toBe([COPY.clickedMoved.replace("{{n}}", "1"), await readNow(ctx)].join("\n"));
  });

  const marked = `${"a".repeat(15_000)}MARK15${"b".repeat(9_994)}MARK25${"c".repeat(4_994)}`;

  it("T-1975 P1 이동한 새 화면은 maxChars 로 읽고 그 크기에서 자른다", async () => {
    const before = page([button(1, "a")]);
    const moved = page([button(1, "Issue")], marked, "https://a.com/issues", "Issues");
    const ctx = setup([before, before, moved]);
    await ctx.open();
    const out = String(await ctx.registry.executeTool("browser_click", { element: 1, maxChars: 20_000 }));
    expect(ctx.reads[3]!.args.maxChars).toBe(20_000);
    expect(out).toContain("MARK15");
    expect(out).not.toContain("MARK25");
  });

  it("T-2007 L4 이동한 403 화면의 긴 본문은 작은 maxChars 에서 잘려도 차단 안내가 없다", async () => {
    const moved: PageRead = { ...page([], "가".repeat(5_001), "https://a.com/next"), status: 403 };
    const { registry } = setup([page([button(1, "다음")]), page([button(1, "다음")]), moved]);
    await registry.executeTool("browser_open", { url: URL_P });
    const out = String(await registry.executeTool("browser_click", { element: 1, maxChars: 500 }));
    expect(out).toContain(COPY.textCut.replace("{{maxChars}}", "500"));
    expect(out).not.toContain("가".repeat(501));
    expect(out).not.toContain("HTTP 403");
  });

  it("T-1975 P2 maxChars 가 없으면 이동한 새 화면은 12,000자에서 자른다", async () => {
    const before = page([button(1, "a")]);
    const moved = page([button(1, "Issue")], marked, "https://a.com/issues", "Issues");
    const ctx = setup([before, before, moved]);
    await ctx.open();
    const out = await ctx.click();
    expect(ctx.reads[3]!.args.maxChars).toBe(12_000);
    expect(out).not.toContain("MARK15");
  });

  it("K6 누르는 사이 주 프레임이 새 문서로 옮기면 옛 world 에서 읽지 않고 새 화면 읽기", async () => {
    const before = page([button(1, "a")]);
    const next = page([button(1, "b")], "next", "https://a.com/next", "Next");
    const ctx = setup([before, before, next], (cdp) => {
      const sessionId = cdp.sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
      cdp.emit({ method: "Page.frameNavigated", params: { frame: { id: "F", url: "https://a.com/next" } }, sessionId });
    });
    await ctx.open();
    const out = await ctx.click();
    expect(ctx.reads).toHaveLength(3);
    expect(ctx.reads[2]!.contextId).not.toBe(ctx.reads[0]!.contextId);
    expect(out).toBe([COPY.clickedMoved.replace("{{n}}", "1"), await readNow(ctx)].join("\n"));
  });

  it("K7 누른 뒤 읽기가 world 를 잃으면 오류가 아니라 새 화면 읽기", async () => {
    const before = page([button(1, "a")]);
    const next = page([button(1, "b")], "next", "https://a.com/next", "Next");
    const ctx = setup([before, before, "gone", next]);
    await ctx.open();
    const out = await ctx.click();
    expect(out).toBe([COPY.clickedMoved.replace("{{n}}", "1"), await readNow(ctx)].join("\n"));
  });

  it("K11b 이동한 새 화면에 CAPTCHA 표지가 있으면 그 줄이 실린다", async () => {
    const before = page([button(1, "a")]);
    const bot = page([], "Please complete the captcha to continue", "https://a.com/check", "Check");
    const ctx = setup([before, before, bot]);
    await ctx.open();
    expect(await ctx.click()).toContain(COPY.captcha);
  });
});

describe("browser_click — 모델 문구 (T-1864)", () => {
  it("K12 옛 clicked 문구는 없고, 새 문구는 다시 읽으라고 하지 않는다", () => {
    const copy: Record<string, unknown> = COPY;
    expect(copy["clicked"]).toBeUndefined();
    const keys = ["clickedSame", "clickedMoved", "changedElementsHeader", "goneElements", "renumbered", "newTextHeader", "nothingChanged", "stillChanging"] as const;
    for (const key of keys) {
      expect(typeof COPY[key]).toBe("string");
      expect(COPY[key]).not.toContain("browser_read");
    }
    const tools = MODEL_COPY.tools;
    expect(tools.browser_click).toMatch(/what the click changed/);
    expect(tools.browser_click).not.toContain("{{tool:browser_read}}");
    const useWhen = tools.browser_read.split("Use when:")[1]!.split("Limits:")[0]!;
    expect(useWhen).not.toContain("click");
  });
});

/** Settle answers: `sinceStart`/`sinceLast` pairs in turn, `changes` as given. */
const probe = (sinceStartMs: number, sinceLastMs: number, changes = 0) => ({ sinceStartMs, sinceLastMs, changes });
const ramp = (count: number, last: (i: number) => number, changes = 0) =>
  Array.from({ length: count }, (_, i) => probe((i + 1) * 100, last(i), changes));
const nothing = (seconds: string) => COPY.nothingChanged.replace("{{seconds}}", seconds);
const still = (seconds: string) => COPY.stillChanging.replace("{{seconds}}", seconds);

describe("browser_click — 누른 뒤 잠잠해질 때까지 (T-1867)", () => {
  /** The full new page as `browser_read` gives it right after the click (as in the T-1864 move cases). */
  async function readNow(ctx: ReturnType<typeof setup>): Promise<string> {
    return String(await ctx.registry.executeTool("browser_read", {}));
  }

  const tabBefore = page([button(1, "Code"), button(2, "Maria", { states: ["selected"] }), button(3, "Carl")], "head\nMaria text");
  const tabAfter = page([button(1, "Code"), button(2, "Maria"), button(3, "Carl", { states: ["selected"] })], "head\nCarl text");
  const tabResult = [same(3), COPY.changedElementsHeader, '[2] button "Maria"', `[3] button "Carl" (${state("selected")})`, COPY.newTextHeader, "Carl text"];

  it("S1 명령 순서 — 좌표 → 목록 유지 읽기 → 관찰 시작 → 누르기 → (대기 → 물음)* → 끊기 → 목록 갱신 읽기, 모두 같은 world, 1.5초 대기 없음", async () => {
    const ctx = setup([tabBefore, tabBefore, tabAfter], undefined, { probes: [probe(100, 60, 2), probe(300, 260, 2), probe(500, 500, 2)] });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    const sentBefore = ctx.cdp().sent.length;
    await ctx.click(3);
    const steps = ctx
      .cdp()
      .sent.slice(sentBefore)
      .map((c) => {
        const expression = String(c.params["expression"] ?? "");
        if (expression.startsWith(TARGET_SCRIPT)) return "target";
        if (expression.startsWith(READ_SCRIPT)) return expression.includes('"replaceList":false') ? "read-keep" : "read-replace";
        if (expression.startsWith(WATCH_SCRIPT)) return "watch";
        if (expression.startsWith(SETTLE_PROBE_SCRIPT)) return expression.includes('"stop":true') ? "stop" : "probe";
        if (c.method === "Input.dispatchMouseEvent") return "mouse";
        return undefined;
      })
      .filter((x) => x !== undefined);
    expect(steps).toEqual(["target", "read-keep", "watch", "mouse", "target", "mouse", "mouse", "probe", "probe", "probe", "stop", "read-replace"]);
    const worldOf = ctx.reads[0]!.contextId;
    const watchCall = ctx.cdp().sent.slice(sentBefore).find((c) => String(c.params["expression"] ?? "").startsWith(WATCH_SCRIPT))!;
    expect(watchCall.params["contextId"]).toBe(worldOf);
    expect(ctx.probes.every((p) => p.contextId === worldOf)).toBe(true);
    expect(ctx.waits).toEqual([100, 100, 100]);
    expect(ctx.waits).not.toContain(1_500);
  });

  it("S2 마지막 변화 뒤 0.5초 잠잠하면 끝 — 결과는 바뀐 것만, 초·상한 줄 없음", async () => {
    const ctx = setup([tabBefore, tabBefore, tabAfter], undefined, { probes: [probe(100, 100), probe(300, 300), probe(500, 500)] });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    const out = await ctx.click(3);
    expect(ctx.probes.filter((p) => !p.stop)).toHaveLength(3);
    expect(out).toBe(tabResult.join("\n"));
  });

  it("S3 아무것도 안 바뀌면 0.5초에 끝 — 바뀐 것 없음 문장이 기다린 시간과 늦은 변화 가능을 말한다", async () => {
    const p = page([button(1, "a")]);
    const ctx = setup([p], undefined, { probes: ramp(5, (i) => (i + 1) * 100) });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    const out = await ctx.click();
    expect(ctx.probes.filter((x) => !x.stop)).toHaveLength(5);
    expect(out).toBe([same(), nothing("0.5")].join("\n"));
    expect(out).toContain("0.5");
    expect(out).toMatch(/on its own/);
    expect(out).not.toContain("{{");
    expect(ctx.waits.reduce((a, b) => a + b, 0)).toBe(500);
  });

  it("S4 상한 — 5초까지 계속 바뀌면 바뀐 것 뒤에 아직 바뀌는 중 줄", async () => {
    const ctx = setup([tabBefore, tabBefore, tabAfter], undefined, { probes: ramp(50, () => 50, 9) });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    const out = await ctx.click(3);
    expect(ctx.probes.filter((x) => !x.stop)).toHaveLength(50);
    expect(out).toBe([...tabResult, still("5.0")].join("\n"));
  });

  it("S5 상한인데 앞뒤 읽기가 같으면 바뀐 것 없음만으로 끝나지 않는다 — 아직 바뀌는 중 줄이 있다", async () => {
    const p = page([button(1, "a")]);
    const ctx = setup([p], undefined, { probes: ramp(50, () => 50, 9) });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    const out = await ctx.click();
    expect(out.split("\n")).toContain(still("5.0"));
    expect(out).toBe([same(), nothing("5.0"), still("5.0")].join("\n"));
  });

  it("S6 끊기 물음은 누르기마다 정확히 한 번, 마지막 페이지 식", async () => {
    for (const probes of [[probe(100, 100), probe(500, 500)], ramp(5, (i) => (i + 1) * 100), ramp(50, () => 50, 1)]) {
      const ctx = setup([tabBefore, tabBefore, tabAfter], undefined, { probes });
      await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
      await ctx.click(3);
      expect(ctx.probes.filter((x) => x.stop)).toHaveLength(1);
      expect(ctx.probes.at(-1)!.stop).toBe(true);
    }
  });

  it("S6b 페이지 시계가 멈춰도 51번 안에서 끝난다 — 오류가 아니라 상한 길", async () => {
    const p = page([button(1, "a")]);
    const ctx = setup([p], undefined, { probes: [probe(0, 0)] });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    const out = await ctx.click();
    expect(ctx.probes.filter((x) => !x.stop).length).toBeLessThanOrEqual(51);
    expect(out.split("\n")).toContain(still("5.1"));
  });

  it("S7 기다리는 중 물음이 world 를 잃으면(이동) 새 화면 읽기 — 새 문서의 load 를 기다리고(T-1881), 새 문서도 world 를 잃으면 다시 기다리지 않는다, 초·상한 줄 없음", async () => {
    const before = page([button(1, "a")]);
    const next = page([button(1, "b")], "next", "https://a.com/next", "Next");
    const ctx = setup([before, before, next], undefined, { probes: [probe(100, 50, 1), probe(200, 50, 1), "gone"] });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    const out = await ctx.click();
    // Three press polls, the new document's load cap (no load event here), one poll on the new page that finds it gone.
    expect(ctx.waits).toEqual([100, 100, 100, 15_000, 100]);
    expect(out).toBe([COPY.clickedMoved.replace("{{n}}", "1"), await readNow(ctx)].join("\n"));
    expect(out).not.toContain(still("0.3"));
  });

  it("S8 기다리는 사이 주 프레임이 옮기면 새 화면 읽기 — 새 문서는 load 뒤 잠잠해지고 읽는다 (T-1881)", async () => {
    const before = page([button(1, "a")]);
    const next = page([button(1, "b")], "next", "https://a.com/next", "Next");
    const ctx = setup([before, before, next], undefined, {
      probes: [probe(100, 50, 1), probe(500, 500, 0)],
      onWait: (n, cdp) => {
        if (n !== 2) return;
        const sessionId = cdp.sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
        cdp.emit({ method: "Page.frameNavigated", params: { frame: { id: "F", url: "https://a.com/next" } }, sessionId });
        cdp.emit({ method: "Page.loadEventFired", params: {}, sessionId });
      },
    });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    const out = await ctx.click();
    // Two press polls; the load came with the move, so no load cap; one poll on the new page finds it quiet.
    expect(ctx.waits).toEqual([100, 100, 100]);
    expect(ctx.reads[2]!.contextId).not.toBe(ctx.reads[0]!.contextId);
    expect(out).toBe([COPY.clickedMoved.replace("{{n}}", "1"), await readNow(ctx)].join("\n"));
  });

  it("S9 관찰 시작이 world 를 잃으면 번호가 낡았다고 답하고 누르지 않는다", async () => {
    const p = page([button(1, "a")]);
    const ctx = setup([p], undefined, { probes: [probe(500, 500)], watchGone: true });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    expect(await ctx.click()).toBe(COPY.staleElements);
    expect(ctx.cdp().methods()).not.toContain("Input.dispatchMouseEvent");
  });

  it("S10 초는 소수 첫째 자리 — 1234ms 는 1.2", async () => {
    const p = page([button(1, "a")]);
    const ctx = setup([p], undefined, { probes: [probe(1234, 600)] });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    expect(await ctx.click()).toBe([same(), nothing("1.2")].join("\n"));
  });

  it("S11 처음부터 이동이면(주소 경로가 바뀜) 초·상한 줄이 없다", async () => {
    const before = page([button(1, "a")]);
    const after = page([button(1, "b")], "next", "https://a.com/other", "Other");
    const ctx = setup([before, before, after, after], undefined, { probes: ramp(50, () => 50, 3) });
    await ctx.open();
    ctx.waits.length = 0; // the open's own waits (load cap, settle) are not the press's
    const out = await ctx.click();
    expect(out.split("\n")[0]).toBe(COPY.clickedMoved.replace("{{n}}", "1"));
    expect(out).not.toContain(still("5.0"));
    expect(out).not.toContain(nothing("5.0"));
  });
});

describe("browser_click — 눌림이 닿았는지, 누른 요소가 그대로인지 (T-1980)", () => {
  const settled = (arrived: boolean, same: boolean, last = 500): SettleSpec => ({ probes: [{ ...probe(last === 500 ? 500 : 5000, last), press: { arrived, same } }] });
  const unseen = (n = 1) => COPY.clickedUnseen.replace("{{n}}", String(n)).replace("{{title}}", "A").replace("{{url}}", URL_P);
  const unchanged = (n = 1) => COPY.clickedElementSame.replace("{{n}}", String(n));
  const plain = page([button(1, "Size")], "head\n4 searches");
  const ticked = page([button(1, "Size")], "head\n5 searches");

  it("C1 닿은 흔적이 없고 화면도 그대로면 닿지 않음 문장으로 시작한다", async () => {
    const { open, click } = setup([plain], undefined, settled(false, true));
    await open();
    expect(await click()).toBe([unseen(), nothing("0.5")].join("\n"));
  });

  it("C2 닿은 흔적이 없는데 페이지가 스스로 바뀌면, 그 변화를 누르기가 한 일이라고 하지 않는다", async () => {
    const { open, click } = setup([plain, plain, ticked], undefined, settled(false, true));
    await open();
    const out = await click();
    expect(out).toBe([unseen(), COPY.newTextHeader, "5 searches"].join("\n"));
    expect(out).not.toContain("What the click changed");
  });

  it("C3 닿았는데 요소 N 은 그대로이고 다른 줄만 바뀌면 둘 다 말한다", async () => {
    const { open, click } = setup([plain, plain, ticked], undefined, settled(true, true));
    await open();
    expect(await click()).toBe([same(), COPY.newTextHeader, "5 searches", unchanged()].join("\n"));
  });

  it("C4 두 문장은 다시 누르라고 하지도, 실패라고 단정하지도 않는다", () => {
    for (const text of [COPY.clickedUnseen, COPY.clickedElementSame]) {
      expect(text).not.toMatch(/again|fail|did not open|retry|browser_read/i);
      expect(text).toContain("{{n}}");
    }
    expect(COPY.clickedUnseen).toContain("may not");
  });

  it.each([
    ["닿았고 바뀜", true],
    ["C10 이벤트는 못 봤지만 바뀜", false],
  ])("C5 요소 N 이 바뀌었으면 두 문장 모두 없다 — %s", async (_name, arrived) => {
    const after = page([button(1, "Size", { states: ["expanded"] })], "head\n4 searches");
    const { open, click } = setup([plain, plain, after], undefined, settled(arrived, false));
    await open();
    expect(await click()).toBe([same(), COPY.changedElementsHeader, `[1] button "Size" (${state("expanded")})`].join("\n"));
  });

  it("C10 이벤트를 못 봤고 요소 N 이 문서에서 사라졌으면 두 문장 모두 없다", async () => {
    const { open, click } = setup([plain, plain, page([], "head\n4 searches")], undefined, settled(false, false));
    await open();
    expect(await click()).toBe([same(), COPY.goneElements.replace("{{count}}", "1")].join("\n"));
  });

  it("C11 누르기 명령이 답하지 않으면 오류로 끝나고, 두 문장도 다시 누르기도 없다", async () => {
    const { cdp, open, click } = setup([plain], undefined, settled(false, true));
    await open();
    cdp().handlers.set("Input.dispatchMouseEvent", async () => {
      throw new CdpError("timeout", "Input.dispatchMouseEvent", "no answer in 10000ms");
    });
    const before = cdp().sent.length;
    const message = await click().then(
      (out) => out,
      (error: unknown) => String(error),
    );
    expect(message).toContain("no answer in 10000ms");
    expect(message).not.toContain("Clicked element");
    expect(message).not.toContain("no mouse event");
    expect(message).not.toContain("looks the same");
    expect(cdp().sent.slice(before).filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(1);
  });

  it("C6 감시를 잃었거나 다른 주소로 옮겨 갔으면 두 문장 모두 없다", async () => {
    const lost = setup([plain], undefined, { probes: ["gone"] });
    await lost.open();
    const next = setup([plain, plain, page([button(1, "B")], "other", "https://a.com/q")], undefined, settled(false, true));
    await next.open();
    for (const out of [await lost.click(), await next.click()]) {
      expect(out.split("\n")[0]).toBe(COPY.clickedMoved.replace("{{n}}", "1"));
      expect(out).not.toContain("no mouse event");
      expect(out).not.toContain("looks the same");
    }
  });

  it("C8 닿았는데 아무것도 바뀌지 않으면 그대로 문장과 기다린 시간 문장이 함께 있다", async () => {
    const { open, click } = setup([plain], undefined, settled(true, true));
    await open();
    expect(await click()).toBe([same(), unchanged(), nothing("0.5")].join("\n"));
  });

  it("C9 계속 바뀌다 상한에 닿고 닿은 흔적이 없으면 닿지 않음 문장과 아직 바뀌는 중 줄이 함께 있다", async () => {
    const { open, click } = setup([plain, plain, ticked], undefined, settled(false, true, 50));
    await open();
    expect(await click()).toBe([unseen(), COPY.newTextHeader, "5 searches", still("5.0")].join("\n"));
  });

  it("누르기의 감시만 요소 번호를 받는다 — 여는 때의 감시는 받지 않는다", async () => {
    const { cdp, open, click } = setup([plain], undefined, settled(true, true));
    await open();
    await click();
    const args = cdp()
      .sent.map((c) => String(c.params["expression"] ?? ""))
      .filter((e) => e.startsWith(WATCH_SCRIPT))
      .map((e) => e.slice(WATCH_SCRIPT.length));
    expect(args).toEqual(["({})", '({"n":1})']);
  });
});
