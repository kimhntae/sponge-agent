/**
 * adapters/channels/cli/character-art.ts — The logo character as terminal text (T-2084). Pure: the grids, how one
 * becomes colored runs, and when a terminal can show it. `components/PixelArt.tsx` draws the runs.
 *
 * How: a half block (`▀`) shows two pixels in one cell, the upper as its text color and the lower as its background,
 * so a grid of 10 × 8 takes 10 cells × 4 rows. Without color only the blocks would remain, hence `canShowCharacter`.
 *
 * Two sizes, both wider than tall because a terminal cell is usually taller than 1:2 (a square grid came out
 * stretched: a 16 × 38 px cell made it 19% too tall). The small one (10 × 8) stands beside a few lines of text; the
 * large one (14 × 12, with arms) beside the setup wizard's six-row name. One letter is one pixel
 * (`CHARACTER_COLOR`), `.` is transparent. The originals are in the logo folder; a test keeps the two alike.
 */
import { CHARACTER_COLOR } from "./theme.js";

const SMALL_ABOVE_SCREEN: readonly string[] = [".GGGGGGGG.", "gggggggggg"];
const SMALL_BELOW_SCREEN: readonly string[] = ["YYYYYYYoYY", ".YY....YY."];

/** What the small character's screen shows: four rows of eight pixels. */
export const SMALL_SCREENS = {
  idle: ["KKKKKKKK", "KMKKKKMK", "KMKKKKMK", "KKKMMKKK"],
  /** Setup saved the settings and applied them. */
  happy: ["KKMKKMKK", "KKKKKKKK", "KMKKKKMK", "KKMMMMKK"],
  /** Setup saved the settings but could not apply the run mode. */
  sad: ["KMKKKKMK", "KKKKKKBK", "KKKMMKKK", "KKMKKMKK"],
  idleBlink: ["KKKKKKKK", "KKKKKKKK", "KMKKKKMK", "KKKMMKKK"],
  /** The first chat on this machine: a smile, and now and then the letters HI. */
  hello: ["KMKKKKMK", "KMKKKKMK", "KKMMMMKK", "KKKMMKKK"],
  helloBlink: ["KKKKKKKK", "KMKKKKMK", "KKMMMMKK", "KKKMMKKK"],
  hi: ["KMKMKKMK", "KMMMKKMK", "KMKMKKMK", "KKKKKKKK"],
  /** A connection warning is drawn under the banner: an exclamation mark, and its dimmed half of the blink. */
  alert: ["KKKRRKKK", "KKKRRKKK", "KKKKKKKK", "KKKRRKKK"],
  alertDim: ["KKKrrKKK", "KKKrrKKK", "KKKKKKKK", "KKKrrKKK"],
} as const;

/** The small character with `screen` on it: 10 × 8 pixels, four terminal rows. */
export function smallCharacter(screen: readonly string[]): readonly string[] {
  return [...SMALL_ABOVE_SCREEN, ...screen.map((row) => `Y${row}Y`), ...SMALL_BELOW_SCREEN];
}

/** The start banner's character on an ordinary start. */
export const BANNER_CHARACTER: readonly string[] = smallCharacter(SMALL_SCREENS.idle);

/** The large character around its screen; `@` stands for one screen row. The outermost columns are for the arms. */
const LARGE_BODY: readonly string[] = [
  "..GllGGGGGGG..",
  ".gggggggggggg.",
  ".YYYYYYYYYYYY.",
  ".YK@KY.",
  ".YK@KY.",
  ".YK@KY.",
  ".YK@KY.",
  ".oK@Ko.",
  ".YYYYYYYYYYYY.",
  ".YooYYYYYYoYo.",
  ".oYYooooooYYo.",
  "..YY......YY..",
];
const LARGE_SCREEN_TOP = 3;
/** Rows where an arm fills the outermost column. The left arm hangs down. */
const LEFT_ARM_ROWS: readonly number[] = [5, 6];
/** The right arm is raised; a wave moves it between the two. */
export type RightArm = "up" | "high";
const RIGHT_ARM_ROWS: Readonly<Record<RightArm, readonly number[]>> = { up: [2, 3, 4], high: [1, 2, 3] };

/** What the large character's screen shows: five rows of eight pixels. */
export const LARGE_SCREENS = {
  hello: ["KKKKKKKK", "KMKKKKMK", "KMKKKKMK", "KKMMMMKK", "KKKMMKKK"],
  helloBlink: ["KKKKKKKK", "KKKKKKKK", "KMKKKKMK", "KKMMMMKK", "KKKMMKKK"],
} as const;

/** The large character with `screen` on it and its right arm at `rightArm`: 14 × 12 pixels, six terminal rows. */
export function largeCharacter(screen: readonly string[], rightArm: RightArm): readonly string[] {
  return LARGE_BODY.map((row, y) => {
    const filled = row.replace("@", screen[y - LARGE_SCREEN_TOP] ?? "");
    const left = LEFT_ARM_ROWS.includes(y) ? "Y" : filled.slice(0, 1);
    const right = RIGHT_ARM_ROWS[rightArm].includes(y) ? "Y" : filled.slice(-1);
    return `${left}${filled.slice(1, -1)}${right}`;
  });
}

/** Neighboring cells with the same colors, drawn as one piece of text. */
export type PixelRun = { readonly text: string; readonly color?: string; readonly backgroundColor?: string };

function pixelColor(letter: string): string | undefined {
  if (letter === ".") return undefined;
  const entry = Object.entries(CHARACTER_COLOR).find(([key]) => key === letter);
  if (entry === undefined) throw new Error(`unknown pixel color letter: ${letter}`);
  return entry[1];
}

/** One cell from its upper and lower pixel. A cell of one color needs no background: `█` covers it. */
function cell(upper: string | undefined, lower: string | undefined): { char: string; color?: string; backgroundColor?: string } {
  if (upper === undefined) return lower === undefined ? { char: " " } : { char: "▄", color: lower };
  if (lower === undefined) return { char: "▀", color: upper };
  return upper === lower ? { char: "█", color: upper } : { char: "▀", color: upper, backgroundColor: lower };
}

/** The terminal rows of `grid`, two pixel rows each. The grid must have an even number of equally long rows. */
export function pixelRows(grid: readonly string[]): PixelRun[][] {
  const rows: PixelRun[][] = [];
  for (let y = 0; y < grid.length; y += 2) {
    const upper = grid[y] ?? "";
    const lower = grid[y + 1] ?? "";
    if (upper.length !== lower.length) throw new Error(`pixel rows ${y} and ${y + 1} differ in length`);
    const runs: PixelRun[] = [];
    for (const [x, letter] of [...upper].entries()) {
      const { char, ...colors } = cell(pixelColor(letter), pixelColor(lower[x] ?? "."));
      const last = runs.at(-1);
      if (last !== undefined && last.text.endsWith(char) && last.color === colors.color && last.backgroundColor === colors.backgroundColor) {
        runs[runs.length - 1] = { ...last, text: last.text + char };
      } else {
        runs.push({ text: char, ...colors });
      }
    }
    rows.push(runs);
  }
  return rows;
}

/** The colors a terminal needs: below 256 the fixed colors fall on theme colors and the picture breaks up. */
const MIN_COLOR_DEPTH = 8;

/** Whether `stdout` shows the character's colors. `getColorDepth` (Node) already honors `NO_COLOR`; a pipe has none. */
export function canShowCharacter(stdout: { getColorDepth?: () => number }): boolean {
  return (stdout.getColorDepth?.() ?? 1) >= MIN_COLOR_DEPTH;
}
