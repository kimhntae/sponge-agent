/** 캐릭터 도트판 → 터미널 글자 (T-2084). */
import { describe, expect, it } from "vitest";
import {
  BANNER_CHARACTER,
  LARGE_SCREENS,
  SMALL_SCREENS,
  canShowCharacter,
  largeCharacter,
  pixelRows,
  smallCharacter,
} from "../../../../src/adapters/channels/cli/character-art.js";
import { BANNER_FRAMES, WELCOME_FRAMES, bannerFaceOf } from "../../../../src/adapters/channels/cli/character-motion.js";
import { CHARACTER_COLOR as C } from "../../../../src/adapters/channels/cli/theme.js";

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
