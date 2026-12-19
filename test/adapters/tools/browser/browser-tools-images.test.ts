/**
 * `browser_screenshot` 의 `images` (T-1987, design 20261213_t1987-image-sheets §5 T1~T18, spec PM-26·27·29·30).
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { IMAGES_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { CdpError, type CdpSendOptions } from "../../../../src/platform/browser/cdp.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { fakeFleetDeps } from "../../../helpers/fake-browser.js";
import { FakeBoxModel, FakeImagePage, type Captured, type FakeImageInput } from "../../../helpers/fake-image-page.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");
const URL_ = "https://a.com/";
let root: string;
beforeEach(() => {
  root = makeTempDir("sponge-browser-images-");
});
afterEach(() => cleanupDir(root));

const filesUnder = (dir: string): string[] =>
  fs.existsSync(dir)
    ? (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((d) => d.isFile()).map((d) => path.join(d.parentPath, d.name)).sort()
    : [];

async function setup(images: FakeImageInput[], over: { height?: number; window?: "logged-in"; open?: false; trust?: "deferred-owner" } = {}) {
  const page = new FakeImagePage(images, over.height);
  const logger = new InMemoryStructuredLogger();
  const fake = fakeFleetDeps({ spacingMs: 0, logger }, (cdp) => page.wire(cdp, URL_));
  const asked: unknown[] = [];
  const grant = { site: "a.com", domain: false, window: over.window ?? "anonymous" } as const;
  let clock = Date.parse("2026-12-13T05:00:00.123Z");
  const registry = toolRegistryForTest(
    createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(logger),
      grants: { view: () => ({ session: [], persistent: [grant] }), add: () => ({ ok: true }) },
      sessionKey: KEY,
      getTrust: () => ({ reach: "owner-only", trust: over.trust ?? "live-owner" }),
      channelType: () => "cli",
      requestApproval: async (request) => {
        asked.push(request);
        return "once" as never;
      },
      homeDir: path.join(root, "home"),
      stepsDir: () => path.join(root, "steps"),
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
      now: () => new Date((clock += 1)),
      logger,
    }),
  );
  if (over.open !== false) await registry.executeTool("browser_open", { url: URL_, ...(over.window ? { window: over.window } : {}) });
  const cdp = fake.launched[0]?.cdp;
  const from = cdp?.sent.length ?? 0;
  const look = (input: Record<string, unknown>, signal?: AbortSignal) => registry.executeTool("browser_screenshot", input, signal);
  return { page, logger, asked, look, registry, fake, cdp, sent: () => cdp?.sent.slice(from) ?? [] };
}
type Cell = Captured & { label: string };
function shown(result: unknown) {
  expect(result).toBeInstanceOf(PictureToolResult);
  const { text, pictures } = result as PictureToolResult;
  return { text, result: result as PictureToolResult, data: pictures.map((p) => JSON.parse(Buffer.from(p.data, "base64").toString()) as unknown) };
}
const missedLine = (reason: keyof typeof COPY.imagesMissed, count: number, labels: string) => fillTemplate(COPY.imagesMissed[reason], { count, labels });

describe("browser_screenshot — images (T-1987)", () => {
  it("T1 images 가 없으면 이미지 스크립트도 빈 탭도 쓰지 않는다", async () => {
    const { look, sent } = await setup([{ top: 100 }], { height: 4_000 });
    for (const input of [{}, { screens: 3 }, { keep: true }]) await look(input);
    expect(sent().some((c) => String(c.params["expression"]).startsWith(IMAGES_SCRIPT))).toBe(false);
    expect(sent().some((c) => c.method === "Target.createTarget")).toBe(false);
  });

  it("T2·T3 screens 2 이상과 함께면 아무것도 하지 않고 말하고, 1 은 받는다", async () => {
    const { look, sent } = await setup([{ top: 100 }]);
    expect(await look({ images: ["all"], screens: 2 })).toBe(COPY.imagesOrScreens);
    expect(COPY.imagesOrScreens).toMatch(/images.*screens/);
    expect(sent()).toEqual([]);
    expect(shown(await look({ images: ["all"], screens: 1 })).data).toHaveLength(1);
  });

  it("모르는 값·혼자 써야 하는 값은 그 값을 말하고 아무것도 하지 않는다", async () => {
    const { look, sent } = await setup([{ top: 100 }]);
    expect(await look({ images: ["13", "abc"] })).toBe(fillTemplate(COPY.imagesUnknownValue, { values: '"abc"' }));
    expect(await look({ images: ["all", "2"] })).toBe(COPY.imagesNotAlone);
    expect(sent()).toEqual([]);
  });

  it("T4·T18 모음에서 본 번호가 같은 이미지의 그 조각을 크게 준다 — 글의 순서는 그림의 순서다", async () => {
    const { look } = await setup([{ top: 100 }, { top: 900, height: 2_100 }, { top: 3_200 }]);
    const sheets = shown(await look({ images: ["all"] }));
    expect(sheets.text).toContain(fillTemplate(COPY.imageSheets, { count: 1 }));
    const cells = sheets.data[0] as Cell[];
    expect(cells.map((c) => c.label)).toEqual(["1", "2.1", "2.2", "2.3", "3"]);
    const two = cells.find((c) => c.label === "2.2")!;
    const picked = shown(await look({ images: ["3", "2.2"] }));
    expect(picked.text).toBe(fillTemplate(COPY.imagesPicked, { labels: "3, 2.2" }));
    const [first, second] = picked.data as Captured[];
    expect(first!.image).toBe(2);
    expect(second).toMatchObject({ image: two.image, from: two.from - 40, to: two.to + 40 });
    expect(second!.pixels[0]).toBeGreaterThan(two.pixels[0]);
  });

  it("T5 없는 번호·없는 조각은 말하고 나머지는 준다", async () => {
    const { look } = await setup([{ top: 100, height: 2_100 }]);
    await look({ images: ["all"] });
    const one = shown(await look({ images: ["1.1", "99"] }));
    expect(one.data).toHaveLength(1);
    expect(one.text).toContain(missedLine("unknown", 1, "99"));
    expect(await look({ images: ["1.9"] })).toBe([COPY.imagesPickedNone, missedLine("unknown", 1, "1.9")].join("\n"));
  });

  it("T6 못 보인 이미지는 이유마다 수와 번호가 글에 있다", async () => {
    const fold = new FakeBoxModel(0, 400, 9_000, "hidden");
    const { page, look } = await setup([{ top: 0, height: 300 }, { top: 2_000, box: fold }, { top: 2_900, box: fold }, { top: 1_000, never: true }, { top: 1_800 }, { top: 2_600 }, { top: 3_400 }]);
    const sheets = shown(await look({ images: ["all"] })).text;
    expect(sheets).toContain(missedLine("hidden", 2, "2, 3"));
    expect(sheets).toContain("press it and ask");
    expect(sheets).toContain(missedLine("loading", 1, "4"));
    page.images[4]!.src = "https://cdn.a.com/new.webp";
    page.onShot = () => {
      page.images[5]!.top += 5;
    };
    const text = String((await look({ images: ["2", "4", "5", "6", "42"] })) as string);
    for (const line of [missedLine("hidden", 1, "2"), missedLine("loading", 1, "4"), missedLine("changed", 1, "5"), missedLine("moving", 1, "6"), missedLine("unknown", 1, "42")]) {
      expect(text).toContain(line);
    }
    page.onShot = () => undefined;
    page.covers = [{ top: 0, bottom: 900, position: "fixed" }];
    const covered = String(await look({ images: ["7"] }));
    expect(covered).toContain(missedLine("covered", 1, "7"));
    expect(covered).not.toContain("folded");
  });

  it("T7 160조각이 넘으면 여덟 장에서 멈추고, 말한 값으로 이으면 거기서 잇는다", async () => {
    const { look } = await setup([{ top: 100, height: 750 * 159 }, { top: 119_500, height: 2_100 }]);
    const first = shown(await look({ images: ["all"] }));
    expect(first.data, first.text).toHaveLength(8);
    expect((first.data as Cell[][]).flat()).toHaveLength(160);
    expect(first.text).toContain(fillTemplate(COPY.imagesMore, { next: "2.2-" }));
    const rest = shown(await look({ images: ["2.2-"] }));
    expect((rest.data as Cell[][]).flat().map((c) => c.label)).toEqual(["2.2", "2.3"]);
    expect(rest.text).not.toContain("go on with images");
  });

  it("T8 작은 것·자리 없는 것의 수와 screens 안내가 있고, 큰 이미지가 없으면 그림도 없다", async () => {
    const small = Array.from({ length: 5 }, (_, i) => ({ top: i * 60, width: 50, height: 50 }));
    const { look } = await setup([...small, { top: 400, width: 0, height: 0 }, { top: 400, width: 0, height: 0 }]);
    expect(await look({ images: ["all"] })).toBe(
      [COPY.imageSheetsEmpty, fillTemplate(COPY.imagesNoRoom, { count: 2 }), fillTemplate(COPY.imagesSmall, { count: 5, width: 300, height: 150 }), COPY.imagesOnly].join("\n"),
    );
    expect(shown(await (await setup([{ top: 100 }])).look({ images: ["all"] })).text).toContain(COPY.imagesOnly);
    expect(COPY.imagesOnly).toContain("screens");
  });

  it("T9 모음을 못 그리면 이유와 번호를 글로 주고 그 번호는 쓸 수 있다", async () => {
    const { page, look } = await setup([{ top: 100 }, { top: 900, height: 2_100 }]);
    page.blankFails = true;
    const text = String(await look({ images: ["all"] }));
    expect(text).toContain("no drawing");
    expect(text).toContain("1 (800×600, parts: 1), 2 (800×2100, parts: 3)");
    expect(shown(await look({ images: ["1"] })).data).toMatchObject([{ image: 0 }]);
  });

  it("T10 그림을 못 받는 모델에게는 읽기와 같은 글과 그 한계를 준다", async () => {
    const { look, registry } = await setup([{ top: 100 }]);
    const { result } = shown(await look({ images: ["all"] }));
    expect(await result.textInstead?.()).toBe([COPY.imagesAsText, String(await registry.executeTool("browser_read", {}))].join("\n\n"));
  });

  it("T11 새 문서이거나 모음을 청한 적이 없으면 찍지 않고 모음부터 청하라고 한다", async () => {
    const { page, look, cdp } = await setup([{ top: 100 }]);
    expect(await look({ images: ["1"] })).toBe(COPY.imagesNone);
    await look({ images: ["all"] });
    const before = page.shots;
    page.navigate(cdp!, cdp!.sent.find((c) => c.method === "Page.navigate")!.sessionId!);
    expect(await look({ images: ["1"] })).toBe(COPY.imagesNone);
    expect(await look({ images: ["1-"] })).toBe(COPY.imagesNone);
    expect(page.shots).toBe(before);
  });

  it("PM-27 T12 결과와 로그에 이미지의 주소·토큰·바이트·단계 로그 자리가 없다", async () => {
    const { page, look, logger } = await setup([{ top: 100, src: "https://cdn.a.com/1.webp?token=secret" }, { top: 900, src: "https://cdn.a.com/2.webp?token=secret", never: true }]);
    const texts = [shown(await look({ images: ["all"] })).text, shown(await look({ images: ["1", "2"] })).text];
    page.blankFails = true;
    texts.push(String(await look({ images: ["all"] })));
    for (const text of [...texts, JSON.stringify(logger)]) {
      for (const word of ["secret", "cdn.a.com", "base64", path.join(root, "steps")]) expect(text, word).not.toContain(word);
    }
  });

  it("PM-26 T13 images 는 새 승인을 만들지 않는다 — 창의 주소를 바꾸지 않고, 창이 없으면 열지 않는다", async () => {
    const { look, asked, sent } = await setup([{ top: 100 }]);
    await look({ images: ["all"] });
    await look({ images: ["1"] });
    expect(asked).toEqual([]);
    expect(sent().filter((c) => c.method === "Page.navigate" || c.method === "Page.getResourceContent" || c.method.startsWith("Network."))).toEqual([]);
    const closed = await setup([{ top: 100 }], { open: false });
    expect(await closed.look({ images: ["all"] })).toBe(COPY.noWindow);
    expect(closed.fake.launched).toEqual([]);
  });

  it("PM-29 T14 로그인한 창의 images 는 묻지 않고 누르지 않는다", async () => {
    const fold = new FakeBoxModel(0, 400, 9_000, "hidden");
    const { look, asked, sent } = await setup([{ top: 0, height: 300 }, { top: 2_000, box: fold }], { window: "logged-in" });
    expect(shown(await look({ images: ["all"] })).data).toHaveLength(1);
    expect(asked).toEqual([]);
    expect(sent().filter((c) => c.method.startsWith("Input."))).toEqual([]);
    expect(fold.scrollTop).toBe(0);
    expect(sent().find((c) => c.method === "Target.createTarget")?.params["browserContextId"]).toBeDefined();
  });

  it("PM-30 T15 예약 실행은 images 로도 로그인한 창을 못 쓴다", async () => {
    const { look, registry, page, fake } = await setup([{ top: 100 }], { window: "logged-in", trust: "deferred-owner", open: false });
    await registry.executeTool("browser_open", { url: URL_, window: "logged-in" });
    expect(await look({ images: ["all"] })).toBe(await look({}));
    expect(page.shots).toBe(0);
    expect(fake.launched).toEqual([]);
  });

  it("T16·T17 keep 일 때만 보여 준 그림의 PNG 가 남고, 단계 로그는 보여 준 그림만큼이다", async () => {
    const { look } = await setup([{ top: 100, height: 750 * 21 }]);
    const home = path.join(root, "home");
    const steps = path.join(root, "steps");
    expect(shown(await look({ images: ["all"] })).data).toHaveLength(2);
    expect(filesUnder(home)).toEqual([]);
    expect(filesUnder(steps)).toHaveLength(2);
    const sheets = shown(await look({ images: ["all"], keep: true }));
    expect(filesUnder(home)).toHaveLength(2);
    expect(sheets.text).toContain(fillTemplate(COPY.imagesKept, { paths: filesUnder(home).join(", ") }));
    const before = filesUnder(home);
    const picked = shown(await look({ images: ["1.1", "1.2", "1.3"], keep: true }));
    const added = filesUnder(home).filter((f) => !before.includes(f));
    expect(added).toHaveLength(3);
    expect(picked.text).toContain(fillTemplate(COPY.imagesKept, { paths: added.join(", ") }));
    expect(filesUnder(steps)).toHaveLength(2 + 2 + 3);
  });

  it("중단하면 그림 없이 실패한다", async () => {
    const { page, look } = await setup([{ top: 100 }, { top: 900 }]);
    const abort = new AbortController();
    page.onShot = () => abort.abort();
    await expect(look({ images: ["all"] }, abort.signal)).rejects.toThrow(COPY.imagesAborted);
    expect(page.log).not.toContain("sheet");
  });

  /** 처음 맞는 명령에서 확인 창을 띄운다 — 닫히기 전에는 그 명령에 답하지 않는다. `stuck` 이면 닫히지 않는다. */
  function confirmDuring(t: Awaited<ReturnType<typeof setup>>, when: (method: string, params: Record<string, unknown>) => boolean, stuck = false) {
    const cdp = t.cdp!;
    const sessionId = cdp.sent.filter((c) => c.method === "Page.enable").at(-1)!.sessionId!;
    const closes: unknown[] = [];
    let release: ((error?: Error) => void) | undefined;
    cdp.handlers.set("Page.handleJavaScriptDialog", async (params) => {
      closes.push(params);
      if (stuck) {
        release?.(new CdpError("timeout", "Page.captureScreenshot", "no answer in 10000ms"));
        throw new CdpError("timeout", "Page.handleJavaScriptDialog", "no answer in 5000ms");
      }
      cdp.emit({ method: "Page.javascriptDialogClosed", params: { result: false }, sessionId });
      release?.();
      return {};
    });
    const plain = cdp.send.bind(cdp);
    let armed = true;
    cdp.send = async (method: string, params: Record<string, unknown> = {}, options: CdpSendOptions = {}) => {
      const answer = await plain(method, params, options);
      if (!armed || !when(method, params)) return answer;
      armed = false;
      await new Promise<void>((resolve, reject) => {
        release = (error) => (error ? reject(error) : resolve());
        cdp.emit({ method: "Page.javascriptDialogOpening", params: { url: URL_, message: "쿠폰을 받을까요?", type: "confirm" }, sessionId });
      });
      return answer;
    };
    return closes;
  }
  const dialogLine = fillTemplate(COPY.dialog.confirm, { host: "a.com", message: JSON.stringify("쿠폰을 받을까요?") });

  it.each([
    ["훑는", (m: string, p: Record<string, unknown>) => m === "Runtime.evaluate" && String(p["expression"]).startsWith(IMAGES_SCRIPT)],
    ["찍는", (m: string, p: Record<string, unknown>) => m === "Page.captureScreenshot" && p["format"] === "jpeg"],
    ["모음을 그리는", (m: string, p: Record<string, unknown>) => m === "Target.createTarget" && p["hidden"] === true],
  ])("PM-29 %s 동안 뜬 확인 창은 취소로 닫고 글 맨 앞에 말한 뒤 모음을 끝까지 준다 (T-1990)", async (_when, when) => {
    const images = [{ top: 100 }, { top: 900 }, { top: 2_000 }];
    const without = shown(await (await setup(images)).look({ images: ["all"] }));
    const t = await setup(images);
    const closes = confirmDuring(t, when);
    const sheets = shown(await t.look({ images: ["all"] }));
    expect(closes).toEqual([{ accept: false }]);
    expect(sheets.text).toBe(`${dialogLine}\n${without.text}`);
    expect(sheets.data).toEqual(without.data);
  });

  it("PM-29 고른 이미지를 크게 찍는 동안 뜬 확인 창도 같다 (T-1990)", async () => {
    const t = await setup([{ top: 100 }, { top: 900 }]);
    await t.look({ images: ["all"] });
    const closes = confirmDuring(t, (m, p) => m === "Page.captureScreenshot" && p["format"] === "jpeg");
    const picked = shown(await t.look({ images: ["2"] }));
    expect(closes).toEqual([{ accept: false }]);
    expect(picked.text).toBe(`${dialogLine}\n${fillTemplate(COPY.imagesPicked, { labels: "2" })}`);
    expect((picked.data as Captured[]).map((p) => p.image)).toEqual([1]);
  });

  it("닫지 못한 확인 창이 화면을 멈추면 그림 없이 실패하고 열려 있다고 말한다 (T-1990)", async () => {
    const t = await setup([{ top: 100 }]);
    confirmDuring(t, (m, p) => m === "Page.captureScreenshot" && p["format"] === "jpeg", true);
    await expect(t.look({ images: ["all"] })).rejects.toThrow(COPY.dialog.stuck);
  });
});
