/** 화면 칸 읽기(T-2170) — 배포 시험의 판정을 여기서 실제 tmux 로 본다. tmux 가 없는 기계에서는 건너뛴다. */
import { afterEach, describe, expect, it } from "vitest";
import { SMALL_SCREENS, ansiName, ansiRows, ansiRowsBeside, smallCharacter } from "../../src/adapters/channels/cli/character-art.js";
import { faceCells, screenCells, statusFaceOf, textOf } from "./screen-cells.js";
import { TMUX_INSTALLED, openTerminal, type Terminal } from "./terminal.js";

const NAME = "🧽 sponge gateway";
const opened: Terminal[] = [];

async function capture(lines: readonly string[], columns = 120): Promise<string> {
  const script = `process.stdout.write(${JSON.stringify(`${lines.join("\n")}\n`)})`;
  const terminal = await openTerminal({ command: [process.execPath, "-e", script], env: process.env, columns });
  opened.push(terminal);
  await terminal.exit();
  return terminal.transcript({ colors: true });
}

afterEach(async () => {
  for (const terminal of opened.splice(0)) await terminal.close();
});

const grid = (face: "off" | "idle"): readonly string[] => smallCharacter(SMALL_SCREENS[face]);
const faceAlone = async (face: "off" | "idle", depth: number) =>
  faceCells(screenCells(await capture(ansiRows(grid(face), depth).map((row) => ` ${row}`))));
const status = (face: "off" | "idle", depth: number, texts: string[]) => [...ansiRowsBeside(grid(face), depth, texts), "", "  로그: /x"];

describe.skipIf(!TMUX_INSTALLED)("화면 칸 읽기", () => {
  it.each([8, 24])("S1·S3·S4 %i비트 — 옆에 글이 있어도 얼굴 칸은 얼굴만 그린 것과 같고 옆 글이 그대로 읽힌다", async (depth) => {
    for (const face of ["off", "idle"] as const) {
      const texts = [ansiName(NAME), "실행 중 (pid 1) · 상시 모드", "상주 사유: 예약 1건"];
      const seen = statusFaceOf(await capture(status(face, depth, texts)), NAME);
      expect(seen.face).toEqual(await faceAlone(face, depth));
      expect(seen.beside).toEqual([NAME, "실행 중 (pid 1) · 상시 모드", "상주 사유: 예약 1건", ""]);
    }
  });

  it("S1 이름은 굵은 노랑이고 그 색이 다른 옆 글에 남지 않는다", async () => {
    const rows = screenCells(await capture(status("idle", 24, [ansiName(NAME), "상태"])));
    expect(rows[0]!.at(13)!.style).toBe("1/33");
    expect(rows[1]!.at(13)!.style).toBe("");
  });

  it("S2 다른 얼굴·색 하나 다른 얼굴·한 칸 밀린 얼굴은 같지 않다", async () => {
    const idle = await faceAlone("idle", 24);
    expect(await faceAlone("off", 24)).not.toEqual(idle);
    const rows = ansiRows(grid("idle"), 24);
    const recolored = [rows[0]!.replace(/38;2;\d+;/, "38;2;1;"), ...rows.slice(1)].map((row) => ` ${row}`);
    const repainted = faceCells(screenCells(await capture(recolored)));
    expect(repainted.map(textOf)).toEqual(idle.map(textOf));
    expect(repainted).not.toEqual(idle);
    expect(faceCells(screenCells(await capture(rows.map((row) => `  ${row}`))))).not.toEqual(idle);
  });

  it("S5 폭이 정확히 72인 옆 줄은 접히지 않는다", async () => {
    const wide = "a".repeat(72 - 13);
    const seen = statusFaceOf(await capture(status("off", 24, [ansiName(NAME), wide, "c"]), 72), NAME);
    expect(seen.beside).toEqual([NAME, wide, "c", ""]);
  });
});
