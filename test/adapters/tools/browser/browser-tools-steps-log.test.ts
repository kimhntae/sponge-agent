/**
 * 화면 찍기 단계 로그와 남기기 (T-1868, design 20261204_t1868-browser-steps-log §5 B1~B11).
 * 모델이 본 그림(JPEG)은 state 의 단계 로그(날짜 폴더)에만, 사용자가 남겨 달라 한 것(keep)만 원본 PNG 가 집에 간다.
 * 결과 글에는 단계 로그 경로가 실리지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserTools, type BrowserToolOptions } from "../../../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { READ_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { BrowserFleet } from "../../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { FakeCdp, fakeFleetDeps, quietSettleAnswer } from "../../../helpers/fake-browser.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";
import { fakeToolSession, toolEnv } from "../../../helpers/tool-session.js";
import { TOOL_REGISTRATIONS, type ToolEnvironment } from "../../../../src/adapters/tools/registrations.js";

const COPY = MODEL_COPY.results.browser;
const KEY = normalizeStoreSessionKey("project:daily:cli");
const REDUCED = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

/** A PNG header with the given pixel size — enough for the size read. */
function pngOf(width: number, height: number): Buffer {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

function answerPage(cdp: FakeCdp, pictureFails: boolean) {
  let world = 100;
  const url = "https://a.com/";
  cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url } } }));
  cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: ++world }));
  cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
  cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url, title: "A" }] }));
  cdp.handlers.set("Runtime.evaluate", async (params) => {
    const expression = String(params["expression"]);
    const settle = quietSettleAnswer(expression);
    if (settle !== undefined) return settle;
    if (expression.startsWith(READ_SCRIPT)) {
      return { result: { value: { title: "A", url, text: "page text", elements: [{ n: 1, kind: "link", label: "x" }], more: 0 } } };
    }
    return { result: {} };
  });
  cdp.handlers.set("Page.captureScreenshot", async (params: Record<string, unknown>) => {
    if (params["format"] === "png") return { data: pngOf(1600, 900).toString("base64") };
    return { data: REDUCED.toString("base64") };
  });
  cdp.handlers.set(
    "Page.getLayoutMetrics",
    pictureFails ? async () => ({ nope: true }) : async () => ({ cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1600, clientHeight: 900 } }),
  );
}

/** Every file under `dir`, relative, sorted. */
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((d) => d.isFile())
    .map((d) => path.relative(dir, path.join(d.parentPath, d.name)))
    .sort();
}

let root: string;
let home: string;
let steps: string;
beforeEach(() => {
  root = makeTempDir("sponge-browser-steps-");
  home = path.join(root, "home");
  steps = path.join(root, "state", "browser-steps");
  fs.mkdirSync(home, { recursive: true });
});
afterEach(() => cleanupDir(root));

async function setup(over: Partial<BrowserToolOptions> & { pictureFails?: boolean; at?: string } = {}) {
  const logger = new InMemoryStructuredLogger();
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => answerPage(cdp, over.pictureFails ?? false));
  const askedFor: string[] = [];
  const registry = toolRegistryForTest(
    createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: [] }), add: () => ({ ok: true }) },
      sessionKey: KEY,
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async () => "once" as never,
      homeDir: home,
      stepsDir: (projectId) => {
        askedFor.push(projectId);
        return steps;
      },
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
      now: () => new Date(over.at ?? "2026-12-04T13:05:12.345Z"),
      logger,
      ...over,
    }),
  );
  await registry.executeTool("browser_open", { url: "https://a.com/" });
  const homeBefore = filesUnder(home);
  return { registry, logger, homeBefore, askedFor };
}

const warns = (logger: InMemoryStructuredLogger, event: string) => logger.snapshot().filter((e) => e.event === event);

describe("화면 찍기 단계 로그 (T-1868)", () => {
  it("PM-27 WM-02 B1 기본 찍기: 모델에게 간 그림 바이트가 state 날짜 폴더에 하나, 집은 그대로, 글에 경로 없음", async () => {
    const { registry, homeBefore, askedFor } = await setup();
    const result = await registry.executeTool("browser_screenshot", {});
    expect(result).toBeInstanceOf(PictureToolResult);
    const picture = result as PictureToolResult;
    expect(filesUnder(steps)).toEqual([path.join("2026-12-04", "13-05-12-345.jpg")]);
    const logged = fs.readFileSync(path.join(steps, "2026-12-04", "13-05-12-345.jpg"));
    expect(logged.equals(Buffer.from(picture.pictures[0]!.data, "base64"))).toBe(true);
    expect(logged.subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))).toBe(true);
    expect(filesUnder(home)).toEqual(homeBefore);
    expect(picture.pictures).toHaveLength(1);
    expect(picture.text).toBe(COPY.screenshotShown);
    for (const leak of [steps, "browser-steps", ".jpg", home]) expect(picture.text).not.toContain(leak);
    expect(askedFor).toEqual(["daily"]);
  });

  it("B2 keep: 집 browser/screenshots 에 원본 PNG, 글에 그 경로 — 단계 로그에도 그림 하나", async () => {
    const { registry } = await setup();
    const picture = (await registry.executeTool("browser_screenshot", { keep: true })) as PictureToolResult;
    const kept = filesUnder(path.join(home, "browser", "screenshots"));
    expect(kept).toHaveLength(1);
    const keptFile = path.join(home, "browser", "screenshots", kept[0]!);
    expect(fs.readFileSync(keptFile).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    expect(picture.text).toBe(fillTemplate(COPY.screenshot, { path: keptFile }));
    const logged = filesUnder(steps);
    expect(logged).toHaveLength(1);
    expect(fs.readFileSync(path.join(steps, logged[0]!)).equals(Buffer.from(picture.pictures[0]!.data, "base64"))).toBe(true);
    expect(picture.text).not.toContain(steps);
  });

  it("B3 keep: false 는 기본과 같다", async () => {
    const { registry, homeBefore } = await setup();
    const picture = (await registry.executeTool("browser_screenshot", { keep: false })) as PictureToolResult;
    expect(picture.text).toBe(COPY.screenshotShown);
    expect(filesUnder(steps)).toHaveLength(1);
    expect(filesUnder(home)).toEqual(homeBefore);
  });

  it("B4 그림을 못 만들면(keep 없음) 아무 파일도 쓰지 않고 browser_read 로 읽으라고 말한다 — 던지지 않는다", async () => {
    const { registry, logger, homeBefore } = await setup({ pictureFails: true });
    const out = await registry.executeTool("browser_screenshot", {});
    expect(typeof out).toBe("string");
    expect(out).toBe(fillTemplate(COPY.screenshotNoPictureNotKept, { detail: "unexpected layout metrics" }));
    expect(filesUnder(steps)).toEqual([]);
    expect(filesUnder(home)).toEqual(homeBefore);
    expect(warns(logger, "browser.screenshot.picture_failed")).toHaveLength(1);
  });

  it("B5 그림을 못 만들면(keep) 집에 PNG 는 남고 글이 경로와 함께 말한다 — 단계 로그는 없다", async () => {
    const { registry } = await setup({ pictureFails: true });
    const out = String(await registry.executeTool("browser_screenshot", { keep: true }));
    const kept = filesUnder(path.join(home, "browser", "screenshots"));
    expect(kept).toHaveLength(1);
    expect(out).toContain(path.join(home, "browser", "screenshots", kept[0]!));
    expect(out).toContain(COPY.screenshotNoPicture.split("(")[0]!);
    expect(filesUnder(steps)).toEqual([]);
  });

  it.each([[{}], [{ keep: true }]])("B6 단계 로그 쓰기가 실패해도(%j) 결과는 그대로, warn 한 줄", async (input) => {
    fs.mkdirSync(path.dirname(steps), { recursive: true });
    fs.writeFileSync(steps, "a file where the folder should be");
    const { registry, logger } = await setup();
    const picture = (await registry.executeTool("browser_screenshot", input)) as PictureToolResult;
    expect(picture).toBeInstanceOf(PictureToolResult);
    expect(picture.pictures).toHaveLength(1);
    if ("keep" in input) {
      expect(filesUnder(path.join(home, "browser", "screenshots"))).toHaveLength(1);
      expect(picture.text).toContain(path.join(home, "browser", "screenshots"));
    } else {
      expect(picture.text).toBe(COPY.screenshotShown);
    }
    expect(picture.text).not.toContain(steps);
    const failed = warns(logger, "browser.screenshot.step_log_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ projectId: "daily" });
    expect(typeof failed[0]!["detail"]).toBe("string");
  });

  it("B7 stepsDir 가 없으면 로그만 안 쓴다 — 그림은 보이고 집은 그대로", async () => {
    const { registry, logger, homeBefore } = await setup({ stepsDir: undefined });
    const picture = (await registry.executeTool("browser_screenshot", {})) as PictureToolResult;
    expect(picture.pictures).toHaveLength(1);
    expect(filesUnder(home)).toEqual(homeBefore);
    expect(filesUnder(root).filter((f) => f.endsWith(".jpg"))).toEqual([]);
    expect(warns(logger, "browser.screenshot.step_log_failed")).toEqual([]);
  });

  it("B8 같은 ms 에 두 번 찍으면 -2 가 붙고 첫 파일은 그대로", async () => {
    const { registry } = await setup();
    await registry.executeTool("browser_screenshot", {});
    const first = fs.readFileSync(path.join(steps, "2026-12-04", "13-05-12-345.jpg"));
    await registry.executeTool("browser_screenshot", {});
    expect(filesUnder(steps)).toEqual([path.join("2026-12-04", "13-05-12-345-2.jpg"), path.join("2026-12-04", "13-05-12-345.jpg")]);
    expect(fs.readFileSync(path.join(steps, "2026-12-04", "13-05-12-345.jpg")).equals(first)).toBe(true);
  });

  it("B9 날짜·시각은 UTC — 기계 시간대와 무관", async () => {
    vi.stubEnv("TZ", "Asia/Seoul");
    const { registry } = await setup({ at: "2026-12-04T23:30:00.000Z" });
    await registry.executeTool("browser_screenshot", {});
    expect(filesUnder(steps)).toEqual([path.join("2026-12-04", "23-30-00-000.jpg")]);
  });

  it("B10 기본 찍기의 대신 줄 글은 browser_read 와 같은 읽기", async () => {
    const { registry } = await setup();
    const picture = (await registry.executeTool("browser_screenshot", {})) as PictureToolResult;
    const instead = await picture.textInstead!();
    expect(instead).toBe(String(await registry.executeTool("browser_read", {})));
  });

  it.each([[{}], [{ keep: true }]])("B11 R-13 결과 글에 base64 가 없다 (%j)", async (input) => {
    const { registry } = await setup();
    const picture = (await registry.executeTool("browser_screenshot", input)) as PictureToolResult;
    expect(picture.text).not.toContain(REDUCED.toString("base64"));
    expect(picture.text).not.toContain(pngOf(1600, 900).toString("base64").slice(0, 16));
  });
});

describe("단계 로그 배선 (T-1868 W1·W3)", () => {
  it("PM-27 W1 등록 표가 env.browser.stepsDir 를 세션 프로젝트로 불러 그 폴더에만 쓴다", async () => {
    const browser = TOOL_REGISTRATIONS.find((entry) => entry.group === "browser")!;
    const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => answerPage(cdp, false));
    const askedFor: string[] = [];
    const tools = browser.register(
      toolEnv({
        browser: {
          fleet: new BrowserFleet(fake.deps),
          windows: new BrowserWindows(),
          grants: { view: () => ({ session: [], persistent: [] }), add: () => ({ ok: true }) },
          resolveHost: async () => ["93.184.216.34"],
          stepsDir: (projectId) => {
            askedFor.push(projectId);
            return path.join(root, "state", projectId, "browser-steps");
          },
        },
      }),
      fakeToolSession({
        key: normalizeStoreSessionKey("project:alpha:cli"),
        workspaceRoot: home,
        getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
        requestApproval: async () => "once" as never,
      }),
    );
    const registry = toolRegistryForTest(tools);
    await registry.executeTool("browser_open", { url: "https://a.com/" });
    await registry.executeTool("browser_screenshot", {});
    expect(askedFor).toEqual(["alpha"]);
    expect(filesUnder(path.join(root, "state", "alpha", "browser-steps"))).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "state", "beta"))).toBe(false);
  });

  it("W3 운영 배선의 stepsDir 는 필수 — 빠뜨리면 타입 오류", () => {
    // @ts-expect-error — stepsDir is required (T-1868): a wiring without it must not compile.
    const missing: NonNullable<ToolEnvironment["browser"]> = {
      fleet: new BrowserFleet(fakeFleetDeps().deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: [], persistent: [] }), add: () => ({ ok: true }) },
      resolveHost: async () => [],
    };
    expect(missing).toBeDefined();
  });
});
