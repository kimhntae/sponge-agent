import path from "node:path";
import { describe, expect, it } from "vitest";
import { instructionLayerEntries, instructionLayerPaths } from "../../../src/core/projects/instruction-layer.js";
import { MANAGED_FILE_CONTRACTS, MANAGED_FILE_NAMES } from "../../../src/core/projects/file-contracts.js";
import { isPersonalFileName } from "../../../src/core/projects/personal-layer.js";

describe("instructionLayerPaths — 이후 세션의 지시가 되는 파일 (PM-25)", () => {
  const home = path.join("/data", "projects", "stocks");

  // 2026-10-18 T-084: PM-25 개정(#640)으로 STRUCTURE.md 가 지시 파일에 들어갔다 — 이전 기대값(PROJECT.md·skills 둘)은 개정 전 명세.
  it("PM-25 IL-1 목록은 PROJECT.md·STRUCTURE.md 와 skills 폴더 정확히 셋이다", () => {
    expect(instructionLayerPaths(home)).toEqual([
      path.join(home, "PROJECT.md"),
      path.join(home, "STRUCTURE.md"),
      path.join(home, "skills"),
    ]);
  });

  it("PM-25 IL-1 개인 기억은 지시 파일이 아니다", () => {
    const paths = instructionLayerPaths(home);
    for (const name of ["memory.md", "memory", "todo.md", "USER.md"]) {
      expect(paths).not.toContain(path.join(home, name));
    }
  });

  it("PM-25 IL-2 목록은 주입 계약에서 도출된다 — injected 이고 개인층이 아닌 계약 + skills", () => {
    const expected = [
      ...MANAGED_FILE_NAMES.filter((name) => MANAGED_FILE_CONTRACTS[name].injected && !isPersonalFileName(name)),
      "skills",
    ];
    expect(instructionLayerEntries()).toEqual(expected);
  });

  it("PM-25 IL-3 계약 표와 목록이 양방향으로 맞는다", () => {
    const entries = instructionLayerEntries();
    for (const name of MANAGED_FILE_NAMES) {
      const instruction = MANAGED_FILE_CONTRACTS[name].injected && !isPersonalFileName(name);
      expect(entries.includes(name), name).toBe(instruction);
    }
    for (const entry of entries.filter((name) => name !== "skills")) {
      expect((MANAGED_FILE_NAMES as readonly string[]).includes(entry), entry).toBe(true);
    }
  });

  it("PM-25 IL-4 memory.md 는 주입되지만 목록에 없다 — 개인층 필터가 실제로 일한다", () => {
    expect(MANAGED_FILE_CONTRACTS["memory.md"].injected).toBe(true);
    expect(instructionLayerEntries()).not.toContain("memory.md");
  });

  it("일일 로그·일일 요약(memory/ 아래)은 지시층 항목이 아니다 — 개인층이다", () => {
    expect(instructionLayerEntries().filter((entry) => entry.startsWith("memory"))).toEqual([]);
  });
});

describe("instructionLayerPaths — held 이름은 사용자 것이라 지시 계층이 아니다 (T-1442, PM-25)", () => {
  const home = path.join("/data", "projects", "stocks");
  const all = () => [path.join(home, "PROJECT.md"), path.join(home, "STRUCTURE.md"), path.join(home, "skills")];

  it("PM-25 IL-H1 held 를 주지 않으면 기존 목록", () => {
    expect(instructionLayerPaths(home)).toEqual(all());
  });

  it("PM-25 IL-H2 빈 held·무관한 이름이면 기존 목록", () => {
    expect(instructionLayerPaths(home, [])).toEqual(all());
    expect(instructionLayerPaths(home, ["NOTES.md"])).toEqual(all());
  });

  it("PM-25 IL-H3 held STRUCTURE.md 는 빠지고 나머지 순서는 그대로", () => {
    expect(instructionLayerPaths(home, ["STRUCTURE.md"])).toEqual([
      path.join(home, "PROJECT.md"),
      path.join(home, "skills"),
    ]);
  });

  it("PM-25 IL-H4 경로는 자기 프로젝트 아래뿐", () => {
    const other = path.join("/data", "projects", "news");
    for (const dir of [home, other]) {
      for (const p of instructionLayerPaths(dir, ["STRUCTURE.md"])) expect(path.dirname(p)).toBe(dir);
    }
  });
});
