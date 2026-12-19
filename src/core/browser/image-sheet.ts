/**
 * core/browser/image-sheet.ts
 *
 * The rules of looking at a page's large images through `browser_screenshot` (T-1987): what the `images` argument may
 * say, how a tall image is cut into parts, how the small pictures are laid out on sheets and how large a chosen part is
 * pictured. Pure text and arithmetic; finding, scrolling to and capturing the images are the tool's.
 *
 * - **Why sheets first.** A product page can carry its facts only inside dozens of images with no alt text, so a list in
 *   words gives nothing to choose by. Measured on 37 real images (91,000 px):
 *   sheets then the chosen parts read the right values 3 of 3 times on haiku and sonnet for 16,000–19,000 picture tokens;
 *   picturing every screen took 59,000–64,000 and haiku missed every time.
 * - **Parts.** A part fits one screen with room to spare: at most three quarters of the window's height, and at most
 *   1.25 times the image's width, so it stays readable in a sheet's cell. The parts of an image are equal and leave no
 *   line out; a chosen part is pictured with `PART_OVERLAP` more above and below, so a line on the cut is whole in one.
 */

/** The smallest image that gets a number, in CSS pixels on the page. */
export const IMAGE_MIN_WIDTH = 300;
export const IMAGE_MIN_HEIGHT = 150;
export const PART_OVERLAP = 40;
const PART_VIEW_SHARE = 0.75;
const PART_WIDTH_RATIO = 1.25;

const COLUMNS = 5;
const ROWS = 4;
export const CELL_WIDTH = 240;
export const CELL_HEIGHT = 250;
export const LABEL_HEIGHT = 20;
const GAP_X = 10;
const GAP_Y = 4;
export const CELLS_PER_SHEET = COLUMNS * ROWS;
export const SHEET_WIDTH = COLUMNS * (CELL_WIDTH + GAP_X) - GAP_X;
/** Most sheets of one call. Less than the picture budget allows: the parts chosen next must still fit the conversation. */
export const SHEETS_MAX = 8;
export const CELLS_MAX = CELLS_PER_SHEET * SHEETS_MAX;

/** Part `part` (from 1) of image `image` (from 1). */
export interface ImagePart {
  readonly image: number;
  readonly part: number;
}

/** A value of `images`, read: the whole image when `part` is absent. */
export interface ImagePick {
  readonly image: number;
  readonly part?: number;
}

export type ImagesAsk =
  | { readonly kind: "sheets"; readonly from?: ImagePart }
  | { readonly kind: "picks"; readonly picks: readonly ImagePick[] }
  /** A value that goes alone came with others. */
  | { readonly kind: "not-alone" }
  | { readonly kind: "unknown"; readonly values: readonly string[] };

const VALUE = /^([1-9]\d{0,4})(?:\.([1-9]\d{0,4}))?(-)?$/;

/** Reads the `images` argument. Any value it does not know refuses the whole call, naming every such value. */
export function readImagesAsk(values: readonly string[]): ImagesAsk {
  const picks: ImagePick[] = [];
  const unknown: string[] = [];
  let sheets: { readonly from?: ImagePart } | undefined;
  for (const value of values) {
    if (value === "all") {
      sheets = {};
      continue;
    }
    const read = VALUE.exec(value);
    if (!read) {
      unknown.push(value);
      continue;
    }
    const image = Number(read[1]);
    const part = read[2] === undefined ? undefined : Number(read[2]);
    if (read[3] !== undefined) sheets = { from: { image, part: part ?? 1 } };
    else picks.push(part === undefined ? { image } : { image, part });
  }
  if (unknown.length > 0) return { kind: "unknown", values: unknown };
  if (sheets === undefined) return { kind: "picks", picks };
  return values.length > 1 ? { kind: "not-alone" } : { kind: "sheets", ...sheets };
}

/** How many parts an image shown at `width`×`height` has in a window `view` high. */
export function partCount(width: number, height: number, view: number): number {
  const most = Math.max(1, Math.min(view * PART_VIEW_SHARE, width * PART_WIDTH_RATIO));
  return Math.max(1, Math.ceil(height / most));
}

/** Where part `part` of `count` lies in an image `height` high, with `overlap` more on each side inside the image. */
export function partSpan(part: number, count: number, height: number, overlap = 0): { readonly top: number; readonly bottom: number } {
  return {
    top: Math.max(0, (height * (part - 1)) / count - overlap),
    bottom: Math.min(height, (height * part) / count + overlap),
  };
}

/** The label of a part: `13` for an image of one part, `13.2` otherwise. */
export function partLabel(at: ImagePart, count: number): string {
  return count === 1 ? String(at.image) : `${String(at.image)}.${String(at.part)}`;
}

/** The `images` value that makes the sheets go on from `at`. */
export function goOnFrom(at: ImagePart): string {
  return at.part === 1 ? `${String(at.image)}-` : `${String(at.image)}.${String(at.part)}-`;
}

/** The parts that come on each sheet, in order. */
export function sheetsOf<T>(cells: readonly T[]): T[][] {
  const sheets: T[][] = [];
  for (let i = 0; i < cells.length; i += CELLS_PER_SHEET) sheets.push(cells.slice(i, i + CELLS_PER_SHEET));
  return sheets;
}

/** The place of cell `index` (from 0) on its sheet, and the height of a sheet of `count` cells. */
export function cellPlace(index: number): { readonly x: number; readonly y: number } {
  return { x: (index % COLUMNS) * (CELL_WIDTH + GAP_X), y: Math.floor(index / COLUMNS) * (LABEL_HEIGHT + CELL_HEIGHT + GAP_Y) };
}
export function sheetHeight(count: number): number {
  return Math.ceil(count / COLUMNS) * (LABEL_HEIGHT + CELL_HEIGHT + GAP_Y);
}

/** The size, in whole picture pixels, a part gets in a cell: as large as fits, its shape kept. */
export function cellSize(width: number, height: number): { readonly width: number; readonly height: number } {
  const scale = Math.min(CELL_WIDTH / width, CELL_HEIGHT / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Chrome's capture scale for a chosen part: the picture is `size × scale × pixelRatio` pixels. Its long side stays
 * within `longEdge`, and it is never larger than the image's own pixels — enlarging adds tokens, not detail.
 */
export function partScale(input: {
  readonly width: number;
  readonly height: number;
  readonly imageWidth: number;
  readonly naturalWidth: number;
  readonly pixelRatio: number;
  readonly longEdge: number;
}): number {
  const { width, height, imageWidth, naturalWidth, pixelRatio, longEdge } = input;
  const perCssPixel = Math.min(pixelRatio, naturalWidth / imageWidth, longEdge / Math.max(width, height));
  return perCssPixel / pixelRatio;
}

/** `1-3, 7, 9-10` for a sorted list of image numbers; labels of parts are listed as they are. */
export function shortLabels(labels: readonly string[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < labels.length) {
    let j = i;
    while (j + 1 < labels.length && isWhole(labels[j]) && isWhole(labels[j + 1]) && Number(labels[j + 1]) === Number(labels[j]) + 1) j += 1;
    const first = labels[i] ?? "";
    out.push(j - i >= 2 ? `${first}-${labels[j] ?? ""}` : labels.slice(i, j + 1).join(", "));
    i = j + 1;
  }
  return out.join(", ");
}

function isWhole(label: string | undefined): boolean {
  return label !== undefined && /^\d+$/.test(label);
}
