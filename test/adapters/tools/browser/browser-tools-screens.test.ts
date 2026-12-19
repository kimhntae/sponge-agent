/**
 * 여러 화면을 한 번에 찍기 — `browser_screenshot` 의 `screens` (T-1979, design 20261213_t1979-screenshot-screens §5 S1~S16·F1~F3).
 * 스크롤 위치를 기억하는 가짜 페이지로 걷기·멈춤·대기·실패·중단·남기기를 본다. 실제 Chrome 의 lazy 이미지는 TC-BROWSER-01.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { READ_SCRIPT, SCREEN_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import type { BrowserSiteGrant } from "../../../../src/contracts/security/browser-grants.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { CdpError } from "../../../../src/platform/browser/cdp.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { FakeCdp, fakeFleetDeps, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");
const URL_ = "https://a.com/";

/** A PNG header with the given pixel size, then a mark that tells one capture from another. */
function pngOf(width: number, height: number, mark: number): Buffer {
  const head = Buffer.alloc(34);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  head.writeUInt8(mark, 33);
  return head;
}

/** The scrolling page the fake Chrome shows, and what was asked of it. */
class FakePage {
  y = 0;
  width = 1000;
  view = 1000;
  page = 5000;
  stuck = false;
  bars: (y: number) => { top: number; bottom: number } = () => ({ top: 0, bottom: 0 });
  /** Images still loading, by how many times this position has been measured without moving. */
  pending: (asks: number) => number = () => 0;
  /** Replaces the answer of the n-th measure (1-based) — a wrong shape or a throw. */
  measure: (n: number) => unknown = () => undefined;
  /** Runs before the n-th real PNG / reduced JPEG capture. */
  onPng: (n: number) => void = () => undefined;
  onJpeg: (n: number) => void = () => undefined;

  asks = 0;
  measures = 0;
  pngAt: number[] = [];
  jpegs = 0;
  tiny = 0;
  scrolls = 0;
  /** Everything that happened, in order. */
  log: string[] = [];

  get max(): number {
    return Math.max(0, this.page - this.view);
  }

  evaluate(expression: string): unknown {
    const arg = JSON.parse(expression.slice(SCREEN_SCRIPT.length + 1, -1)) as { to?: number };
    this.measures += 1;
    if (arg.to !== undefined) {
      this.scrolls += 1;
      this.log.push(`to:${String(arg.to)}`);
      if (!this.stuck) this.y = Math.min(this.max, Math.max(0, arg.to));
      this.asks = 0;
    } else {
      this.asks += 1;
      this.log.push("ask");
    }
    const replaced = this.measure(this.measures);
    if (replaced !== undefined) return replaced;
    return { y: this.y, max: this.max, view: this.view, page: this.page, ...this.bars(this.y), pending: arg.to === undefined ? this.pending(this.asks) : 0 };
  }

  capture(params: Record<string, unknown>): string {
    const clip = params["clip"] as { width: number; height: number } | undefined;
    if (clip?.width === 8 && clip.height === 8) {
      expect(params).toMatchObject({ format: "jpeg", quality: 10 });
      this.tiny += 1;
      this.log.push("tiny");
      return Buffer.from("tiny").toString("base64");
    }
    if (params["format"] === "png") {
      this.log.push("png");
      this.onPng(this.pngAt.length + 1);
      this.pngAt.push(this.y);
      return pngOf(this.width, this.view, this.pngAt.length).toString("base64");
    }
    this.log.push("jpeg");
    this.onJpeg(this.jpegs + 1);
    this.jpegs += 1;
    return Buffer.from(`jpeg-${String(this.jpegs)}`).toString("base64");
  }
}

function answer(cdp: FakeCdp, page: FakePage) {
  let world = 100;
  cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url: URL_ } } }));
  cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
  cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
  cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url: URL_, title: "A" }] }));
  cdp.handlers.set("Page.getLayoutMetrics", async () => ({
    cssVisualViewport: { pageX: 0, pageY: page.y, clientWidth: page.width, clientHeight: page.view },
  }));
  cdp.handlers.set("Page.captureScreenshot", async (params) => ({ data: page.capture(params) }));
  cdp.handlers.set("Runtime.evaluate", async (params) => {
    const expression = String(params["expression"]);
    const settle = quietSettleAnswer(expression);
    if (settle !== undefined) return settle;
    if (expression.startsWith(READ_SCRIPT)) {
      return { result: { value: { title: "A", url: URL_, text: "page text", elements: [{ n: 1, kind: "link", label: "x" }], more: 0 } } };
    }
    if (expression.startsWith(SCREEN_SCRIPT)) return { result: { value: page.evaluate(expression) } };
    return { result: {} };
  });
}

let root: string;
let home: string;
let steps: string;
beforeEach(() => {
  root = makeTempDir("sponge-browser-screens-");
  home = path.join(root, "home");
  steps = path.join(root, "state", "browser-steps");
  fs.mkdirSync(home, { recursive: true });
});
afterEach(() => cleanupDir(root));

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((d) => d.isFile())
    .map((d) => path.join(d.parentPath, d.name))
    .sort();
}

async function setup(prepare: (page: FakePage) => void = () => undefined, over: { onWait?: () => void; window?: "logged-in" } = {}) {
  const page = new FakePage();
  prepare(page);
  const logger = new InMemoryStructuredLogger();
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => answer(cdp, page));
  const asked: unknown[] = [];
  const waits: number[] = [];
  let opened = false;
  const grant: BrowserSiteGrant = { site: "a.com", domain: false, window: "logged-in" };
  const registry = toolRegistryForTest(
    createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: over.window ? [grant] : [] }), add: () => ({ ok: true }) },
      sessionKey: KEY,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async (request) => {
        asked.push(request);
        return "once" as never;
      },
      homeDir: home,
      stepsDir: () => steps,
      resolveHost: async () => ["93.184.216.34"],
      wait: async (ms) => {
        waits.push(ms);
        page.log.push("wait");
        if (opened) over.onWait?.();
      },
      now: () => new Date("2026-12-13T05:00:00.123Z"),
      logger,
    }),
  );
  await registry.executeTool("browser_open", { url: URL_, ...(over.window ? { window: over.window } : {}) });
  const cdp = fake.launched[0]!.cdp;
  opened = true;
  asked.length = 0;
  waits.length = 0;
  page.log.length = 0;
  const from = cdp.sent.length;
  const shoot = (input: Record<string, unknown>, signal?: AbortSignal) => registry.executeTool("browser_screenshot", input, signal);
  return { page, registry, logger, asked, waits, shoot, sent: () => cdp.sent.slice(from) };
}

function pictures(result: unknown): { text: string; data: string[]; result: PictureToolResult } {
  expect(result).toBeInstanceOf(PictureToolResult);
  const shown = result as PictureToolResult;
  return { text: shown.text, data: shown.pictures.map((p) => Buffer.from(p.data, "base64").toString()), result: shown };
}

const jpegs = (count: number) => Array.from({ length: count }, (_, i) => `jpeg-${String(i + 1)}`);
const head = (count: number, asked: number, from: number, to: number, height: number) =>
  fillTemplate(COPY.screens, { count, asked, from, to, height });
const more = (y: number) => fillTemplate(COPY.screensMore, { y });

describe("browser_screenshot — screens (T-1979)", () => {
  it("S1 생략과 1 은 같고, 화면을 재거나 옮기지 않는다", async () => {
    const seen = [];
    for (const input of [{}, { screens: 1 }]) {
      const { page, shoot, sent, waits } = await setup();
      const { text, data } = pictures(await shoot(input));
      expect(text).toBe(COPY.screenshotShown);
      expect(data).toEqual(jpegs(1));
      expect(page.log).toEqual(["png", "jpeg"]);
      expect(page.measures).toBe(0);
      seen.push({ methods: sent().map((c) => [c.method, c.params]), waits: [...waits] });
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0]!.methods.map(([m]) => m)).toEqual(["Page.captureScreenshot", "Page.getLayoutMetrics", "Page.captureScreenshot"]);
  });

  it("S2·S4·S5 세 장을 위에서 아래로 찍고, 다음 호출은 못 본 첫 화면에서 잇는다", async () => {
    const { page, shoot } = await setup();
    const one = pictures(await shoot({ screens: 3 }));
    expect(page.pngAt).toEqual([0, 900, 1800]);
    expect(one.data).toEqual(jpegs(3));
    expect(one.text).toBe([head(3, 3, 0, 2800, 5000), more(2700)].join("\n"));
    expect(page.y).toBe(2700);
    await shoot({ screens: 2 });
    expect(page.pngAt).toEqual([0, 900, 1800, 2700, 3600]);
  });

  it("S3 내려간 뒤 나타난 위 막대가 가린 띠만큼 한 번 올라가 찍는다", async () => {
    const { page, shoot } = await setup((p) => {
      p.bars = (y) => ({ top: y > 300 ? 150 : 0, bottom: 0 });
    });
    await shoot({ screens: 2 });
    expect(page.pngAt).toEqual([0, 850]);
    expect(page.log.filter((e) => e.startsWith("to:")).slice(0, 2)).toEqual(["to:900", "to:850"]);
  });

  it("S6 바닥에 닿으면 멈추고 남은 것이 없다고 말한다 — 바닥에서 다시 부르면 한 장", async () => {
    const { page, shoot } = await setup((p) => {
      p.page = 2500;
    });
    const { text } = pictures(await shoot({ screens: 12 }));
    expect(page.pngAt).toEqual([0, 900, 1500]);
    expect(text).toBe([head(3, 12, 0, 2500, 2500), COPY.screensBottom].join("\n"));
    const again = pictures(await shoot({ screens: 12 }));
    expect(again.data).toHaveLength(1);
    expect(again.text).toBe([head(1, 12, 1500, 2500, 2500), COPY.screensBottom].join("\n"));
  });

  it("S7 스크롤이 먹지 않는 페이지면 같은 화면을 두 번 주지 않고 이유를 말한다", async () => {
    const { shoot } = await setup((p) => {
      p.stuck = true;
    });
    const { text, data } = pictures(await shoot({ screens: 5 }));
    expect(data).toHaveLength(1);
    expect(text).toBe([head(1, 5, 0, 1000, 5000), COPY.screensStuck].join("\n"));
  });

  it("S8 그림 토큰 상한에 닿으면 멈춘다 — 1280×1280 은 11장, 1280×800 은 12장 다", async () => {
    const square = await setup((p) => {
      Object.assign(p, { width: 1280, view: 1280, page: 40_000 });
    });
    const { text, data } = pictures(await square.shoot({ screens: 12 }));
    expect(data).toEqual(jpegs(11));
    expect(square.page.pngAt).toHaveLength(11);
    expect(square.page.jpegs).toBe(11);
    expect(text).toContain(COPY.screensBudget);
    expect(text).toContain(more(square.page.y));
    expect(square.page.y).toBe(1152 * 11);

    const wide = await setup((p) => {
      Object.assign(p, { width: 1280, view: 800, page: 40_000 });
    });
    expect(pictures(await wide.shoot({ screens: 12 })).data).toEqual(jpegs(12));
  });

  it("S9 끝나지 않는 이미지는 화면당 2초·호출당 10초까지만 기다리고 화면 번호를 말한다", async () => {
    const { page, shoot, waits } = await setup((p) => {
      p.page = 40_000;
      p.pending = () => 1;
    });
    const { text, data } = pictures(await shoot({ screens: 12 }));
    expect(data).toHaveLength(12);
    expect(new Set(waits)).toEqual(new Set([100]));
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(10_000);
    const perScreen = page.log.join(" ").split("png").map((part) => part.split("wait").length - 1);
    expect(Math.max(...perScreen)).toBe(20);
    expect(text).toContain(fillTemplate(COPY.screensLoading, { screens: jpegs(12).map((_, i) => i + 1).join(", ") }));
  });

  it("S10 늦게 주소가 채워지는 이미지도 기다린다 — 물을 때마다 먼저 그리게 한다", async () => {
    const { page, shoot } = await setup((p) => {
      p.pending = (asks) => (p.y === 900 && asks === 2 ? 1 : 0);
    });
    const { text } = pictures(await shoot({ screens: 2 }));
    const second = page.log.slice(page.log.indexOf("to:900"), page.log.lastIndexOf("png") + 1);
    expect(second).toEqual(["to:900", "tiny", "ask", "wait", "tiny", "ask", "wait", "tiny", "ask", "png"]);
    expect(text).not.toContain("had not finished loading");
  });

  it("S11 둘째 화면을 재지 못하면 첫 장과 이유를 준다 — 첫 화면부터면 실패", async () => {
    const first = (page: FakePage) => page.pngAt.length === 0;
    const broken: Array<[string, () => unknown]> = [
      ["모양이 틀림", () => ({ y: "900" })],
      ["던짐", () => { throw new CdpError("protocol", "Runtime.evaluate", "gone"); }],
    ];
    for (const [name, bad] of broken) {
      const { shoot } = await setup((p) => {
        p.measure = () => (first(p) ? undefined : bad());
      });
      const { text, data } = pictures(await shoot({ screens: 3 }));
      expect(data, name).toEqual(jpegs(1));
      expect(text, name).toContain(head(1, 3, 0, 1000, 5000));
      expect(text, name).toContain("Screen 2 could not be shown");

      const early = await setup((p) => {
        p.measure = bad;
      });
      await expect(early.shoot({ screens: 3 }), name).rejects.toThrow();
      expect(early.page.pngAt).toHaveLength(0);
    }
  });

  it("S12 셋째 화면의 캡처가 실패하면 두 장과 이유를 준다 — 첫 화면이면 한 장 찍기와 같은 실패", async () => {
    const fail = () => {
      throw new CdpError("protocol", "Page.captureScreenshot", "boom");
    };
    for (const hook of ["onPng", "onJpeg"] as const) {
      const { page, shoot } = await setup((p) => {
        p[hook] = (n) => (n === 3 ? fail() : undefined);
      });
      const { text, data } = pictures(await shoot({ screens: 5 }));
      expect(data, hook).toEqual(jpegs(2));
      expect(text, hook).toContain(head(2, 5, 0, 1900, 5000));
      expect(text, hook).toMatch(/Screen 3 could not be shown \(.*boom.*\)/);
      expect(text, hook).toContain(more(1800));
      expect(page.y, hook).toBe(1800);
    }
    const outcome = async (hook: "onPng" | "onJpeg", input: Record<string, unknown>) => {
      const { shoot } = await setup((p) => {
        p[hook] = fail;
      });
      return shoot(input).then(
        (value) => ({ value }),
        (error: Error) => ({ error: error.message }),
      );
    };
    for (const hook of ["onPng", "onJpeg"] as const) {
      expect(await outcome(hook, { screens: 3 }), hook).toEqual(await outcome(hook, {}));
    }
  });

  it("S13 찍는 중에 중단되면 새 캡처·스크롤 없이 앞서 찍은 장과 이유를 준다", async () => {
    const stop = new AbortController();
    const { page, shoot } = await setup((p) => {
      p.onPng = (n) => (n === 2 ? stop.abort() : undefined);
    });
    const { text, data } = pictures(await shoot({ screens: 5 }, stop.signal));
    expect(data).toEqual(jpegs(1));
    expect(page.log.at(-1)).toBe("png");
    expect(text).toContain(fillTemplate(COPY.screensAborted, { n: 2 }));
    expect(text).toContain(more(900));
    expect(page.y).toBe(900);
  });

  it("S14 기다리는 중에 중단되면 거기서 멈추고, 이미 중단된 호출은 찍지 않는다", async () => {
    const stop = new AbortController();
    const { page, shoot } = await setup(undefined, { onWait: () => stop.abort() });
    const { text, data } = pictures(await shoot({ screens: 5 }, stop.signal));
    expect(data).toEqual(jpegs(1));
    expect(page.log.at(-1)).toBe("wait");
    expect(text).toContain(fillTemplate(COPY.screensAborted, { n: 2 }));

    const early = await setup();
    await expect(early.shoot({ screens: 5 }, AbortSignal.abort())).rejects.toThrow();
    expect(early.page.log).toEqual([]);
  });

  it("S15 그림을 못 받는 모델의 대신 글은 browser_read 하나와 같고, 부르기 전에는 읽지 않는다", async () => {
    const { registry, shoot, sent } = await setup();
    const { result } = pictures(await shoot({ screens: 3 }));
    const reads = () => sent().filter((c) => String(c.params["expression"]).startsWith(READ_SCRIPT)).length;
    expect(reads()).toBe(0);
    const instead = await result.textInstead!();
    expect(instead).toEqual(await registry.executeTool("browser_read", {}));
  });

  it("R-13 S16 결과 글에 그림 데이터가 들어 있지 않다", async () => {
    const { shoot } = await setup((p) => {
      p.onJpeg = (n) => {
        if (n === 3) throw new CdpError("protocol", "Page.captureScreenshot", "boom");
      };
    });
    const { text, result } = pictures(await shoot({ screens: 5, keep: true }));
    for (const picture of result.pictures) expect(text).not.toContain(picture.data);
  });
});

describe("browser_screenshot — screens 의 저장 (T-1979)", () => {
  it("F1 keep 이면 같은 ms 에도 화면마다 PNG 하나, 글의 경로는 모두 있는 파일이다", async () => {
    const { shoot } = await setup();
    const { text } = pictures(await shoot({ screens: 3, keep: true }));
    const files = filesUnder(home);
    expect(files).toHaveLength(3);
    expect(files.map((f) => fs.readFileSync(f)[33])).toEqual([1, 2, 3]);
    expect(text).toContain(fillTemplate(COPY.screensKept, { paths: files.join(", ") }));
  });

  it("F2 중간에 실패해도 글의 경로 집합은 디스크의 파일 집합과 같다", async () => {
    for (const [hook, kept] of [["onPng", 2], ["onJpeg", 3]] as const) {
      fs.rmSync(path.join(home, "browser"), { recursive: true, force: true });
      const { shoot } = await setup((p) => {
        p[hook] = (n) => {
          if (n === 3) throw new CdpError("protocol", "Page.captureScreenshot", "boom");
        };
      });
      const { text } = pictures(await shoot({ screens: 5, keep: true }));
      const files = filesUnder(home);
      expect(files, hook).toHaveLength(kept);
      expect(text.split("\n").at(-1), hook).toBe(fillTemplate(COPY.screensKept, { paths: files.join(", ") }));
    }
  });

  it("F3 단계 로그를 못 써도 그림과 글은 그대로이고 실패가 기록된다", async () => {
    fs.mkdirSync(path.dirname(steps), { recursive: true });
    fs.writeFileSync(steps, "not a folder");
    const { shoot, logger } = await setup();
    const { text, data } = pictures(await shoot({ screens: 3 }));
    expect(data).toEqual(jpegs(3));
    expect(text).toBe([head(3, 3, 0, 2800, 5000), more(2700)].join("\n"));
    expect(logger.snapshot().filter((e) => e.event === "browser.screenshot.step_log_failed")).toHaveLength(3);
  });

  it("PM-27 X2 여러 화면의 단계 로그는 그 프로젝트의 stepsDir 에만 쓴다", async () => {
    const { shoot } = await setup();
    const { text } = pictures(await shoot({ screens: 3 }));
    const logged = filesUnder(steps);
    expect(logged).toHaveLength(3);
    expect(logged.map((f) => fs.readFileSync(f, "utf8")).sort()).toEqual(jpegs(3));
    expect(filesUnder(home)).toEqual([]);
    expect(text).not.toContain("browser-steps");
    expect(text).not.toContain(root);
  });
});

describe("browser_screenshot — screens 의 승인 (T-1979)", () => {
  it("PM-29 X3 로그인한 창에서 여러 화면 찍기는 묻지 않는다", async () => {
    const { shoot, asked, sent } = await setup(undefined, { window: "logged-in" });
    expect(pictures(await shoot({ screens: 3 })).data).toHaveLength(3);
    expect(asked).toEqual([]);
    expect(sent().filter((c) => c.method.startsWith("Input."))).toEqual([]);
  });
});
