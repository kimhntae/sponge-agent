/**
 * A small terminal: feed it what a program writes and read the screen and the scrollback back (T-2182).
 *
 * Counting text in the written bytes cannot tell copies apart — a live frame is rewritten on every tick — so a test
 * about what is left behind needs the screen itself. It knows only what Ink and the CLI write: text with line feeds,
 * cursor moves, line/screen/scrollback erasing. Colours and modes are skipped; anything else throws, so an unknown
 * sequence cannot pass as "nothing happened". A line feed also returns the carriage, as a terminal's line discipline does.
 */
import stringWidth from "string-width";

// eslint-disable-next-line no-control-regex
const TOKEN = /\u001b\[([?>=<]?)([0-9;:]*)([A-Za-z])|\r|\n|[^\u001b\r\n]+/gu;
const segmenter = new Intl.Segmenter();

export class TerminalScreen {
  private readonly scrolled: string[][] = [];
  private lines: string[][] = [[]];
  private row = 0;
  private col = 0;

  constructor(private rows: number, private readonly columns: number) {}

  write(data: string): void {
    let consumed = 0;
    for (const match of data.matchAll(TOKEN)) {
      if (match.index !== consumed) break;
      consumed += match[0].length;
      if (match[3] !== undefined) this.control(match[1] ?? "", match[2] ?? "", match[3]);
      else if (match[0] === "\r") this.col = 0;
      else if (match[0] === "\n") this.lineFeed();
      else this.print(match[0]);
    }
    if (consumed !== data.length) throw new Error(`terminal-screen: cannot read ${JSON.stringify(data.slice(consumed, consumed + 20))}`);
  }

  /** Changes the height the way tmux does: a shrink pushes the top away, a growth pulls the scrollback back. */
  resizeRows(rows: number): void {
    while (this.row >= rows) this.scrollUp();
    this.lines.length = Math.min(this.lines.length, rows);
    for (let added = this.rows; added < rows && this.scrolled.length > 0; added++) {
      this.lines.unshift(this.scrolled.pop()!);
      this.row++;
    }
    this.rows = rows;
  }

  screen(): string[] {
    return this.lines.map(text);
  }

  scrollback(): string[] {
    return this.scrolled.map(text);
  }

  /** Everything the user can see by scrolling up. */
  all(): string[] {
    return [...this.scrollback(), ...this.screen()];
  }

  private print(chunk: string): void {
    for (const { segment } of segmenter.segment(chunk)) {
      const width = stringWidth(segment);
      if (width === 0) continue;
      if (this.col + width > this.columns) this.lineFeed();
      const line = this.line();
      while (line.length < this.col) line.push(" ");
      line[this.col] = segment;
      if (width === 2) line[this.col + 1] = "";
      this.col += width;
    }
  }

  private lineFeed(): void {
    this.col = 0;
    this.row++;
    if (this.row === this.rows) this.scrollUp();
    this.line();
  }

  private scrollUp(): void {
    this.scrolled.push(this.lines.shift() ?? []);
    this.row--;
  }

  private line(): string[] {
    while (this.lines.length <= this.row) this.lines.push([]);
    return this.lines[this.row]!;
  }

  private control(prefix: string, args: string, final: string): void {
    // Private modes (cursor, paste, synchronized output, keyboard protocol) and colours change nothing we read.
    if (prefix !== "" || final === "m") return;
    const [first, second] = args.split(";").map((part) => (part === "" ? undefined : Number(part)));
    const count = first ?? 1;
    switch (final) {
      case "A": this.row = Math.max(0, this.row - count); return;
      case "B": this.row = Math.min(this.rows - 1, this.row + count); return;
      case "C": this.col = Math.min(this.columns - 1, this.col + count); return;
      case "D": this.col = Math.max(0, this.col - count); return;
      case "E": this.row = Math.min(this.rows - 1, this.row + count); this.col = 0; return;
      case "G": this.col = count - 1; return;
      case "H": this.row = Math.min(this.rows, count) - 1; this.col = (second ?? 1) - 1; return;
      case "J":
        if ((first ?? 0) === 0) {
          this.line().length = Math.min(this.line().length, this.col);
          this.lines.length = this.row + 1;
          return;
        }
        if (first === 2) { this.lines = [[]]; return; }
        if (first === 3) { this.scrolled.length = 0; return; }
        break;
      case "K":
        if ((first ?? 0) === 0) { this.line().length = Math.min(this.line().length, this.col); return; }
        if (first === 2) { this.line().length = 0; return; }
        break;
    }
    throw new Error(`terminal-screen: unknown sequence ESC[${prefix}${args}${final}`);
  }
}

function text(cells: string[]): string {
  return Array.from(cells, (cell) => cell ?? " ").join("").trimEnd();
}
