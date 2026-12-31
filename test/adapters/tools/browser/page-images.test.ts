/**
 * 큰 이미지 훑기·담기·크게 보기 (T-1987, design 20261213_t1987-image-sheets §5 W1~W17) — 실제 스크립트를 작은 배치 모델에서 돌린다.
 */
import { describe, expect, it } from "vitest";
import { PageImages, STEPS_MAX, type ImageSheets } from "../../../../src/adapters/tools/browser/page-images.js";
import { SHEET_SCRIPT } from "../../../../src/adapters/tools/browser/page-scripts.js";
import { WalkAborted } from "../../../../src/adapters/tools/browser/walk-aborted.js";
import { CdpError } from "../../../../src/platform/browser/cdp.js";
import { BrowserFleet, type BrowserTab } from "../../../../src/platform/browser/fleet.js";
import { fakeFleetDeps } from "../../../helpers/fake-browser.js";
import { FakeBoxModel, FakeImagePage, type Captured, type FakeImageInput } from "../../../helpers/fake-image-page.js";
import { PICTURE_TOKEN_BUDGET, pictureTokens } from "../../../../src/core/tools/picture-tokens.js";

async function open(images: FakeImageInput[], height?: number) {
  const page = new FakeImagePage(images, height);
  const fake = fakeFleetDeps({ spacingMs: 0 }, (cdp) => page.wire(cdp, "https://a.com/"));
  const fleet = new BrowserFleet(fake.deps);
  const got = await fleet.run("daily", "s1", async (tab) => tab);
  if (!got.ok) throw new Error("no window");
  const tab: BrowserTab = got.value;
  const cdp = fake.launched[0]!.cdp;
  const world = page.newWorld();
  const abort = new AbortController();
  const waits: number[] = [];
  let onWait: () => void = () => undefined;
  const walk = (keep = false) =>
    new PageImages(
      {
        evaluate: async (_tab, contextId, expression) => page.run(contextId, expression),
        wait: async (ms) => {
          waits.push(ms);
          page.log.push("wait");
          onWait();
        },
        timeoutMs: 1000,
        longEdge: 1280,
      },
      { tab, world, signal: abort.signal, keep },
    );
  const all = async (): Promise<ImageSheets> => {
    const result = await walk().sheets(undefined);
    if (!result) throw new Error("no sheets");
    return result;
  };
  return { page, cdp, walk, all, abort, waits, setOnWait: (fn: () => void) => (onWait = fn) };
}
type Cell = Captured & { label: string };
const cellsOf = (result: ImageSheets): Cell[] => result.sheets.flatMap((s) => JSON.parse(Buffer.from(s.jpeg, "base64").toString()) as Cell[]);
const shotOf = (jpeg: string) => JSON.parse(Buffer.from(jpeg, "base64").toString()) as Captured;
const missed = (m: ReadonlyMap<string, readonly string[]>) => Object.fromEntries(m);

describe("모음 (sheets)", () => {
  it("W1 맨 위부터 바닥까지 0.9 화면 이하로, 걸음마다 프레임을 그리고 기다리며 내려간다", async () => {
    const { page, all } = await open([{ top: 100 }], 10_000);
    page.y = 4_000;
    await all();
    const steps = page.log.filter((e) => e.startsWith("step:")).map((e) => Number(e.slice(5)));
    const down = steps.slice(0, steps.indexOf(9_000) + 1);
    expect(down[0]).toBe(0);
    expect(down.at(-1)).toBe(9_000);
    down.forEach((y, i) => i > 0 && expect(y - down[i - 1]!).toBeLessThanOrEqual(900));
    const walked = page.log.slice(0, page.log.indexOf("step:9000")).join(" ");
    expect(walked.split(/step:\d+/).slice(1, -1).every((part) => part.includes("frame wait"))).toBe(true);
  });

  it("W2 끝없이 길어지는 페이지는 정한 걸음에서 멈추고 어디까지인지 말한다", async () => {
    const { page, all, setOnWait } = await open([{ top: 100 }], 3_000);
    setOnWait(() => {
      page.height += 2_000;
    });
    const result = await all();
    expect(page.log.filter((e) => e === "wait").length).toBeLessThanOrEqual(STEPS_MAX + 2);
    expect(result.stoppedAt).toBeGreaterThan(100_000);
  });

  it("W3 내려가야 뜨는 이미지도 담고, 뜨기 전에는 찍지 않는다", async () => {
    const { page, all } = await open([{ top: 100 }, { top: 5_000, lazy: true }, { top: 9_000, lazy: true }]);
    page.onShot = () => expect(page.images[page.captured.at(-1)!.image]!.loaded).toBe(true);
    const result = await all();
    expect(cellsOf(result).map((c) => [c.label, c.image])).toEqual([["1", 0], ["2", 1], ["3", 2]]);
    expect(missed(result.missed)).toEqual({});
  });

  it("W4 끝내 뜨지 않는 이미지는 정한 만큼만 기다리고 이유와 함께 뺀다", async () => {
    const { all, waits } = await open([{ top: 100 }, { top: 1_000, never: true }, { top: 2_000 }]);
    const result = await all();
    expect(cellsOf(result).map((c) => c.label)).toEqual(["1", "3"]);
    expect(missed(result.missed)).toEqual({ loading: ["2"] });
    expect(waits.filter((ms) => ms === 100).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2_000);
  });

  it("W4b 뜨지 않는 이미지가 많아도 한 호출의 기다림에는 끝이 있다", async () => {
    const { all, waits } = await open(Array.from({ length: 40 }, (_, i) => ({ top: i * 700, never: true })));
    expect((await all()).missed.get("loading")).toHaveLength(40);
    expect(waits.filter((ms) => ms === 100).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(20_000);
  });

  it("W9·W10 끝나면 — 빈 탭이 실패해도 — 창과 안쪽 상자가 처음 자리다", async () => {
    const inner = new FakeBoxModel(1_500, 700, 4_000, "auto");
    inner.scrollTop = 40;
    const { page, all, walk } = await open([{ top: 100 }, { top: 4_000, height: 500, box: inner }], 6_000);
    page.y = 1_234;
    expect(cellsOf(await all()).map((c) => c.label)).toEqual(["1", "2"]);
    expect([page.y, inner.scrollTop]).toEqual([1_234, 40]);
    await walk().chosen([{ image: 2 }]);
    expect([page.y, inner.scrollTop]).toEqual([1_234, 40]);
    page.blankFails = true;
    const undrawn = await all();
    expect(undrawn).toMatchObject({ sheets: [], undrawn: expect.stringContaining("no drawing") as unknown });
    expect(undrawn.images.map((i) => i.n)).toEqual([1, 2]);
    expect([page.y, inner.scrollTop]).toEqual([1_234, 40]);
    page.onShot = () => {
      throw new CdpError("timeout", "Page.captureScreenshot", "no answer");
    };
    await expect(all()).rejects.toThrow("no answer");
    expect([page.y, inner.scrollTop]).toEqual([1_234, 40]);
  });

  it("W11 내려가는 중 중단하면 더 내려가지도 찍지도 그리지도 않고 처음 자리로 돌아온다", async () => {
    const { page, cdp, all, abort, setOnWait } = await open([{ top: 100 }], 10_000);
    page.y = 700;
    let waits = 0;
    let at = 0;
    setOnWait(() => {
      waits += 1;
      if (waits === 3) {
        abort.abort();
        at = page.log.length;
      }
    });
    await expect(all()).rejects.toThrow(WalkAborted);
    expect(page.log.slice(at)).toEqual(["step:700"]);
    expect(page.shots).toBe(0);
    expect(cdp.sent.some((c) => c.params["hidden"] === true)).toBe(false);
  });

  it("W12 찍는 중·뜨기를 기다리는 중 중단하면 거기서 끝난다", async () => {
    const shooting = await open([{ top: 100 }, { top: 900 }, { top: 1_700 }]);
    shooting.page.onShot = (n) => n === 2 && shooting.abort.abort();
    await expect(shooting.all()).rejects.toThrow(WalkAborted);
    expect(shooting.page.shots).toBe(2);
    expect(shooting.page.log).not.toContain("sheet");
    expect(shooting.page.y).toBe(0);
    const waiting = await open([{ top: 100, never: true }, { top: 900 }]);
    waiting.setOnWait(() => waiting.waits.filter((ms) => ms === 100).length === 2 && waiting.abort.abort());
    await expect(waiting.all()).rejects.toThrow(WalkAborted);
    expect(waiting.page.shots).toBe(0);
  });

  it("W13 이미 중단됐으면 페이지를 건드리지 않는다", async () => {
    const { page, all, abort } = await open([{ top: 100 }]);
    abort.abort();
    await expect(all()).rejects.toThrow(WalkAborted);
    expect(page.log).toEqual([]);
  });

  it("W15 스크립트의 답이 모양에 안 맞으면 그 값으로 찍지 않고 실패한다", async () => {
    for (const op of ["start", "number", "show", "screen"]) {
      const { page, all } = await open([{ top: 100 }]);
      page.onAnswer = (asked) => (asked === op ? { state: "shown", x: "1", count: "many" } : undefined);
      await expect(all(), op).rejects.toThrow(CdpError);
      expect(page.shots, op).toBe(0);
    }
  });

  it("PM-28 W16 빈 탭에는 우리가 찍은 그림만 data: 로 놓는다", async () => {
    const { cdp, all } = await open([{ top: 100, src: "https://cdn.a.com/x.webp?token=secret" }]);
    await all();
    const inBlank = cdp.sent.filter((c) => c.sessionId?.startsWith("session-hidden-"));
    expect(inBlank.map((c) => c.method)).toEqual(["Emulation.setDeviceMetricsOverride", "Runtime.evaluate", "Page.captureScreenshot"]);
    const arg = String(inBlank[1]?.params["expression"]).slice(SHEET_SCRIPT.length);
    expect(arg).not.toContain("http");
    expect(arg).not.toContain("secret");
  });

  it("W17 찍는 영역은 늘 한 화면 안이다 — 긴 이미지도 조각으로", async () => {
    const { cdp, all } = await open([{ top: 100, height: 9_000 }]);
    const result = await all();
    expect(cellsOf(result)).toHaveLength(12);
    const clips = cdp.sent.filter((c) => c.method === "Page.captureScreenshot" && !c.sessionId?.startsWith("session-hidden-"));
    for (const c of clips) {
      expect((c.params["clip"] as { height: number }).height).toBeLessThanOrEqual(1_000);
      expect(c.params["captureBeyondViewport"]).toBeUndefined();
    }
  });

  it("늦게 생긴 이미지는 다음 번호로 이어 담는다", async () => {
    const { page, all } = await open([{ top: 100 }, { top: 900 }], 5_000);
    const [first, second] = page.images.map((i) => i.src);
    page.onShot = (n) => {
      if (n === 1) page.add({ top: 3_000 }, 0);
    };
    expect(cellsOf(await all()).map((c) => [c.label, c.src])).toEqual([["1", first], ["2", second], ["3", page.images[0]!.src]]);
  });
});

describe("크게 보기 (chosen)", () => {
  it("W5 찍은 뒤 자리가 한 번 어긋나면 한 번 더 찍어 둘째 것을 준다", async () => {
    const { page, all, walk } = await open([{ top: 1_500 }], 5_000);
    await all();
    page.shots = 0;
    page.onShot = (n) => {
      if (n === 1) page.images[0]!.top += 300;
    };
    const result = await walk().chosen([{ image: 1 }]);
    expect(page.shots).toBe(2);
    expect(result?.pictures).toHaveLength(1);
    expect(shotOf(result!.pictures[0]!.jpeg)).toMatchObject({ image: 0, from: 0, to: 600 });
  });

  it("W6 계속 움직이면 두 번 찍고 그림 없이 moving 으로 뺀다", async () => {
    const { page, all, walk } = await open([{ top: 1_500 }], 9_000);
    await all();
    page.shots = 0;
    page.onShot = () => {
      page.images[0]!.top += 300;
    };
    const result = await walk().chosen([{ image: 1 }]);
    expect(page.shots).toBe(2);
    expect(result?.pictures).toEqual([]);
    expect(missed(result!.missed)).toEqual({ moving: ["1"] });
  });

  it("W7 모음 뒤 주소나 크기가 바뀐 번호는 찍지 않는다", async () => {
    const { page, all, walk } = await open([{ top: 100 }, { top: 900 }, { top: 1_700 }]);
    await all();
    const before = page.shots;
    page.images[0]!.src = "https://cdn.a.com/next-slide.webp";
    page.images[1]!.height = 900;
    const result = await walk().chosen([{ image: 1 }, { image: 2 }]);
    expect(page.shots).toBe(before);
    expect(missed(result!.missed)).toEqual({ changed: ["1", "2"] });
  });

  it("W8 번호만 주면 조각을 위에서 아래로 다 주고 이웃끼리 겹친다", async () => {
    const { all, walk } = await open([{ top: 100, height: 2_100 }]);
    await all();
    const shots = (await walk().chosen([{ image: 1 }]))!.pictures;
    expect(shots.map((p) => p.label)).toEqual(["1.1", "1.2", "1.3"]);
    const spans = shots.map((p) => shotOf(p.jpeg)).map((s) => [s.from, s.to]);
    expect(spans[0]![0]).toBe(0);
    expect(spans[2]![1]).toBe(2_100);
    expect(spans[1]![0]!).toBeLessThan(spans[0]![1]!);
    expect(spans[2]![0]!).toBeLessThan(spans[1]![1]!);
  });

  it("W14 그림 예산을 넘는 조각은 찍지 않고 번호를 말한다", async () => {
    const { all, walk } = await open([{ top: 100, height: 15_000, naturalWidth: 4_000 }, { top: 15_200 }]);
    await all();
    const result = (await walk().chosen([{ image: 1 }, { image: 2 }]))!;
    const spent = result.pictures.map((p) => shotOf(p.jpeg).pixels).reduce((sum, [w, h]) => sum + pictureTokens(w, h), 0);
    expect(spent).toBeLessThanOrEqual(PICTURE_TOKEN_BUDGET);
    expect(result.pictures.length + result.missed.get("budget")!.length).toBe(21);
    expect(result.missed.get("budget")!.at(-1)).toBe("2");
  });

  it("번호가 없는 페이지는 아무것도 하지 않고 없다고 답한다", async () => {
    const { page, walk } = await open([{ top: 100 }]);
    expect(await walk().chosen([{ image: 1 }])).toBeUndefined();
    expect(await walk().sheets({ image: 2, part: 1 })).toBeUndefined();
    expect(page.log).toEqual([]);
  });
});
