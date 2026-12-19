/**
 * 새 화면은 load 뒤 잠잠해질 때 읽는다 — 열기와 누르기·제출로 옮긴 화면 (T-1881 design §5 C1~C11).
 *
 * 가짜 탭은 가상 시계로 돈다: 도구가 주입한 `wait(ms)` 만큼 시계가 가고, 그 사이 정해 둔 시각에 load 이벤트가 나며,
 * 감시 물음은 "지금 문서가 마지막으로 바뀐 시각"으로 답하고, 읽기는 그 시각의 화면(다 그려지기 전/후)을 돌려준다.
 * 문서가 바뀌면 그 전 문서에서 만든 world 는 모두 사라진다(물음·읽기가 protocol 오류).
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
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";
import { fakeFleetDeps, flush, type FakeCdp } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");
const URL_P = "https://a.com/p";

type El = PageRead["elements"][number];
const els = (count: number, label: string): El[] => Array.from({ length: count }, (_, i) => ({ n: i + 1, kind: "link", label: `${label}${i + 1}` }));
const page = (count: number, label: string, url = URL_P, title = "A"): PageRead => ({ title, url, text: `${label} body`, elements: els(count, label), more: 0 });

/**
 * One document of the fake tab. Times are virtual ms from the moment the document came up. `changesUntil`: the page keeps
 * changing (every 50 ms) until then — `Infinity` never stops. Reads before `drawnAt` give `half`, after it `whole`.
 */
interface Doc {
  readonly loadAt: number | "never";
  readonly changesUntil: number;
  readonly drawnAt: number;
  readonly half: PageRead;
  readonly whole: PageRead;
}

const pageStill = (seconds: string) => COPY.pageStillChanging.replace("{{seconds}}", seconds);

let home: string;
beforeEach(() => {
  home = makeTempDir("sponge-browser-ready-");
});
afterEach(() => cleanupDir(home));

interface Setup {
  /** The document `browser_open` brings up. */
  readonly opened: Doc;
  /** What the press does: the document it brings up and how long after the press (0 = at once), or nothing (same page). */
  readonly onPress?: { readonly doc: Doc; readonly afterMs: number; readonly sameDocumentMove?: false };
  /** The press changes the address inside the same document (history move) — reads after it give this page. */
  readonly sameDocumentMove?: PageRead;
  /** A press that changes the same page: reads after the press give this page. */
  readonly sameAfter?: PageRead;
  /** After the new document's load, it moves again to this one after `afterMs` (D4). */
  readonly thenMoves?: { readonly doc: Doc; readonly afterMs: number };
  readonly useTimer?: boolean;
}

function setup(spec: Setup) {
  let now = 0;
  let docStart = 0;
  let doc: Doc = spec.opened;
  let docIndex = 0;
  let loadEmitted = true;
  let pressed = false;
  let pendingMove: { doc: Doc; at: number } | undefined;
  let secondMove: { doc: Doc; afterMs: number } | undefined = spec.thenMoves;
  const worldDoc = new Map<number, number>();
  const watches = new Map<number, number>();
  const reads: Array<{ at: number; page: PageRead; replaceList: boolean }> = [];
  const waits: number[] = [];
  let cdpRef: FakeCdp | undefined;
  let nextWorld = 100;

  const sessionId = (): string => cdpRef!.sent.find((c) => c.method === "Fetch.enable")!.sessionId!;
  const lastChangeAt = (t: number): number => {
    const local = t - docStart;
    if (local >= doc.changesUntil) return docStart + doc.changesUntil;
    return docStart + Math.floor(local / 50) * 50;
  };
  const bringUp = (next: Doc): void => {
    doc = next;
    docIndex += 1;
    docStart = now;
    loadEmitted = false;
    cdpRef!.emit({ method: "Page.frameNavigated", params: { frame: { id: "F", url: next.whole.url } }, sessionId: sessionId() });
    maybeLoad();
  };
  const maybeLoad = (): void => {
    if (loadEmitted || doc.loadAt === "never" || now - docStart < doc.loadAt) return;
    loadEmitted = true;
    cdpRef!.emit({ method: "Page.loadEventFired", params: {}, sessionId: sessionId() });
    if (secondMove !== undefined && docIndex === 1) {
      pendingMove = { doc: secondMove.doc, at: now + secondMove.afterMs };
      secondMove = undefined;
    }
  };
  const advance = (ms: number): void => {
    const target = now + ms;
    // Step in 50 ms so loads and moves happen at their time.
    while (now < target) {
      now = Math.min(target, now + 50);
      if (pendingMove !== undefined && now >= pendingMove.at) {
        const next = pendingMove.doc;
        pendingMove = undefined;
        bringUp(next);
      }
      maybeLoad();
    }
  };
  const gone = (): never => {
    throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
  };
  const currentPage = (): PageRead => {
    if (spec.sameDocumentMove !== undefined && pressed && docIndex === 0) return spec.sameDocumentMove;
    if (spec.sameAfter !== undefined && pressed && docIndex === 0) return spec.sameAfter;
    return now - docStart >= doc.drawnAt ? doc.whole : doc.half;
  };

  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => {
    cdpRef = cdp;
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: doc.whole.url } } }));
    cdp.handlers.set("Page.createIsolatedWorld", async () => {
      nextWorld += 1;
      worldDoc.set(nextWorld, docIndex);
      return { executionContextId: nextWorld };
    });
    cdp.handlers.set("Page.navigate", async () => {
      // The opened document comes up as the navigation answers; its load comes at `loadAt`.
      docStart = now;
      loadEmitted = false;
      maybeLoad();
      return { frameId: "F" };
    });
    cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: currentPage().url, title: currentPage().title }] }));
    cdp.handlers.set("Runtime.evaluate", async (params) => {
      const expression = String(params["expression"]);
      const world = Number(params["contextId"]);
      if (worldDoc.get(world) !== docIndex) gone();
      if (expression.startsWith(WATCH_SCRIPT)) {
        watches.set(world, now);
        return { result: { value: { ok: true } } };
      }
      if (expression.startsWith(SETTLE_PROBE_SCRIPT)) {
        const start = watches.get(world);
        if (start === undefined) gone();
        const last = Math.max(start!, lastChangeAt(now));
        const answer = { sinceStartMs: now - start!, sinceLastMs: now - last, changes: last > start! ? 1 : 0 };
        if (expression.includes('"stop":true')) watches.delete(world);
        return { result: { value: answer } };
      }
      if (expression.startsWith(READ_SCRIPT)) {
        const current = currentPage();
        reads.push({ at: now - docStart, page: current, replaceList: expression.includes('"replaceList":true') });
        return { result: { value: current } };
      }
      if (expression.startsWith(FOCUS_SCRIPT)) return { result: { value: { ok: true } } };
      if (expression.startsWith(TARGET_SCRIPT)) return { result: { value: { ok: true, x: 10, y: 20, kind: "input:search" } } };
      return { result: {} };
    });
    const onPress = (): void => {
      pressed = true;
      if (spec.onPress === undefined) return;
      if (spec.onPress.afterMs === 0) bringUp(spec.onPress.doc);
      else pendingMove = { doc: spec.onPress.doc, at: now + spec.onPress.afterMs };
    };
    cdp.handlers.set("Input.dispatchMouseEvent", async (params) => {
      if (params["type"] === "mouseReleased") {
        onPress();
        await flush();
      }
      return {};
    });
    cdp.handlers.set("Input.dispatchKeyEvent", async (params) => {
      if (params["type"] === "keyUp") {
        onPress();
        await flush();
      }
      return {};
    });
  });

  // With `useTimer` the waits go through an awake timer whose arming and cancelling is recorded (risk 2②).
  const armed: Array<{ ms: number; state: "armed" | "fired" | "cancelled" }> = [];
  const timer: AwakeTimer = {
    awakeTimeout(ms, fire) {
      const entry = { ms, state: "armed" as "armed" | "fired" | "cancelled" };
      armed.push(entry);
      setImmediate(() => {
        if (entry.state !== "armed") return;
        // A load cap is left armed: it fires only if the test advances past it — here it never does.
        if (ms >= 15_000) return;
        entry.state = "fired";
        waits.push(ms);
        advance(ms);
        fire();
      });
      return () => {
        if (entry.state === "armed") entry.state = "cancelled";
      };
    },
  };

  const session: BrowserSiteGrant[] = [];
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
      ...(spec.useTimer === true
        ? { timer }
        : {
            wait: async (ms: number) => {
              waits.push(ms);
              if (ms >= 15_000) {
                // A load cap: let the navigation answer first, then let time pass only until the load comes.
                await flush();
                const end = now + ms;
                while (now < end && !loadEmitted) advance(50);
                await flush();
                return;
              }
              advance(ms);
              await flush();
            },
          }),
      now: () => new Date("2026-12-04T00:00:00Z"),
    }),
  );
  const listenerCount = (): number => (cdpRef as unknown as { listeners: Set<unknown> }).listeners.size;
  return {
    open: async () => String(await registry.executeTool("browser_open", { url: URL_P })),
    click: async () => String(await registry.executeTool("browser_click", { element: 1 })),
    submit: async () => String(await registry.executeTool("browser_type", { element: 1, text: "강남", submit: true })),
    reads,
    waits,
    armed,
    now: () => now,
    docStart: () => docStart,
    listenerCount,
    resetWaits: () => {
      waits.length = 0;
    },
  };
}

const quickDoc = (count: number, label: string, url = URL_P): Doc => ({
  loadAt: 0,
  changesUntil: 0,
  drawnAt: 0,
  half: page(count, label, url),
  whole: page(count, label, url),
});

describe("T-1881 새 화면은 load 뒤 잠잠해질 때 읽는다", () => {
  it("T-1881 C1 열기 — load 뒤 바뀌지 않는 화면은 0.5~0.7초 뒤 읽고, 고정 0.8초·상한 줄이 없다", async () => {
    const ctx = setup({ opened: { ...quickDoc(3, "a"), loadAt: 300 } });
    const out = await ctx.open();
    const read = ctx.reads.at(-1)!;
    expect(read.at - 300).toBeGreaterThanOrEqual(500);
    expect(read.at - 300).toBeLessThanOrEqual(700);
    expect(ctx.waits).not.toContain(800);
    expect(out).not.toContain(pageStill("5.0").slice(0, 30));
    expect(out).toContain("a1");
  });

  it("T-1881 C2 열기 — load 뒤 3.5초까지 그려지는 화면은 다 그려진 판을 읽는다 (CGV 재기 모양)", async () => {
    const ctx = setup({
      opened: { loadAt: 600, changesUntil: 3_500, drawnAt: 3_500, half: page(45, "half"), whole: page(161, "whole") },
    });
    const out = await ctx.open();
    const read = ctx.reads.at(-1)!;
    expect(read.page.elements).toHaveLength(161);
    expect(read.at).toBeGreaterThanOrEqual(4_000);
    expect(out).toContain("whole161");
    expect(out).not.toContain(COPY.pageStillChanging.split("{{seconds}}")[0]!);
  });

  it("T-1881 C3 누르기로 새 문서 — load 가 누르는 순간 이미 났으면 load 상한을 기다리지 않고 1초 안에 새 화면을 읽는다", async () => {
    const next = quickDoc(2, "next", "https://a.com/next");
    const ctx = setup({ opened: quickDoc(1, "a"), onPress: { doc: next, afterMs: 0 } });
    await ctx.open();
    ctx.resetWaits();
    const before = ctx.now();
    const out = await ctx.click();
    expect(ctx.now() - before).toBeLessThanOrEqual(1_000);
    expect(ctx.waits).not.toContain(15_000);
    expect(out.split("\n")[0]).toBe(COPY.clickedMoved.replace("{{n}}", "1"));
    expect(out).toContain("next1");
  });

  it("T-1881 C4 누르기로 새 문서 — load(1.0초) 뒤 2.2초까지 그려지는 화면은 다 그려진 판을 읽고, 읽기는 load 뒤에만", async () => {
    const next: Doc = {
      loadAt: 700,
      changesUntil: 1_900,
      drawnAt: 1_900,
      half: page(3, "loading", "https://a.com/next"),
      whole: page(40, "drawn", "https://a.com/next"),
    };
    const ctx = setup({ opened: quickDoc(1, "a"), onPress: { doc: next, afterMs: 300 } });
    await ctx.open();
    const out = await ctx.click();
    const newReads = ctx.reads.filter((r) => r.page.url === "https://a.com/next");
    expect(newReads.length).toBeGreaterThan(0);
    for (const r of newReads) expect(r.at).toBeGreaterThanOrEqual(700);
    expect(newReads.at(-1)!.at).toBeGreaterThanOrEqual(1_900 + 500);
    expect(out).toContain("drawn40");
    expect(out).not.toContain("loading1");
  });

  it("T-1881 C5 열기 — 5초까지 계속 바뀌면 상한에서 읽고, load 뒤 기다린 초를 끝 줄에 밝힌다", async () => {
    const ctx = setup({
      opened: { loadAt: 1_000, changesUntil: Infinity, drawnAt: 0, half: page(5, "busy"), whole: page(5, "busy") },
    });
    const out = await ctx.open();
    const lines = out.split("\n");
    expect(lines.at(-1)).toBe(pageStill("5.0"));
    expect(lines.filter((l) => l === pageStill("5.0"))).toHaveLength(1);
    expect(ctx.reads.at(-1)!.at - 1_000).toBeGreaterThanOrEqual(5_000);
    expect(out).not.toContain("after the click");
  });

  it("T-1881 C6 제출(Enter)로 새 문서 — 누르기와 같은 시간 범위(load 뒤 0.5~0.7초)에 읽는다", async () => {
    const next: Doc = { ...quickDoc(4, "result", "https://a.com/search"), loadAt: 200 };
    const ctx = setup({ opened: quickDoc(1, "a"), onPress: { doc: next, afterMs: 0 } });
    await ctx.open();
    const out = await ctx.submit();
    const read = ctx.reads.at(-1)!;
    expect(read.page.url).toBe("https://a.com/search");
    expect(read.at - 200).toBeGreaterThanOrEqual(500);
    expect(read.at - 200).toBeLessThanOrEqual(700);
    expect(out.split("\n")[0]).toBe(COPY.submittedMoved.replace("{{n}}", "1"));
  });

  it("T-1881 C7 같은 화면 누르기 — 바뀐 것만 담고, load 감시·타이머가 남지 않는다", async () => {
    const ctx = setup({ opened: quickDoc(1, "a"), sameAfter: page(2, "a"), useTimer: true });
    await ctx.open();
    const listeners = ctx.listenerCount();
    const out = await ctx.click();
    expect(out.split("\n")[0]).toBe(COPY.clickedSame.replace("{{n}}", "1").replace("{{title}}", "A").replace("{{url}}", URL_P));
    expect(out).toContain("a2");
    expect(ctx.listenerCount()).toBe(listeners);
    expect(ctx.armed.filter((a) => a.state === "armed")).toEqual([]);
    expect(ctx.armed.some((a) => a.ms >= 15_000 && a.state === "fired")).toBe(false);
  });

  it("T-1881 C7b 열기·새 문서 누르기 뒤에도 load 상한 타이머·구독이 남지 않는다", async () => {
    const next = quickDoc(2, "next", "https://a.com/next");
    const ctx = setup({ opened: quickDoc(1, "a"), onPress: { doc: next, afterMs: 0 }, useTimer: true });
    await ctx.open();
    expect(ctx.armed.filter((a) => a.state === "armed")).toEqual([]);
    const listeners = ctx.listenerCount();
    await ctx.click();
    expect(ctx.listenerCount()).toBe(listeners);
    expect(ctx.armed.filter((a) => a.state === "armed")).toEqual([]);
  });

  it("T-1881 C8 같은 문서 안 주소 이동 — 이동 결과지만 잠잠 대기를 더하지 않는다", async () => {
    const ctx = setup({ opened: quickDoc(1, "a"), sameDocumentMove: page(1, "b", "https://a.com/other", "Other") });
    await ctx.open();
    ctx.resetWaits();
    const out = await ctx.click();
    expect(out.split("\n")[0]).toBe(COPY.clickedMoved.replace("{{n}}", "1"));
    // The press's own quiet wait only: 0.5 s of quiet seen at the 5th or 6th 100 ms question, no load cap.
    expect(ctx.waits.every((w) => w === 100)).toBe(true);
    expect(ctx.waits.length).toBeLessThanOrEqual(6);
  });

  it("T-1881 C9 옮긴 화면이 5초까지 계속 바뀌면 끝 줄에 화면 상한 문장 — 누르기 상한 문장은 없다", async () => {
    const next: Doc = { loadAt: 400, changesUntil: Infinity, drawnAt: 0, half: page(2, "busy", "https://a.com/n"), whole: page(2, "busy", "https://a.com/n") };
    const ctx = setup({ opened: quickDoc(1, "a"), onPress: { doc: next, afterMs: 0 } });
    await ctx.open();
    const out = await ctx.click();
    expect(out.split("\n").at(-1)).toBe(pageStill("5.0"));
    expect(out).not.toContain("after the click");
  });

  it("T-1881 C10 잠잠 대기 중 문서가 또 바뀌면 다시 기다리지 않고 그 문서를 한 번 읽는다 (D4)", async () => {
    const mid: Doc = { loadAt: 100, changesUntil: Infinity, drawnAt: 0, half: page(2, "mid", "https://a.com/mid"), whole: page(2, "mid", "https://a.com/mid") };
    const last = quickDoc(3, "last", "https://a.com/last");
    const ctx = setup({ opened: quickDoc(1, "a"), onPress: { doc: mid, afterMs: 0 }, thenMoves: { doc: last, afterMs: 1_000 } });
    await ctx.open();
    const pressAt = ctx.now();
    const out = await ctx.click();
    const lastReads = ctx.reads.filter((r) => r.page.url === "https://a.com/last");
    expect(lastReads).toHaveLength(1);
    expect(out).toContain("last1");
    expect(ctx.now() - pressAt).toBeLessThanOrEqual(100 + 5_000 + 200);
  });

  it("T-1881 C11 browser_open 도구 설명이 잠잠해질 때까지 기다린다고 말한다", () => {
    expect(MODEL_COPY.tools.browser_open).toContain("waits until the page stops changing");
  });
});
