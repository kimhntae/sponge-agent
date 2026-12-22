/** 캐릭터 도트판 → 터미널 글자 (T-2084). */
import { describe, expect, it } from "vitest";
import {
  BANNER_CHARACTER,
  LARGE_SCREENS,
  SMALL_SCREENS,
  CHARACTER_MIN_COLUMNS,
  ansiName,
  ansiRows,
  ansiRowsBeside,
  canShowCharacter,
  fitsBesideCharacter,
  largeCharacter,
  pixelRows,
  smallCharacter,
} from "../../../../src/adapters/channels/cli/character-art.js";
import { BANNER_FRAMES, WELCOME_FRAMES, bannerFaceOf } from "../../../../src/adapters/channels/cli/character-motion.js";
import { CHARACTER_COLOR as C, COLOR } from "../../../../src/adapters/channels/cli/theme.js";

describe("pixelRows", () => {
  it("위아래 도트 둘을 한 칸으로 — 위는 글자색, 아래는 배경색", () => {
    expect(pixelRows(["G", "Y"])).toEqual([[{ text: "▀", color: C.G, backgroundColor: C.Y }]]);
  });

  it("투명한 쪽은 칠하지 않고, 같은 색이면 배경색 없이 꽉 찬 칸으로 그린다", () => {
    expect(pixelRows([".G.Y", "..GY"])).toEqual([
      [{ text: " " }, { text: "▀", color: C.G }, { text: "▄", color: C.G }, { text: "█", color: C.Y }],
    ]);
  });

  it("같은 색이 이어지면 한 조각으로 묶는다", () => {
    expect(pixelRows(["GGGK", "YYYK"])).toEqual([
      [{ text: "▀▀▀", color: C.G, backgroundColor: C.Y }, { text: "█", color: C.K }],
    ]);
  });

  it("모르는 색 글자와 길이가 다른 줄은 오류다", () => {
    expect(() => pixelRows(["Z", "Z"])).toThrow("Z");
    expect(() => pixelRows(["GG", "G"])).toThrow();
  });

  it("배너 캐릭터는 줄마다 폭이 같고 몸통 양 끝에 배경색이 없다", () => {
    const rows = pixelRows(BANNER_CHARACTER);
    expect(rows).toHaveLength(4);
    for (const runs of rows) {
      expect(runs.map((r) => r.text).join("")).toHaveLength(10);
      expect(runs[0]?.backgroundColor).toBeUndefined();
    }
  });
});

describe("T-2096 표정과 크기", () => {
  const cells = (grid: readonly string[]): string[] => pixelRows(grid).map((runs) => runs.map((r) => r.text).join(""));

  it.each(Object.entries(SMALL_SCREENS))("작은 캐릭터 %s — 네 줄 열 칸이고, 화면 밖은 표정이 달라도 같다", (_name, screen) => {
    const grid = smallCharacter(screen);
    expect(cells(grid).map((row) => row.length)).toEqual([10, 10, 10, 10]);
    const idle = smallCharacter(SMALL_SCREENS.idle);
    expect([grid[0], grid[1], grid[6], grid[7]]).toEqual([idle[0], idle[1], idle[6], idle[7]]);
    for (const y of [2, 3, 4, 5]) expect(grid[y]).toMatch(/^Y.{8}Y$/);
  });

  it("표정은 서로 다르다", () => {
    // 느낌표의 밝은 그림과 흐린 그림은 색만 달라 찍히는 글자가 같다 — 도트판으로 비교한다.
    const pictures = Object.values(SMALL_SCREENS).map((screen) => smallCharacter(screen).join("\n"));
    expect(new Set(pictures).size).toBe(pictures.length);
  });

  it.each(Object.entries(LARGE_SCREENS))("큰 캐릭터 %s — 여섯 줄 열네 칸이고, 팔은 양 끝 칸에만 들어간다", (_name, screen) => {
    const up = largeCharacter(screen, "up");
    const high = largeCharacter(screen, "high");
    for (const grid of [up, high]) expect(cells(grid).map((row) => row.length)).toEqual([14, 14, 14, 14, 14, 14]);
    // 팔을 올리면 맨 오른쪽 칸만 달라진다.
    expect(up.map((row) => row.slice(0, -1))).toEqual(high.map((row) => row.slice(0, -1)));
    expect(up.map((row) => row.at(-1)).join("")).toBe("..YYY.......");
    expect(high.map((row) => row.at(-1)).join("")).toBe(".YYY........");
    // 왼팔은 내린 채다.
    expect(up.map((row) => row[0]).join("")).toBe(".....YY.....");
  });

  it("환영 화면의 움직임 — 그림 크기가 모두 같고, 손 흔들기와 눈 깜빡임이 들어 있다", () => {
    const pictures = WELCOME_FRAMES.map((frame) => frame.grid.join("\n"));
    for (const frame of WELCOME_FRAMES) {
      expect(frame.grid.map((row) => row.length)).toEqual(Array.from({ length: 12 }, () => 14));
      expect(frame.ms).toBeGreaterThan(0);
    }
    expect(pictures).toContain(largeCharacter(LARGE_SCREENS.hello, "high").join("\n"));
    expect(pictures).toContain(largeCharacter(LARGE_SCREENS.helloBlink, "up").join("\n"));
    // 끝에서 처음으로 돌아갈 때 그림이 튀지 않는다.
    expect(pictures.at(-1)).toBe(pictures[0]);
  });
});

describe("canShowCharacter", () => {
  it.each([
    [24, true],
    [8, true],
    [4, false],
    [1, false],
  ])("색 깊이 %i → %s", (depth, shown) => {
    expect(canShowCharacter({ getColorDepth: () => depth })).toBe(shown);
  });

  it("색 깊이를 모르는 출력(파이프)에는 그리지 않는다", () => {
    expect(canShowCharacter({})).toBe(false);
  });
});

describe("T-2097 시작 화면의 표정과 움직임", () => {
  const warning = { text: "⚠ w", severity: "warning" } as const;
  const info = { text: "연결됨", severity: "info" } as const;

  it.each([
    ["평소", false, [info], "idle"],
    ["알림이 없어도 평소", false, [], "idle"],
    ["첫 채팅이면 인사", true, [info], "hello"],
    ["경고가 있으면 주의", false, [info, warning], "alert"],
    ["첫 채팅이어도 경고가 먼저다", true, [warning], "alert"],
  ] as const)("%s", (_name, firstChat, notices, face) => {
    expect(bannerFaceOf(firstChat, notices)).toBe(face);
  });

  it("표정마다 첫 그림이 그 표정이고, 모든 그림이 같은 크기다", () => {
    expect(BANNER_FRAMES.idle[0].grid).toEqual(BANNER_CHARACTER);
    expect(BANNER_FRAMES.hello[0].grid).toEqual(smallCharacter(SMALL_SCREENS.hello));
    expect(BANNER_FRAMES.alert[0].grid).toEqual(smallCharacter(SMALL_SCREENS.alert));
    for (const frames of Object.values(BANNER_FRAMES)) {
      for (const frame of frames) {
        expect(frame.grid).toHaveLength(8);
        expect(frame.ms).toBeGreaterThan(0);
        pixelRows(frame.grid);
      }
    }
  });

  it("평소는 눈을 깜빡이고, 인사는 HI 를 보여 주고, 주의는 느낌표가 흐려진다", () => {
    const grids = (face: keyof typeof BANNER_FRAMES): string[] => BANNER_FRAMES[face].map((frame) => frame.grid.join("\n"));
    expect(grids("idle")).toContain(smallCharacter(SMALL_SCREENS.idleBlink).join("\n"));
    expect(grids("hello")).toContain(smallCharacter(SMALL_SCREENS.hi).join("\n"));
    expect(grids("hello")).toContain(smallCharacter(SMALL_SCREENS.helloBlink).join("\n"));
    expect(grids("alert")).toContain(smallCharacter(SMALL_SCREENS.alertDim).join("\n"));
    // 대부분의 시간은 첫 그림이다 — 움직임은 잠깐씩이다.
    for (const frames of Object.values(BANNER_FRAMES)) {
      const total = frames.reduce((sum, frame) => sum + frame.ms, 0);
      const resting = frames.filter((frame) => frame.grid.join() === frames[0].grid.join()).reduce((sum, frame) => sum + frame.ms, 0);
      expect(resting / total).toBeGreaterThan(0.6);
    }
  });

  it("흐린 느낌표의 색이 팔레트에 있다", () => {
    const rows = pixelRows(smallCharacter(SMALL_SCREENS.alertDim));
    expect(rows.flat().some((run) => run.color === C.r || run.backgroundColor === C.r)).toBe(true);
  });
});

describe("ansiRows — 평문 출력용 (T-2098)", () => {
  /** SGR 을 해석해 칸마다 (글자, 글자색, 배경색)을 되살린다. */
  function cellsOf(line: string): { char: string; fg?: string; bg?: string }[] {
    const cells: { char: string; fg?: string; bg?: string }[] = [];
    let fg: string | undefined;
    let bg: string | undefined;
    for (const part of line.split(/(\u001b\[[0-9;]*m)/u)) {
      const sgr = /^\u001b\[([0-9;]*)m$/u.exec(part);
      if (sgr === null) {
        for (const char of part) cells.push({ char, ...(fg ? { fg } : {}), ...(bg ? { bg } : {}) });
        continue;
      }
      if (sgr[1] === "0") {
        fg = undefined;
        bg = undefined;
        continue;
      }
      for (const m of (sgr[1] ?? "").matchAll(/(38|48);(2;\d+;\d+;\d+|5;\d+)/gu)) {
        if (m[1] === "38") fg = m[2];
        else bg = m[2];
      }
    }
    expect(fg).toBeUndefined();
    expect(bg).toBeUndefined();
    return cells;
  }

  const rgb = (hex: string): string => `2;${[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(";")}`;

  it.each(Object.entries(SMALL_SCREENS))("%s — 24비트는 pixelRows 와 같은 칸·색이고 색이 새지 않는다", (_name, screen) => {
    const grid = smallCharacter(screen);
    const expected = pixelRows(grid).map((runs) =>
      runs.flatMap((run) =>
        [...run.text].map((char) => ({
          char,
          ...(run.color ? { fg: rgb(run.color) } : {}),
          ...(run.backgroundColor ? { bg: rgb(run.backgroundColor) } : {}),
        })),
      ),
    );
    expect(ansiRows(grid, 24).map(cellsOf)).toEqual(expected);
  });

  it("256색은 번호만 쓰고 화면색과 몸통색이 다르다", () => {
    const grid = smallCharacter(SMALL_SCREENS.off);
    const text = ansiRows(grid, 8).join("\n");
    expect(text).not.toContain(";2;");
    const numbers = [...text.matchAll(/[34]8;5;(\d+)/gu)].map((m) => Number(m[1]));
    expect(numbers.length).toBeGreaterThan(0);
    expect(numbers.every((n) => n >= 0 && n <= 255)).toBe(true);
    const only = (letter: string): string => ansiRows([letter, letter], 8).join("");
    expect(only("K")).not.toBe(only("Y"));
    expect(ansiRows(grid, 8).map((l) => cellsOf(l).map((c) => c.char).join(""))).toEqual(
      ansiRows(grid, 24).map((l) => cellsOf(l).map((c) => c.char).join("")),
    );
  });

  it("흐린 칸 색과 최소 폭", () => {
    expect(SMALL_SCREENS.off.join("")).toContain("m");
    expect(C.m).toBe("#3B7A5E");
    expect(CHARACTER_MIN_COLUMNS).toBe(72);
  });
});

describe("그림 옆의 글 (T-2170)", () => {
  const grid = smallCharacter(SMALL_SCREENS.idle);

  it("W1 왼쪽 한 칸·그림 10칸·두 칸 뒤에 글이 정확히 들어가면 옆, 한 칸 모자라면 아니다", () => {
    expect(fitsBesideCharacter(grid, "abcde", 18)).toBe(true);
    expect(fitsBesideCharacter(grid, "abcde", 17)).toBe(false);
  });

  it("W2 한글은 두 칸으로 센다", () => {
    expect(fitsBesideCharacter(grid, "실행중", 19)).toBe(true);
    expect(fitsBesideCharacter(grid, "실행중", 18)).toBe(false);
  });

  it("줄 수만큼만 옆에 두고, 글이 없는 줄은 그림만이다", () => {
    const rows = ansiRows(grid, 24);
    expect(ansiRowsBeside(grid, 24, ["a", "b", "c"])).toEqual([` ${rows[0]}  a`, ` ${rows[1]}  b`, ` ${rows[2]}  c`, ` ${rows[3]}`]);
  });

  it("이름은 시작 화면처럼 굵은 노랑이고 뒤에서 색이 되돌아온다", () => {
    expect(ansiName("x")).toBe("\u001b[1;33mx\u001b[0m");
    expect(COLOR.brand).toBe("yellow");
  });
});
