/** 이미지 모음의 규칙 — 인자 문법·조각·칸·크기 (T-1987, design 20261213_t1987-image-sheets §5 G1~G12). */
import { describe, expect, it } from "vitest";
import {
  CELL_HEIGHT,
  CELL_WIDTH,
  CELLS_MAX,
  SHEETS_MAX,
  SHEET_WIDTH,
  cellPlace,
  cellSize,
  goOnFrom,
  partCount,
  partLabel,
  partScale,
  partSpan,
  readImagesAsk,
  sheetHeight,
  sheetsOf,
  shortLabels,
  type ImagePart,
} from "../../../src/core/browser/image-sheet.js";
import { PICTURE_TOKEN_BUDGET, pictureTokens } from "../../../src/core/tools/picture-tokens.js";

describe("images 인자 읽기", () => {
  it("G1 아는 값은 뜻대로 읽고 준 순서를 지킨다", () => {
    expect(readImagesAsk(["all"])).toEqual({ kind: "sheets" });
    expect(readImagesAsk(["13"])).toEqual({ kind: "picks", picks: [{ image: 13 }] });
    expect(readImagesAsk(["13.2"])).toEqual({ kind: "picks", picks: [{ image: 13, part: 2 }] });
    expect(readImagesAsk(["41-"])).toEqual({ kind: "sheets", from: { image: 41, part: 1 } });
    expect(readImagesAsk(["41.9-"])).toEqual({ kind: "sheets", from: { image: 41, part: 9 } });
    expect(readImagesAsk(["3", "13.2", "7"])).toEqual({ kind: "picks", picks: [{ image: 3 }, { image: 13, part: 2 }, { image: 7 }] });
  });

  it.each(["0", "13.0", "-1", "1.2.3", "abc", "", "1-3", "1e3", "ALL", " 1"])("G2 모르는 값 %j 는 그 글자와 함께 거절한다", (value) => {
    expect(readImagesAsk([value])).toEqual({ kind: "unknown", values: [value] });
  });

  it("G3 혼자 쓰는 값이 다른 값과 오면 거절한다", () => {
    for (const values of [["all", "13"], ["41-", "2"], ["all", "41-"], ["all", "all"]]) expect(readImagesAsk(values)).toEqual({ kind: "not-alone" });
  });

  it("G4 맞는 값에 섞인 모르는 값도 남는다", () => {
    expect(readImagesAsk(["13", "abc", "all", "x"])).toEqual({ kind: "unknown", values: ["abc", "x"] });
  });
});

describe("조각", () => {
  const spans = (width: number, height: number, view: number, overlap = 0) => {
    const count = partCount(width, height, view);
    return Array.from({ length: count }, (_, i) => partSpan(i + 1, count, height, overlap));
  };

  it.each([
    ["G5 화면 높이가 정한다", 860, 9311, 1045, 783.75],
    ["G6 너비가 정한다", 300, 2000, 1045, 375],
    ["G8 한 조각", 800, 600, 1000, 750],
    ["G8 경계와 같은 높이", 800, 750, 1000, 750],
  ])("%s — 빈틈없이 이어지고 상한을 넘지 않는다", (_, width, height, view, most) => {
    const parts = spans(width, height, view);
    expect(parts).toHaveLength(Math.ceil(height / most));
    expect(parts[0]?.top).toBe(0);
    expect(parts.at(-1)?.bottom).toBeCloseTo(height);
    parts.forEach((part, i) => {
      expect(part.bottom - part.top).toBeGreaterThan(0);
      expect(part.bottom - part.top).toBeLessThanOrEqual(most + 1e-6);
      if (i > 0) expect(part.top).toBeCloseTo(parts[i - 1]?.bottom ?? -1);
    });
  });

  it("G7 크게 찍는 영역은 위아래 40 씩 넓고 이미지 밖으로 나가지 않는다", () => {
    const [first, middle, last] = spans(800, 2100, 1000, 40);
    expect(first).toEqual({ top: 0, bottom: 740 });
    expect(middle).toEqual({ top: 660, bottom: 1440 });
    expect(last).toEqual({ top: 1360, bottom: 2100 });
  });
});

describe("모음 그림", () => {
  it("G9 20·21·160 조각은 1·2·8 장이고 8장은 그림 예산 안이다", () => {
    const cells = (n: number) => Array.from({ length: n }, (_, i) => i);
    expect([20, 21, 160].map((n) => sheetsOf(cells(n)).length)).toEqual([1, 2, 8]);
    expect(CELLS_MAX).toBe(160);
    expect(sheetsOf(cells(45)).flat()).toEqual(cells(45));
    expect(SHEETS_MAX * pictureTokens(SHEET_WIDTH, sheetHeight(20))).toBeLessThanOrEqual(PICTURE_TOKEN_BUDGET);
  });

  it("G10 이어볼 값을 되풀이하면 모든 조각이 한 번씩 담긴다", () => {
    const parts: ImagePart[] = [];
    for (const [image, count] of [[1, 170], [2, 1], [3, 229]] as const) for (let part = 1; part <= count; part += 1) parts.push({ image, part });
    const seen: ImagePart[] = [];
    let at = 0;
    let calls = 0;
    for (;;) {
      calls += 1;
      seen.push(...parts.slice(at, at + CELLS_MAX));
      const rest = parts[at + CELLS_MAX];
      if (!rest) break;
      const ask = readImagesAsk([goOnFrom(rest)]);
      if (ask.kind !== "sheets" || !ask.from) throw new Error("not a value to go on from");
      const { image, part } = ask.from;
      at = parts.findIndex((p) => p.image === image && p.part === part);
    }
    expect(seen).toEqual(parts);
    expect(calls).toBe(3);
    expect(goOnFrom({ image: 41, part: 1 })).toBe("41-");
  });

  it("칸은 1240×1096 안에 겹치지 않고 놓이고, 그림은 모양을 지켜 칸에 든다", () => {
    const places = Array.from({ length: 20 }, (_, i) => cellPlace(i));
    expect(new Set(places.map((p) => `${String(p.x)},${String(p.y)}`)).size).toBe(20);
    for (const p of places) {
      expect(p.x + CELL_WIDTH).toBeLessThanOrEqual(SHEET_WIDTH);
      expect(p.y + CELL_HEIGHT + 20).toBeLessThanOrEqual(sheetHeight(20));
    }
    expect([SHEET_WIDTH, sheetHeight(20)]).toEqual([1240, 1096]);
    expect(cellSize(1000, 750)).toEqual({ width: 240, height: 180 });
    expect(cellSize(300, 1000)).toEqual({ width: 75, height: 250 });
  });
});

describe("크게 찍는 크기와 번호 줄이기", () => {
  it("G11 긴 변 1280 과 원본 픽셀을 넘지 않는다", () => {
    const pixels = (input: Omit<Parameters<typeof partScale>[0], "longEdge">) => {
      const scale = partScale({ ...input, longEdge: 1280 });
      return [Math.round(input.width * scale * input.pixelRatio), Math.round(input.height * scale * input.pixelRatio)];
    };
    expect(pixels({ width: 860, height: 700, imageWidth: 860, naturalWidth: 860, pixelRatio: 2 })).toEqual([860, 700]);
    expect(pixels({ width: 600, height: 750, imageWidth: 600, naturalWidth: 3000, pixelRatio: 2 })).toEqual([1024, 1280]);
    expect(pixels({ width: 600, height: 300, imageWidth: 600, naturalWidth: 3000, pixelRatio: 1 })).toEqual([600, 300]);
  });

  it("G12 이어진 번호는 줄이고 조각은 그대로 적는다", () => {
    expect(shortLabels(["1", "2", "3", "7", "9", "10"])).toBe("1-3, 7, 9, 10");
    expect(shortLabels([])).toBe("");
    expect(shortLabels(["5"])).toBe("5");
    expect(shortLabels(["2", "4.1", "4.2", "5", "6", "7"])).toBe("2, 4.1, 4.2, 5-7");
    expect(partLabel({ image: 13, part: 1 }, 1)).toBe("13");
    expect(partLabel({ image: 13, part: 1 }, 2)).toBe("13.1");
  });
});
