/**
 * tmux `capture-pane -e` 의 글을 칸(글자 + 색·굵기)으로 읽는다(T-2170). 이스케이프 문자열은 뒤에 글이 있는지에 따라 달라지고
 * 색 상태가 줄을 넘어가므로, 화면에 보이는 것을 비교하려면 칸으로 읽어야 한다. tmux 가 내는 SGR 만 안다.
 */
import stringWidth from "string-width";

/** 한 칸. `style` 은 색·굵기(기본이면 빈 글). 두 칸 글자의 둘째 칸은 `char` 가 빈 글이다. */
export interface Cell {
  readonly char: string;
  readonly style: string;
}

const SGR = /^\u001b\[([0-9;]*)m/;

interface Style {
  bold: boolean;
  dim: boolean;
  fg: string;
  bg: string;
}

const plain = (): Style => ({ bold: false, dim: false, fg: "", bg: "" });

function apply(style: Style, params: string): void {
  const codes = params === "" ? [0] : params.split(";").map(Number);
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i]!;
    if (code === 0) Object.assign(style, plain());
    else if (code === 1) style.bold = true;
    else if (code === 2) style.dim = true;
    else if (code === 22) style.bold = style.dim = false;
    else if (code === 39) style.fg = "";
    else if (code === 49) style.bg = "";
    else if (code === 38 || code === 48) {
      const length = codes[i + 1] === 2 ? 5 : 3;
      style[code === 38 ? "fg" : "bg"] = codes.slice(i, i + length).join(";");
      i += length - 1;
    } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) style.fg = String(code);
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) style.bg = String(code);
  }
}

const styleOf = ({ bold, dim, fg, bg }: Style): string => [bold ? "1" : "", dim ? "2" : "", fg, bg].filter((part) => part !== "").join("/");

/** 화면의 줄마다 칸. 색 상태는 다음 줄로 이어진다. */
export function screenCells(captured: string): Cell[][] {
  const style = plain();
  return captured.split("\n").map((line) => {
    const cells: Cell[] = [];
    let rest = line;
    while (rest !== "") {
      const escape = SGR.exec(rest);
      if (escape !== null) {
        apply(style, escape[1]!);
        rest = rest.slice(escape[0].length);
        continue;
      }
      const char = String.fromCodePoint(rest.codePointAt(0)!);
      rest = rest.slice(char.length);
      cells.push({ char, style: styleOf(style) });
      if (stringWidth(char) === 2) cells.push({ char: "", style: styleOf(style) });
    }
    return cells;
  });
}

/** 그림이 차지하는 칸(왼쪽 한 칸 + 10칸)과 옆 글이 시작하는 칸(두 칸 뒤). */
const FACE_CELLS = 11;
const BESIDE_AT = FACE_CELLS + 2;
export const FACE_ROWS = 4;

export const faceCells = (rows: readonly Cell[][]): Cell[][] => rows.slice(0, FACE_ROWS).map((row) => row.slice(0, FACE_CELLS));

export const textOf = (cells: readonly Cell[]): string => cells.map((cell) => cell.char).join("");

/**
 * `gateway status` 화면에서 이름 줄부터 네 줄 — 얼굴의 칸과 옆에 붙은 글. 이름 줄이 없으면 던진다.
 */
export function statusFaceOf(captured: string, name: string): { face: Cell[][]; beside: string[] } {
  const rows = screenCells(captured);
  const first = rows.findIndex((row) => textOf(row.slice(BESIDE_AT)).startsWith(name));
  if (first < 0) throw new Error(`얼굴 옆 이름 줄(${name})이 화면에 없다:\n${captured}`);
  const drawn = rows.slice(first, first + FACE_ROWS);
  return { face: faceCells(drawn), beside: drawn.map((row) => textOf(row.slice(BESIDE_AT)).trimEnd()) };
}
