/**
 * write-guard 의 경로 판정이 같은 위치의 다른 표기(`projects//alpha`·`projects/./alpha`)도 같게 읽는다
 * (T-1277, design §5 B). 변형 결과가 정규 표기 결과와 같고, 정규 표기 쪽은 양성임을 함께 단언한다.
 */
import { describe, expect, it } from "vitest";
import {
  detectManagedFileTargetPath,
  detectRepoDocTargetPath,
  detectSkillFileTargetPath,
  touchesDailyLogPath,
  touchesPrivateFilePath,
  touchesSkillTreePath,
} from "../../../src/core/projects/write-guard.js";
import {
  detectManagedFileTarget,
  detectSkillFileTarget,
  touchesPrivateFile,
} from "../../../src/core/security/project-path-command.js";

const P = "/home/u/.sponge/projects";

function expectSameAsCanonical<T>(judge: (path: string) => T, canonical: string, variants: string[]): void {
  const expected = judge(canonical);
  expect(expected === false || expected === null).toBe(false);
  for (const variant of variants) expect(judge(variant), variant).toEqual(expected);
}

describe("T-1277 write-guard 판정 — 표기 변형도 정규 표기와 같다", () => {
  it("WG-1 touchesPrivateFilePath", () => {
    expectSameAsCanonical(touchesPrivateFilePath, `${P}/alpha/memory.md`, [`${P}//alpha/memory.md`]);
    expectSameAsCanonical(touchesPrivateFilePath, `${P}/alpha/todo.md`, [`${P}/./alpha/todo.md`]);
    expectSameAsCanonical(touchesPrivateFilePath, `${P}/alpha/memory/2026-07-06.md`, [
      `${P}/alpha//memory//2026-07-06.md`,
    ]);
  });

  it("WG-2 touchesDailyLogPath", () => {
    expectSameAsCanonical(touchesDailyLogPath, `${P}/alpha/memory/2026-07-06.md`, [
      `${P}//alpha/memory/2026-07-06.md`,
      `${P}/./alpha/memory/./2026-07-06.md`,
    ]);
  });

  it("WG-4 touchesSkillTreePath", () => {
    expectSameAsCanonical(touchesSkillTreePath, `${P}/alpha/skills/a/SKILL.md`, [`${P}/./alpha//skills/a/SKILL.md`]);
  });

  it("WG-5 detectManagedFileTargetPath — 프로젝트 id 가 그대로", () => {
    expectSameAsCanonical(detectManagedFileTargetPath, `${P}/alpha/PROJECT.md`, [`${P}//alpha/PROJECT.md`]);
    expectSameAsCanonical(detectManagedFileTargetPath, `${P}/alpha/STRUCTURE.md`, [`${P}/./alpha/STRUCTURE.md`]);
    expectSameAsCanonical(detectManagedFileTargetPath, `${P}/alpha/memory.md`, [`${P}/alpha//memory.md`]);
    expect(detectManagedFileTargetPath(`${P}//alpha/PROJECT.md`)?.projectId).toBe("alpha");
  });

  it("WG-6 detectSkillFileTargetPath — 활성 티어만, .pending·.trash 는 그대로 null", () => {
    expectSameAsCanonical(detectSkillFileTargetPath, `${P}/alpha/skills/a/SKILL.md`, [
      `${P}//alpha/skills/a/SKILL.md`,
      `${P}/./alpha/skills//a/./SKILL.md`,
    ]);
    for (const tier of [".pending", ".trash"]) {
      expect(detectSkillFileTargetPath(`${P}/alpha/skills/${tier}/SKILL.md`)).toBeNull();
      expect(detectSkillFileTargetPath(`${P}//alpha/skills//${tier}/SKILL.md`)).toBeNull();
    }
  });

  it("WG-7 detectRepoDocTargetPath — 접기 전에도 잡혔던 기준선 유지", () => {
    expectSameAsCanonical(detectRepoDocTargetPath, "/r/CLAUDE.md", ["/r//CLAUDE.md"]);
    expectSameAsCanonical(detectRepoDocTargetPath, "/r/AGENTS.md", ["/r/./AGENTS.md"]);
  });
});

describe("T-1277 write-guard 판정 — 이름 슬롯·경계는 그대로", () => {
  it.each([`${P}//memory.md`, `${P}/./memory.md`, `${P}//todo.md`])("WG-N1 이름 슬롯 오탐 없음: %s", (p) => {
    expect(touchesPrivateFilePath(p)).toBe(false);
  });

  it.each([`${P}//PROJECT.md`, `${P}/./memory.md`])("WG-N2 관리 파일 오탐 없음: %s", (p) => {
    expect(detectManagedFileTargetPath(p)).toBeNull();
  });

  it("WG-N3 경계 유지", () => {
    expect(touchesPrivateFilePath(`${P}//alpha/memoryX.md`)).toBe(false);
    expect(touchesPrivateFilePath(`${P}//alpha/skills//memory/SKILL.md`)).toBe(false);
    expect(touchesSkillTreePath(`${P}//alpha/skillsx`)).toBe(false);
  });

  it("WG-N4 `..` 는 풀지 않는다 — 변경 전과 같은 결과", () => {
    expect(touchesPrivateFilePath(`${P}/x/../alpha/memory.md`)).toBe(false);
  });
});

describe("T-1277 명령 판정 — 판정 함수를 거치므로 표기 변형도 따라온다", () => {
  it("CMD-1 touchesPrivateFile", () => {
    expect(touchesPrivateFile("cat ~/.sponge/projects//stocks/memory.md")).toBe(
      touchesPrivateFile("cat ~/.sponge/projects/stocks/memory.md"),
    );
    expect(touchesPrivateFile("cat ~/.sponge/projects//stocks/memory.md")).toBe(true);
  });

  it("CMD-2 detectManagedFileTarget", () => {
    expect(detectManagedFileTarget("echo x >> ~/.sponge/projects/./daily/todo.md")).toEqual({
      projectId: "daily",
      file: "todo.md",
    });
  });

  it("CMD-4 detectSkillFileTarget", () => {
    expect(detectSkillFileTarget("echo x > ~/.sponge/projects//alpha/skills/a/SKILL.md")).toEqual(
      detectSkillFileTarget("echo x > ~/.sponge/projects/alpha/skills/a/SKILL.md"),
    );
    expect(detectSkillFileTarget("echo x > ~/.sponge/projects//alpha/skills/a/SKILL.md")).not.toBeNull();
  });
});
