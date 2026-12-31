/**
 * adapters/tools/browser/page-images.ts
 *
 * Looks at a page's large images for `browser_screenshot` (T-1987): all of them as small numbered pictures on sheets, or
 * the chosen ones large. The rules are `core/browser/image-sheet.ts`; the page side is `IMAGES_SCRIPT`.
 *
 * - **Only what the page already shows.** Every picture is a capture of the window as Chrome drew it. No image is fetched
 *   and no address or byte of one reaches the result, so nothing new is asked for (spec PM-26) and the WebP and GIF files
 *   shops use need no conversion.
 * - **Sheets.** The window goes down the whole page once, so lazy images load; the large images get their numbers; each is
 *   brought into view part by part and captured small; the small pictures are laid out in the fleet's blank tab. One
 *   capture of the whole page is not an option: it left most lazy images empty and hung the window (T-1979).
 * - **The right image or none.** The number is tied to the element. After each capture the place is asked again: when it
 *   is not where it was, the capture is taken once more, and the second time the part is left out as `moving`.
 * - **Nothing left out in silence.** Every part that has no picture is in `missed` with its reason.
 * - **The window ends where it stood**, inner boxes included, after a failure or a cancelled run too.
 */
import { parseRuntimeValue, parseScreenshot } from "../../../contracts/browser/cdp-results.js";
import {
  parseImageCounts,
  parseImageLook,
  parseImagesStarted,
  parseScreenView,
  parseSheetDrawn,
  type IMAGE_MISSES,
  type ImageCounts,
  type ImageShown,
  type ScreenView,
} from "../../../contracts/tools/browser.js";
import { errorMessage } from "../../../contracts/errors.js";
import {
  CELL_WIDTH,
  CELLS_MAX,
  IMAGE_MIN_HEIGHT,
  IMAGE_MIN_WIDTH,
  LABEL_HEIGHT,
  PART_OVERLAP,
  SHEET_WIDTH,
  cellPlace,
  cellSize,
  goOnFrom,
  partCount,
  partLabel,
  partScale,
  partSpan,
  sheetHeight,
  sheetsOf,
  type ImagePart,
  type ImagePick,
} from "../../../core/browser/image-sheet.js";
import { fitsBudget, pictureTokens } from "../../../core/tools/picture-tokens.js";
import { CdpError, unexpectedAnswer } from "../../../platform/browser/cdp.js";
import type { BlankTab, BrowserTab } from "../../../platform/browser/fleet.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { IMAGES_SCRIPT, SCREEN_SCRIPT, SHEET_SCRIPT, callScript } from "./page-scripts.js";
import { WalkAborted } from "./walk-aborted.js";

/**
 * Going down the page: steps of this share of the screen, with this pause at each. At 0.08 s a step a real shop page
 * once ended up with no images at all; at 0.3 s (pause and drawn frame together) it was whole every time (measured).
 * The most steps keep a page that grows forever from holding the window.
 */
const STEP_SHARE = 0.9;
const STEP_PAUSE_MS = 200;
export const STEPS_MAX = 150;
/** Waiting for one image to load, and for all of a call's images together. */
const LOAD_POLL_MS = 100;
const LOAD_WAIT_MS = 2_000;
const LOAD_WAIT_ALL_MS = 20_000;
const JPEG_QUALITY = 80;
/** What is brought into view to learn an image's size: a sliver of its top, which fits a screen however tall it is. */
const TOP_SLIVER = { top: 0, bottom: 0.001, pad: 0 } as const;

/** Why a numbered image or part has no picture. */
export type ImageMiss = Exclude<(typeof IMAGE_MISSES)[number], "none"> | "moving" | "budget";
export type MissedImages = ReadonlyMap<ImageMiss, readonly string[]>;

export interface ImagePicture {
  readonly jpeg: string;
  /** The same picture at full size, when it is to be kept. */
  readonly png?: Buffer;
}

export interface ImageSheets {
  readonly sheets: readonly ImagePicture[];
  /** Why the sheets could not be drawn; the images are numbered all the same. */
  readonly undrawn?: string;
  /** The images that have a small picture: number, size on the page, parts. */
  readonly images: readonly { readonly n: number; readonly width: number; readonly height: number; readonly parts: number }[];
  readonly counts: ImageCounts;
  readonly missed: MissedImages;
  /** The `images` value that goes on from the first part that found no room. */
  readonly next?: string;
  /** Where the look down the page stopped, when that was not its end. */
  readonly stoppedAt?: number;
}

export interface ChosenImages {
  readonly pictures: readonly (ImagePicture & { readonly label: string })[];
  readonly missed: MissedImages;
}

export interface PageImagesWindow {
  readonly tab: BrowserTab;
  /** The world the numbers live in. */
  readonly world: number;
  readonly signal: AbortSignal;
  readonly keep: boolean;
}

export interface PageImagesDeps {
  readonly evaluate: (tab: BrowserTab, contextId: number, expression: string) => Promise<unknown>;
  readonly wait: (ms: number) => Promise<void>;
  readonly timeoutMs: number;
  readonly longEdge: number;
  readonly logger?: StructuredLogger;
}

interface Span {
  readonly n: number;
  readonly top: number;
  readonly bottom: number;
  readonly pad: number;
}

interface Cell {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly jpeg: string;
}

export class PageImages {
  private waitLeftMs = LOAD_WAIT_ALL_MS;
  private readonly missed = new Map<ImageMiss, string[]>();

  /** One object per call: it carries what the call has left to wait and what it left out. */
  constructor(
    private readonly deps: PageImagesDeps,
    private readonly window: PageImagesWindow,
  ) {}

  /** The sheets, from the first image or from `from`; `undefined` when `from` is given and the page has no numbers. */
  sheets(from: ImagePart | undefined): Promise<ImageSheets | undefined> {
    return this.inPlace(from === undefined, async () => {
      const stoppedAt = from === undefined ? await this.lookDown() : undefined;
      let counts = await this.number();
      const images: { n: number; width: number; height: number; parts: number }[] = [];
      const cells: Cell[] = [];
      let next: string | undefined;
      if (from !== undefined && from.image > counts.count) this.miss("unknown", String(from.image));
      // An image can appear while the others are brought into view; it then has the next number and its turn comes too.
      for (let n = from?.image ?? 1; n <= counts.count && next === undefined; n += 1) {
        const image = await this.measure(n);
        if (image !== undefined) {
          const parts = partCount(image.imageWidth, image.imageHeight, image.view);
          images.push({ n, width: Math.round(image.imageWidth), height: Math.round(image.imageHeight), parts });
          for (let part = from?.image === n ? from.part : 1; part <= parts; part += 1) {
            if (cells.length === CELLS_MAX) {
              next = goOnFrom({ image: n, part });
              break;
            }
            const label = partLabel({ image: n, part }, parts);
            const cell = await this.small({ n, pad: 0, ...shares(part, parts) }, label);
            if (cell !== undefined) cells.push(cell);
          }
        }
        if (n === counts.count) counts = { ...counts, count: (await this.number()).count };
      }
      const drawn = await this.draw(cells);
      return {
        ...drawn,
        images,
        counts,
        missed: this.missed,
        ...(next !== undefined ? { next } : {}),
        ...(stoppedAt !== undefined ? { stoppedAt } : {}),
      };
    });
  }

  /** The chosen images large, in the order asked; `undefined` when the page has no numbers. */
  chosen(picks: readonly ImagePick[]): Promise<ChosenImages | undefined> {
    return this.inPlace(false, async () => {
      const pictures: (ImagePicture & { label: string })[] = [];
      let spent = 0;
      let full = false;
      for (const pick of picks) {
        const image = await this.look({ n: pick.image, ...TOP_SLIVER }, false, String(pick.image));
        if (image === undefined) continue;
        const parts = partCount(image.imageWidth, image.imageHeight, image.view);
        if (pick.part !== undefined && pick.part > parts) {
          this.miss("unknown", `${String(pick.image)}.${String(pick.part)}`);
          continue;
        }
        for (let part = pick.part ?? 1; part <= (pick.part ?? parts); part += 1) {
          const label = partLabel({ image: pick.image, part }, parts);
          if (full) {
            this.miss("budget", label);
            continue;
          }
          const span = { n: pick.image, pad: PART_OVERLAP, ...shares(part, parts) };
          const at = await this.look(span, false, label);
          if (at === undefined) continue;
          const size = { width: at.width, height: at.height, imageWidth: at.imageWidth, naturalWidth: at.naturalWidth, pixelRatio: at.pixelRatio };
          const scale = partScale({ ...size, longEdge: this.deps.longEdge });
          const pixels = scale * at.pixelRatio;
          const tokens = pictureTokens(Math.round(at.width * pixels), Math.round(at.height * pixels));
          if (!fitsBudget(spent, tokens)) {
            full = true;
            this.miss("budget", label);
            continue;
          }
          const picture = await this.picture(span, at, () => scale, label);
          if (picture === undefined) continue;
          spent += tokens;
          pictures.push({ label, ...picture });
        }
      }
      return { pictures, missed: this.missed };
    });
  }

  /** Runs `work` and puts the window back where it stood, whatever happens. Without numbers it does nothing. */
  private async inPlace<T>(create: boolean, work: () => Promise<T>): Promise<T | undefined> {
    this.checkAborted();
    const started = parseImagesStarted(await this.ask({ op: "start", create }));
    if (!started.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected image answer");
    if (started.value.state === "none") return undefined;
    try {
      return await work();
    } finally {
      await this.home();
    }
  }

  private async home(): Promise<void> {
    try {
      await this.ask({ op: "home" });
    } catch (error) {
      if (!(error instanceof CdpError)) throw error;
      // The page moved on or the window is gone: there is no place to go back to, and the result is settled already.
      this.deps.logger?.info("browser.images.place_not_restored", { kind: error.kind });
    }
  }

  /** Goes down the page so its lazy images load. Returns where it stopped when that was not the end. */
  private async lookDown(): Promise<number | undefined> {
    let at = await this.screen(0);
    for (let step = 0; ; step += 1) {
      await this.drawFrame(at.y);
      await this.pause(STEP_PAUSE_MS);
      const now = await this.screen();
      if (now.y >= now.max - 1) return undefined;
      if (step >= STEPS_MAX) return Math.round(now.y + now.view);
      at = await this.screen(Math.min(now.max, now.y + Math.max(1, Math.floor(now.view * STEP_SHARE))));
      if (at.y <= now.y) return Math.round(now.y + now.view);
    }
  }

  private async screen(to?: number): Promise<ScreenView> {
    this.checkAborted();
    const view = parseScreenView(await this.evaluate(callScript(SCREEN_SCRIPT, to === undefined ? {} : { to })));
    if (!view.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected screen measure");
    return view.value;
  }

  private async number(): Promise<ImageCounts> {
    this.checkAborted();
    const counts = parseImageCounts(await this.ask({ op: "number", minWidth: IMAGE_MIN_WIDTH, minHeight: IMAGE_MIN_HEIGHT }));
    if (!counts.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected image count");
    return counts.value;
  }

  /** The image's size once it has loaded, kept as what its number stands for from now on. */
  private measure(n: number): Promise<ImageShown | undefined> {
    return this.look({ n, ...TOP_SLIVER }, true, String(n));
  }

  /**
   * Brings the span into view and waits until it is loaded and still; `undefined` (and noted in `missed`) when it cannot
   * be pictured. Asked at least twice: a page that fills in an image's source as it comes into view has the old one on
   * the first look.
   */
  private async look(span: Span, mark: boolean, label: string): Promise<ImageShown | undefined> {
    let waited = 0;
    for (;;) {
      const look = await this.askLook(span, mark);
      if (look.state === "shown" && look.steady) return look;
      if (look.state !== "shown" && look.state !== "loading") {
        this.miss(look.state === "none" ? "changed" : look.state, label);
        return undefined;
      }
      if (look.state === "loading") {
        if (waited >= LOAD_WAIT_MS || this.waitLeftMs < LOAD_POLL_MS) {
          this.miss("loading", label);
          return undefined;
        }
        await this.drawFrame(undefined);
        await this.pause(LOAD_POLL_MS);
        waited += LOAD_POLL_MS;
        this.waitLeftMs -= LOAD_POLL_MS;
      } else if (waited >= LOAD_WAIT_MS) {
        this.miss("moving", label);
        return undefined;
      } else {
        // Counted without a wait, so an image that never holds still ends too.
        waited += LOAD_POLL_MS;
      }
    }
  }

  private async askLook(span: Span, mark: boolean) {
    this.checkAborted();
    const look = parseImageLook(await this.ask({ op: "show", ...span, mark }));
    if (!look.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected image place");
    return look.value;
  }

  private async small(span: Span, label: string): Promise<Cell | undefined> {
    const at = await this.look(span, false, label);
    if (at === undefined) return undefined;
    const size = cellSize(at.width, at.height);
    const picture = await this.picture(span, at, (now) => size.width / now.width / now.pixelRatio, label, false);
    return picture === undefined ? undefined : { label, ...size, jpeg: picture.jpeg };
  }

  /** Captures the span at `first`, and asks after it whether that is still its place; one more try when it is not. */
  private async picture(
    span: Span,
    first: ImageShown,
    scaleOf: (at: ImageShown) => number,
    label: string,
    keep = this.window.keep,
  ): Promise<ImagePicture | undefined> {
    let at = first;
    for (let attempt = 1; ; attempt += 1) {
      this.checkAborted();
      const clip = { x: at.x, y: at.y, width: at.width, height: at.height };
      const jpeg = await this.capture({ format: "jpeg", quality: JPEG_QUALITY, clip: { ...clip, scale: scaleOf(at) } });
      const png = keep ? Buffer.from(await this.capture({ format: "png", clip: { ...clip, scale: 1 } }), "base64") : undefined;
      const after = await this.askLook(span, false);
      if (after.state === "shown" && samePlace(at, after)) return png === undefined ? { jpeg } : { jpeg, png };
      if (after.state !== "shown" && after.state !== "loading") {
        this.miss(after.state === "none" ? "changed" : after.state, label);
        return undefined;
      }
      if (attempt === 2 || after.state !== "shown") {
        this.miss("moving", label);
        return undefined;
      }
      at = after;
    }
  }

  private async capture(params: Record<string, unknown>, tab: Pick<BrowserTab, "send"> = this.window.tab): Promise<string> {
    const shot = parseScreenshot(await tab.send("Page.captureScreenshot", params, this.deps.timeoutMs));
    if (!shot.ok) throw unexpectedAnswer("Page.captureScreenshot", "unexpected result");
    return shot.value.data;
  }

  /** Lays the small pictures out on sheets in a tab of their own. A failure there leaves the numbers usable. */
  private async draw(cells: readonly Cell[]): Promise<Pick<ImageSheets, "sheets" | "undrawn">> {
    if (cells.length === 0) return { sheets: [] };
    this.checkAborted();
    try {
      return await this.window.tab.withBlankTab(async (blank) => {
        const sheets: ImagePicture[] = [];
        for (const group of sheetsOf(cells)) {
          this.checkAborted();
          sheets.push(await this.sheet(blank, group));
        }
        return { sheets };
      });
    } catch (error) {
      if (!(error instanceof CdpError) || error.kind === "closed") throw error;
      const detail = errorMessage(error);
      this.deps.logger?.warn("browser.images.sheet_failed", { detail });
      return { sheets: [], undrawn: detail };
    }
  }

  private async sheet(blank: BlankTab, group: readonly Cell[]): Promise<ImagePicture> {
    // The tab has no window, so no size of its own: without one the capture shows its left half only (measured).
    const screen = { width: SHEET_WIDTH, height: sheetHeight(group.length), deviceScaleFactor: 1, mobile: false };
    await blank.send("Emulation.setDeviceMetricsOverride", screen, this.deps.timeoutMs);
    const cells = group.map((cell, i) => ({ ...cell, ...cellPlace(i) }));
    const expression = callScript(SHEET_SCRIPT, { cells, cellWidth: CELL_WIDTH, labelHeight: LABEL_HEIGHT });
    const answer = parseRuntimeValue(
      await blank.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, this.deps.timeoutMs),
    );
    if (!answer.ok || answer.value.exceptionDetails) throw unexpectedAnswer("Runtime.evaluate", "the sheet was not laid out");
    const drawn = parseSheetDrawn(answer.value.result.value);
    if (!drawn.ok || drawn.value.cells !== group.length) throw unexpectedAnswer("Runtime.evaluate", "unexpected sheet answer");
    const clip = { x: 0, y: 0, width: screen.width, height: screen.height, scale: 1 };
    const jpeg = await this.capture({ format: "jpeg", quality: JPEG_QUALITY, clip }, blank);
    if (!this.window.keep) return { jpeg };
    return { jpeg, png: Buffer.from(await this.capture({ format: "png", clip }, blank), "base64") };
  }

  /** A capture of a few pixels, thrown away: a hidden window loads no lazy image until a frame is drawn (T-1979). */
  private async drawFrame(y: number | undefined): Promise<void> {
    const at = y ?? (await this.screen()).y;
    this.checkAborted();
    await this.capture({ format: "jpeg", quality: 10, clip: { x: 0, y: at, width: 8, height: 8, scale: 1 } });
  }

  private async pause(ms: number): Promise<void> {
    await this.deps.wait(ms);
    this.checkAborted();
  }

  private ask(arg: Record<string, unknown>): Promise<unknown> {
    return this.evaluate(callScript(IMAGES_SCRIPT, arg));
  }

  private evaluate(expression: string): Promise<unknown> {
    return this.deps.evaluate(this.window.tab, this.window.world, expression);
  }

  private miss(reason: ImageMiss, label: string): void {
    const labels = this.missed.get(reason);
    if (labels) labels.push(label);
    else this.missed.set(reason, [label]);
  }

  private checkAborted(): void {
    if (this.window.signal.aborted) throw new WalkAborted();
  }
}

/** The span of a part as shares of the image's height. */
function shares(part: number, parts: number): { readonly top: number; readonly bottom: number } {
  return partSpan(part, parts, 1);
}

function samePlace(a: ImageShown, b: ImageShown): boolean {
  return Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1;
}
