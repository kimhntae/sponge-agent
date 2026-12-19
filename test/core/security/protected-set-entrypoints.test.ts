import { describe, it, expect } from "vitest";
import {
  classifyProtectedMutation,
  classifyProtectedPath,
  type ProtectedTarget,
} from "../../../src/core/security/protected-paths.js";
import {
  ALL_ENTRYPOINTS,
  DEV_INDEX_ENTRYPOINTS,
  KNOWN_COLLISIONS,
  PERSONAL_LAYER_ENTRIES,
  PERSONAL_LAYER_ENTRYPOINTS,
  SKILL_ENTRYPOINTS,
  findCollisions,
  writeCommandsFor,
} from "./agent-entrypoints.fixture.js";

/**
 * 가드레일 G3 — protected set이 에이전트 진입점을 삼키지 않는다.
 */
describe("G3 — path: 진입점은 protected 경로 판정에 걸리지 않는다", () => {
  it.each(PERSONAL_LAYER_ENTRYPOINTS.map((e) => [e.label, e.path]))("T1 path: 개인층 %s", (_l, p) => {
    expect(classifyProtectedPath(p)).toBeNull();
  });

  it.each(SKILL_ENTRYPOINTS.map((e) => [e.label, e.path]))("T2 path: 스킬 %s", (_l, p) => {
    expect(classifyProtectedPath(p)).toBeNull();
  });

  it.each(DEV_INDEX_ENTRYPOINTS.map((e) => [e.label, e.path]))("T3 path: 개발 색인 %s", (_l, p) => {
    expect(classifyProtectedPath(p)).toBeNull();
  });
});

describe("G3 — mutation: 진입점에 대한 쓰기 명령은 protected 변경으로 판정되지 않는다", () => {
  it.each(PERSONAL_LAYER_ENTRYPOINTS.flatMap((e) => writeCommandsFor(e.path)))("T4 mutation: 개인층 %s", (cmd) => {
    expect(classifyProtectedMutation(cmd)).toBeNull();
  });

  it.each(SKILL_ENTRYPOINTS.flatMap((e) => writeCommandsFor(e.path)))("T5 mutation: 스킬 %s", (cmd) => {
    expect(classifyProtectedMutation(cmd)).toBeNull();
  });

  it.each(DEV_INDEX_ENTRYPOINTS.flatMap((e) => writeCommandsFor(e.path)))("T6 mutation: 개발 색인 %s", (cmd) => {
    expect(classifyProtectedMutation(cmd)).toBeNull();
  });
});

describe("G3 — 옛 알려진 충돌: 설정 폴더 밖 hooks 는 더 이상 충돌이 아니고 진입점과 섞지 않는다", () => {
  it.each(KNOWN_COLLISIONS.map((c) => [c.path, c.target] as const))("T7 옛 충돌 %s (%s) → 비대상 (T-1234)", (p) => {
    expect(classifyProtectedPath(p)).toBeNull();
    expect(classifyProtectedMutation(`echo > ${p}`)).toBeNull();
  });

  it("T8 충돌 경로는 진입점 목록과 교집합이 없다", () => {
    const entryPaths = new Set(ALL_ENTRYPOINTS.map((e) => e.path));
    for (const c of KNOWN_COLLISIONS) {
      expect(entryPaths.has(c.path)).toBe(false);
      expect(c.path.endsWith("SKILL.md")).toBe(false);
      expect(PERSONAL_LAYER_ENTRIES.some((e) => c.path.endsWith(`/${e.name}`))).toBe(false);
    }
  });
});

describe("G3 — 목록 가드: 빈 목록으로 공허하게 통과하지 않는다", () => {
  it("T9 목록이 비어 있지 않고 개인층 파생 수가 단일 정의와 같으며 중복이 없다", () => {
    expect(ALL_ENTRYPOINTS.length).toBeGreaterThan(0);
    expect(PERSONAL_LAYER_ENTRYPOINTS.length).toBeGreaterThan(0);
    expect(SKILL_ENTRYPOINTS.length).toBeGreaterThan(0);
    expect(PERSONAL_LAYER_ENTRYPOINTS.length).toBe(PERSONAL_LAYER_ENTRIES.length);
    const paths = ALL_ENTRYPOINTS.map((e) => e.path);
    expect(new Set(paths).size).toBe(paths.length);
  });
});

describe("G3 — 메타: 검사기가 실제 충돌을 잡아낸다", () => {
  it("T10 SKILL.md·개인층을 protected로 판정하는 가짜 경로 분류기 → 충돌 검출", () => {
    const fake = (p: string): ProtectedTarget | null =>
      p.endsWith("SKILL.md") || PERSONAL_LAYER_ENTRIES.some((e) => p.includes(e.name)) ? "config" : null;
    const found = findCollisions(ALL_ENTRYPOINTS, fake, () => null);
    expect(found.length).toBeGreaterThan(0);
    const labels = found.map((c) => c.entry.label);
    expect(labels.some((l) => l.startsWith("스킬"))).toBe(true);
    expect(labels.some((l) => l.startsWith("개인층"))).toBe(true);
    expect(found.every((c) => c.via === "path")).toBe(true);
  });

  it("T11 journal.md를 건드리는 명령을 hooks로 판정하는 가짜 명령 분류기 → 충돌 검출", () => {
    const fake = (cmd: string): ProtectedTarget | null => (cmd.includes("journal.md") ? "hooks" : null);
    const found = findCollisions(ALL_ENTRYPOINTS, () => null, fake);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((c) => c.via === "mutation" && c.entry.path.endsWith("journal.md"))).toBe(true);
  });
});

describe("G3 — 대조군: 분류기가 퇴화하지 않았고 실제 목록은 충돌이 없다", () => {
  it.each([
    ["config", "/work/myrepo/sponge.config.json"],
    ["hooks", "/home/u/.sponge/config/hooks/my-hook.js"],
    ["tool-policy", "/home/u/.sponge/config/tool-policy.yaml"],
  ] as const)("T12 알려진 보호 경로 %s는 비-null", (target, p) => {
    expect(classifyProtectedPath(p)).toBe(target);
  });

  it("T13 실제 분류기로 전체 교차 검사 → 충돌 없음", () => {
    expect(findCollisions(ALL_ENTRYPOINTS, classifyProtectedPath, classifyProtectedMutation)).toEqual([]);
  });
});
