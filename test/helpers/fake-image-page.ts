/**
 * 큰 이미지가 든 가짜 페이지 (T-1987) — 자리·크기·스크롤만 아는 작은 배치 모델 위에서 실제 고정 스크립트(`IMAGES_SCRIPT`·
 * `SCREEN_SCRIPT`)를 `node:vm` 으로 돌린다. 찍기는 무엇이 찍혔는지 적은 JSON 을 "그림"으로 돌려주어, 테스트가 어느 이미지의
 * 어느 부분이 모델에게 갔는지 본다. 빈 탭의 모음 그리기는 칸의 번호와 그 안의 찍기를 적는다.
 */
import vm from "node:vm";
import { CdpError } from "../../src/platform/browser/cdp.js";
import { IMAGES_SCRIPT, READ_SCRIPT, SCREEN_SCRIPT, SHEET_SCRIPT } from "../../src/adapters/tools/browser/page-scripts.js";
import { quietSettleAnswer, type FakeCdp } from "./fake-browser.js";

/** 안에 든 이미지를 자르는 상자. `auto` 는 스크롤되고 `hidden` 은 접힌다. */
export class FakeBoxModel {
  scrollTop = 0;
  constructor(
    readonly top: number,
    readonly height: number,
    readonly content: number,
    readonly overflow: "auto" | "hidden",
  ) {}
}

export interface FakeImageInput {
  top: number;
  width?: number;
  height?: number;
  left?: number;
  src?: string;
  srcset?: string;
  naturalWidth?: number;
  /** 화면에 들어오고 프레임이 그려져야 뜬다. */
  lazy?: boolean;
  /** 끝내 뜨지 않는다. */
  never?: boolean;
  box?: FakeBoxModel;
}

export class FakeImage {
  top: number;
  left: number;
  width: number;
  height: number;
  src: string;
  srcset: string;
  loaded: boolean;
  isConnected = true;
  readonly natural: number;
  readonly never: boolean;
  readonly box: FakeBoxModel | undefined;

  constructor(input: FakeImageInput, n: number) {
    this.top = input.top;
    this.left = input.left ?? 100;
    this.width = input.width ?? 800;
    this.height = input.height ?? 600;
    this.src = input.src ?? `https://cdn.a.com/${String(n)}.webp`;
    this.srcset = input.srcset ?? "";
    this.natural = input.naturalWidth ?? this.width;
    this.never = input.never ?? false;
    this.loaded = !(input.lazy ?? false) && !this.never;
    this.box = input.box;
  }
}

/** 화면에 고정된 덮개 — 창 좌표. */
export interface FakeCover {
  top: number;
  bottom: number;
  position: "fixed" | "absolute";
}

interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

/** 한 번 찍은 것: 이미지 몇 번째(0부터)의 어디서 어디까지, 어떤 크기로. */
export interface Captured {
  image: number;
  from: number;
  to: number;
  pixels: [number, number];
  src: string;
}

export class FakeImagePage {
  y = 0;
  readonly view = 1000;
  readonly wide = 1200;
  height: number;
  ratio = 2;
  images: FakeImage[];
  covers: FakeCover[] = [];
  /** 이미지를 찍은 직후 — n 은 1부터. 자리를 흔들거나 중단시키는 데 쓴다. */
  onShot: (n: number) => void = () => undefined;
  /** 스크립트가 답하기 직전. 값을 돌려주면 그것으로 답을 바꾼다. */
  onAnswer: (op: string) => unknown = () => undefined;
  /** 빈 탭이 실패한다. */
  blankFails = false;
  /** 빈 탭의 종류 — 숨은 탭을 모르는 Chrome 은 `page`. */
  hiddenType = "other";

  /** 일어난 일 — `step:<y>`, `shot:<이미지>`, `frame`, `sheet`. */
  readonly log: string[] = [];
  readonly captured: Captured[] = [];
  shots = 0;
  private worlds = new Map<number, vm.Context>();
  private nextWorld = 100;
  private sheet = "";

  constructor(images: FakeImageInput[], height?: number) {
    this.images = images.map((input, i) => new FakeImage(input, i + 1));
    this.height = height ?? Math.max(1000, ...this.images.map((i) => i.top + i.height)) + 200;
  }

  add(input: FakeImageInput, at = this.images.length): FakeImage {
    const image = new FakeImage(input, 1000 + this.images.length);
    this.images.splice(at, 0, image);
    this.height = Math.max(this.height, image.top + image.height + 200);
    return image;
  }

  /** 메인 프레임이 새 문서가 됐다: 세계가 사라진다. */
  navigate(cdp: FakeCdp, sessionId: string): void {
    this.worlds.clear();
    cdp.emit({ method: "Page.frameNavigated", params: { frame: {} }, sessionId });
  }

  rectOf(image: FakeImage): { left: number; right: number; top: number; bottom: number; width: number; height: number } {
    const top = image.top - this.y - (image.box?.scrollTop ?? 0);
    return { left: image.left, right: image.left + image.width, top, bottom: top + image.height, width: image.width, height: image.height };
  }

  private world(): vm.Context {
    const page = this;
    const boxes = new Map<FakeBoxModel, object>();
    const els = new Map<FakeImage, object>();
    const body = { tagName: "BODY", parentElement: null as unknown, contains: () => true };
    const root = {
      tagName: "HTML",
      parentElement: null,
      get scrollHeight() {
        return page.height;
      },
    };
    body.parentElement = root;
    const boxEl = (box: FakeBoxModel): object => {
      const known = boxes.get(box);
      if (known) return known;
      const el = {
        tagName: "DIV",
        style_: { position: "static", overflowX: "hidden", overflowY: box.overflow },
        parentElement: body,
        scrollHeight: box.content,
        clientHeight: box.height,
        scrollWidth: 1,
        clientWidth: page.wide,
        scrollLeft: 0,
        get scrollTop() {
          return box.scrollTop;
        },
        getBoundingClientRect: () => ({ left: 0, right: page.wide, top: box.top - page.y, bottom: box.top - page.y + box.height, width: page.wide, height: box.height }),
        scrollTo: (to: { top: number }) => {
          page.log.push(`box:${String(Math.round(to.top))}`);
          box.scrollTop = Math.min(box.content - box.height, Math.max(0, to.top));
        },
        contains: () => false,
      };
      boxes.set(box, el);
      return el;
    };
    const imageEl = (image: FakeImage): object => {
      const known = els.get(image);
      if (known) return known;
      const el = {
        tagName: "IMG",
        alt: "치수표",
        style_: { position: "static" },
        get isConnected() {
          return image.isConnected;
        },
        get src() {
          return image.src;
        },
        get currentSrc() {
          return image.src;
        },
        get srcset() {
          return image.srcset;
        },
        get complete() {
          return image.loaded;
        },
        get naturalWidth() {
          return image.loaded ? image.natural : 0;
        },
        parentElement: image.box ? boxEl(image.box) : body,
        getBoundingClientRect: () => page.rectOf(image),
        contains: () => false,
      };
      els.set(image, el);
      return el;
    };
    const window = {
      innerWidth: page.wide,
      innerHeight: page.view,
      scrollX: 0,
      get scrollY() {
        return page.y;
      },
      get devicePixelRatio() {
        return page.ratio;
      },
      scrollTo: (to: { top: number }) => {
        page.y = Math.min(Math.max(0, page.height - page.view), Math.max(0, to.top));
        page.log.push(`step:${String(Math.round(page.y))}`);
      },
    };
    return vm.createContext({
      window,
      document: {
        documentElement: root,
        body,
        get images() {
          return page.images.filter((i) => i.isConnected).map(imageEl);
        },
        elementFromPoint: (x: number, y: number) => {
          if (x < 0 || y < 0 || x > page.wide || y > page.view) return null;
          const cover = page.covers.find((c) => c.top <= y && y < c.bottom);
          if (cover) {
            return {
              tagName: "DIV",
              style_: { position: cover.position, backgroundColor: "rgb(255, 255, 255)" },
              parentElement: body,
              contains: () => false,
              getBoundingClientRect: () => ({ top: cover.top, bottom: cover.bottom }),
            };
          }
          const hit = page.images.find((i) => {
            const r = page.rectOf(i);
            const inBox = !i.box || (i.box.top - page.y <= y && y < i.box.top - page.y + i.box.height);
            return i.isConnected && inBox && r.left <= x && x < r.right && r.top <= y && y < r.bottom;
          });
          return hit ? imageEl(hit) : body;
        },
      },
      getComputedStyle: (el: { style_?: object }) => el.style_ ?? { position: "static", overflowX: "visible", overflowY: "visible" },
    });
  }

  newWorld(): number {
    this.nextWorld += 1;
    this.worlds.set(this.nextWorld, this.world());
    return this.nextWorld;
  }

  run(contextId: number, expression: string): unknown {
    const context = this.worlds.get(contextId);
    if (!context) throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
    const arg = JSON.parse(expression.slice(expression.lastIndexOf("})(") + 3, -1)) as { op?: string };
    const replaced = this.onAnswer(arg.op ?? "screen");
    if (replaced !== undefined) return replaced;
    const value: unknown = vm.runInContext(expression, context);
    return JSON.parse(JSON.stringify(value));
  }

  capture(params: Record<string, unknown>): string {
    const clip = params["clip"] as Clip | undefined;
    if (!clip || (clip.width === 8 && clip.height === 8)) {
      this.log.push("frame");
      this.loadVisible();
      return "";
    }
    const middle = { x: clip.x + clip.width / 2, y: clip.y - this.y + clip.height / 2 };
    const index = this.images.findIndex((i) => {
      const r = this.rectOf(i);
      return r.left <= middle.x && middle.x < r.right && r.top <= middle.y && middle.y < r.bottom;
    });
    const image = this.images[index];
    const top = image ? this.rectOf(image).top + this.y : 0;
    const shot: Captured = {
      image: index,
      from: Math.round(clip.y - top),
      to: Math.round(clip.y - top + clip.height),
      pixels: [Math.round(clip.width * clip.scale * this.ratio), Math.round(clip.height * clip.scale * this.ratio)],
      src: image?.src ?? "",
    };
    // 화면 밖을 찍는 명령은 실제로는 빈 그림이다.
    if (clip.y < this.y - 1 || clip.y + clip.height > this.y + this.view + 1) throw new Error("captured outside the window");
    if (params["format"] === "jpeg") {
      this.captured.push(shot);
      this.log.push(`shot:${String(index)}`);
      this.shots += 1;
      this.onShot(this.shots);
    }
    return Buffer.from(JSON.stringify(shot)).toString("base64");
  }

  private loadVisible(): void {
    for (const image of this.images) {
      const r = this.rectOf(image);
      if (!image.never && r.bottom > 0 && r.top < this.view) image.loaded = true;
    }
  }

  /** 가짜 CDP 에 이 페이지와 빈 탭을 잇는다. */
  wire(cdp: FakeCdp, url: string): void {
    const blank = new Set<string>();
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "F", url } } }));
    cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: this.newWorld() }));
    cdp.handlers.set("Page.navigate", async () => ({ frameId: "F" }));
    cdp.handlers.set("Page.getNavigationHistory", async () => ({ currentIndex: 0, entries: [{ url, title: "A" }] }));
    cdp.handlers.set("Page.getLayoutMetrics", async () => ({
      cssVisualViewport: { pageX: 0, pageY: this.y, clientWidth: this.wide, clientHeight: this.view },
    }));
    let hidden = 0;
    const createTarget = cdp.handlers.get("Target.createTarget");
    cdp.handlers.set("Target.createTarget", async (params, sessionId) => {
      if (params["hidden"] !== true) return createTarget ? createTarget(params, sessionId) : { targetId: "target-window" };
      hidden += 1;
      blank.add(`session-hidden-${String(hidden)}`);
      return { targetId: `hidden-${String(hidden)}` };
    });
    cdp.handlers.set("Target.getTargetInfo", async () => ({ targetInfo: { type: this.hiddenType } }));
    cdp.handlers.set("Page.captureScreenshot", async (params, sessionId) => {
      if (sessionId !== undefined && blank.has(sessionId)) return { data: Buffer.from(this.sheet).toString("base64") };
      if (params["clip"] === undefined) return { data: pngOf(this.wide, this.view).toString("base64") };
      return { data: this.capture(params) };
    });
    cdp.handlers.set("Runtime.evaluate", async (params, sessionId) => {
      const expression = String(params["expression"]);
      if (sessionId !== undefined && blank.has(sessionId)) return { result: { value: this.drawSheet(expression) } };
      const settle = quietSettleAnswer(expression);
      if (settle !== undefined) return settle;
      if (expression.startsWith(READ_SCRIPT)) {
        return { result: { value: { title: "A", url, text: "page text", elements: [{ n: 1, kind: "link", label: "x" }], more: 0 } } };
      }
      if (expression.startsWith(IMAGES_SCRIPT) || expression.startsWith(SCREEN_SCRIPT)) {
        return { result: { value: this.run(Number(params["contextId"]), expression) } };
      }
      return { result: {} };
    });
  }

  private drawSheet(expression: string): unknown {
    if (!expression.startsWith(SHEET_SCRIPT)) throw new Error("another script ran in the blank tab");
    if (this.blankFails) throw new CdpError("protocol", "Runtime.evaluate", "no drawing");
    const arg = JSON.parse(expression.slice(SHEET_SCRIPT.length + 1, -1)) as { cells: Array<{ label: string; jpeg: string }> };
    this.log.push("sheet");
    this.sheet = JSON.stringify(
      arg.cells.map((cell) => ({ label: cell.label, ...(JSON.parse(Buffer.from(cell.jpeg, "base64").toString()) as Captured) })),
    );
    return { cells: arg.cells.length };
  }
}

function pngOf(width: number, height: number): Buffer {
  const head = Buffer.alloc(34);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}
