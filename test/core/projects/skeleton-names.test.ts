/**
 * 옛 판 프로젝트의 뼈대 이름 판정 — 순수 규칙 (T-1424 §5 SN-C·SN-R·SN-L·SN-M, 명세 WM-03·WM-04).
 */
import { describe, expect, it } from "vitest";
import { validateProjectManifest, type ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import type { StructureOp } from "../../../src/contracts/projects/structure-review.js";
import { lintProject } from "../../../src/core/projects/lint.js";
import {
  decideSkeletonNames,
  heldEntryDestination,
  heldEntryMoves,
  heldSkeletonNames,
  isSkeletonNameUsable,
  holdsSkeletonName,
  isHeldEntryPath,
} from "../../../src/core/projects/skeleton-names.js";
import {
  deriveReviewFacts,
  isStoredOpSafe,
  pathKey,
  validateStructurePlan,
  type HomeSurvey,
  type SurveyEntry,
} from "../../../src/core/projects/structure-review.js";
import { structureMdWith } from "../../helpers/structure-table.js";

const manifest = (templateVersion: number, extra: Partial<ProjectManifest> = {}): ProjectManifest => ({
  name: "stocks",
  createdAt: "2026-07-05T00:00:00.000Z",
  templateVersion,
  agent: {},
  ...extra,
});

const file = (path: string, size = 5): SurveyEntry => ({ path, kind: "file", size, mtimeMs: 1000 });
const dir = (path: string): SurveyEntry => ({ path, kind: "dir", size: 0, mtimeMs: 1000 });
const surveyOf = (...entries: SurveyEntry[]): HomeSurvey => ({ entries, truncated: false });

describe("판정 (SN-C)", () => {
  it("SN-C1 이름의 판이 templateVersion 이하면 기록·집 목록과 무관하게 쓸 수 있다", () => {
    expect(isSkeletonNameUsable(manifest(2), "STRUCTURE.md")).toBe(true);
    expect(isSkeletonNameUsable(manifest(2, { skeletonNames: { through: 4, held: ["STRUCTURE.md"] } }), "STRUCTURE.md")).toBe(true);
    expect(isSkeletonNameUsable(manifest(1), "archive")).toBe(true);
  });

  it("SN-C2 판이 높으면: through 이하이고 held 아님 → 쓴다 · held → 못 쓴다 · 판정 전 → 못 쓴다", () => {
    expect(isSkeletonNameUsable(manifest(1, { skeletonNames: { through: 4, held: [] } }), "STRUCTURE.md")).toBe(true);
    expect(isSkeletonNameUsable(manifest(1, { skeletonNames: { through: 4, held: ["STRUCTURE.md"] } }), "STRUCTURE.md")).toBe(false);
    expect(isSkeletonNameUsable(manifest(1), "STRUCTURE.md")).toBe(false);
    expect(isSkeletonNameUsable(manifest(1, { skeletonNames: { through: 1, held: [] } }), "STRUCTURE.md")).toBe(false);
  });

  it("SN-C3 대소문자만 다른 항목이 집에 있어도 겹침이다", () => {
    expect(decideSkeletonNames(manifest(1), ["structure.md"], 4)).toEqual({ through: 4, held: ["STRUCTURE.md"] });
  });

  it("SN-C4 NFC 와 무관한 비슷한 이름은 겹침이 아니고, NFD 로 적힌 같은 이름은 겹침이다", () => {
    expect(decideSkeletonNames(manifest(1), ["STRUCTURE-notes", "STRUCTURE.md.bak"], 4)).toEqual({ through: 4, held: [] });
    expect(decideSkeletonNames(manifest(1), ["STRUCTURE.md".normalize("NFD")], 4)?.held).toEqual(["STRUCTURE.md"]);
  });

  it("SN-C5·C6 같은 입력은 같은 계획이고, 목록 순서를 섞어도 같다", () => {
    const entries = [dir("STRUCTURE.md"), file("STRUCTURE.md/a.md"), dir("STRUCTURE.md-1"), dir("docs")];
    const first = heldEntryMoves(["STRUCTURE.md"], surveyOf(...entries), "r");
    expect(heldEntryMoves(["STRUCTURE.md"], surveyOf(...entries), "r")).toEqual(first);
    expect(heldEntryMoves(["STRUCTURE.md"], surveyOf(...[...entries].reverse()), "r")).toEqual(first);
    expect(first).toEqual([{ kind: "move", from: "STRUCTURE.md", to: "STRUCTURE.md-2", reason: "r" }]);
  });

  it("SN-C7 폴더 X 는 X-1, 차 있으면 X-2, 둘 다 차면 X-3", () => {
    const taken = (keys: string[]) => (key: string) => keys.map(pathKey).includes(key);
    expect(heldEntryDestination("inbox", "dir", taken([]))).toBe("inbox-1");
    expect(heldEntryDestination("inbox", "dir", taken(["inbox-1"]))).toBe("inbox-2");
    expect(heldEntryDestination("inbox", "dir", taken(["Inbox-1", "inbox-2"]))).toBe("inbox-3");
  });

  it("SN-C8 파일 STRUCTURE.md 는 STRUCTURE-1/STRUCTURE.md 로 — 집 바로 아래 파일이 아니다", () => {
    expect(heldEntryDestination("STRUCTURE.md", "file", () => false)).toBe("STRUCTURE-1/STRUCTURE.md");
    expect(heldEntryDestination("STRUCTURE.md", "file", (key) => key === "structure-1")).toBe("STRUCTURE-2/STRUCTURE.md");
    const moves = heldEntryMoves(["STRUCTURE.md"], surveyOf(file("STRUCTURE.md")), "r");
    expect(moves).toEqual([{ kind: "move", from: "STRUCTURE.md", to: "STRUCTURE-1/STRUCTURE.md", reason: "r" }]);
  });

  it("판정할 이름이 없는 판(3·4)은 기록을 만들지 않는다", () => {
    expect(decideSkeletonNames(manifest(3), ["STRUCTURE.md"], 4)).toBeUndefined();
    expect(decideSkeletonNames(manifest(4), [], 4)).toBeUndefined();
  });
});

describe("계획 검사 (SN-R, 명세 WM-03)", () => {
  const entries = [
    file("PROJECT.md"),
    file("memory.md"),
    dir("memory"),
    dir("archive"),
    dir("skills"),
    dir("STRUCTURE.md"),
    file("STRUCTURE.md/a.md"),
    dir("docs"),
  ];
  const survey = surveyOf(...entries);
  const facts = deriveReviewFacts(survey, {}, 10_000);
  const move = (from: string, to: string) => ({ kind: "move" as const, from, to, reason: "r" });

  it("SN-R1 출발지가 held 아닌 뼈대(PROJECT.md·memory/·archive/·skills/)인 move 는 held 를 줘도 거부된다", () => {
    for (const from of ["PROJECT.md", "memory", "archive", "skills", "memory.md"]) {
      expect(validateStructurePlan([move(from, "docs/x")], survey, facts, undefined, ["STRUCTURE.md"]).ops, from).toEqual([]);
    }
  });

  it("SN-R1 held 인 이름의 move 는 받아들여지고, held 가 아니면 거부된다", () => {
    expect(validateStructurePlan([move("STRUCTURE.md", "STRUCTURE.md-1")], survey, facts, undefined, ["STRUCTURE.md"]).ops).toHaveLength(1);
    expect(validateStructurePlan([move("STRUCTURE.md", "STRUCTURE.md-1")], survey, facts, undefined, []).ops).toEqual([]);
  });

  it("SN-R2 목적지가 뼈대 이름이면 거부된다", () => {
    for (const to of ["memory", "archive/x", "skills", "PROJECT.md"]) {
      expect(validateStructurePlan([move("STRUCTURE.md", to)], survey, facts, undefined, ["STRUCTURE.md"]).ops, to).toEqual([]);
    }
  });

  it("SN-R3 held 이름 폴더의 안쪽(STRUCTURE.md/a.md)은 출발지가 될 수 없다", () => {
    expect(validateStructurePlan([move("STRUCTURE.md/a.md", "docs/a.md")], survey, facts, undefined, ["STRUCTURE.md"]).ops).toEqual([]);
  });

  it("SN-R4 저장된 계획 재검사: 1판 뼈대 출발 move 는 늘 거부, 나중 판 이름 출발 move 는 통과(적용 때 held 를 다시 본다)", () => {
    const stored = (from: string, to: string): StructureOp => ({
      kind: "move",
      from,
      to,
      reason: "r",
      source: { kind: "file", size: 1, mtimeMs: 1 },
      dependsOn: [],
    });
    for (const from of ["PROJECT.md", "memory", "archive", "skills", "todo.md"]) expect(isStoredOpSafe(stored(from, "docs/x")), from).toBe(false);
    expect(isStoredOpSafe(stored("STRUCTURE.md", "STRUCTURE.md-1"))).toBe(true);
    expect(isStoredOpSafe(stored("STRUCTURE.md/a.md", "docs/a.md"))).toBe(false);
    expect(isStoredOpSafe(stored("STRUCTURE.md", "memory/x"))).toBe(false);
  });
});

describe("신호 (SN-L)", () => {
  const lint = (m: ProjectManifest, dirs: string[], files: string[] = []) =>
    lintProject({
      manifest: m,
      sizes: {},
      currentTemplateVersion: 4,
      structure: { content: structureMdWith(["docs"]), topLevelDirs: dirs, topLevelFiles: files },
    });
  const held = (findings: ReturnType<typeof lint>) => findings.filter((finding) => finding.kind === "skeleton_name_held");

  it("SN-L1 겹침이 없으면 신호가 없다", () => {
    expect(held(lint(manifest(4), ["docs", "memory"], ["STRUCTURE.md"]))).toEqual([]);
    expect(held(lint(manifest(1, { skeletonNames: { through: 4, held: [] } }), ["docs"]))).toEqual([]);
    expect(held(lint(manifest(1), ["docs"]))).toEqual([]);
  });

  it("SN-L2 held 에 이름이 있으면 신호 하나, 대상과 문구에 그 이름과 /structure", () => {
    const findings = held(lint(manifest(1, { skeletonNames: { through: 4, held: ["STRUCTURE.md"] } }), ["STRUCTURE.md", "docs"]));
    expect(findings).toHaveLength(1);
    expect(findings[0]!.target).toBe("STRUCTURE.md");
    expect(findings[0]!.detail).toContain("STRUCTURE.md");
    expect(findings[0]!.detail).toContain("/structure");
  });

  it("SN-L3 판정 전인데 집에 그 이름이 있어도 같은 신호", () => {
    const findings = held(lint(manifest(1), ["structure.md", "docs"]));
    expect(findings.map((finding) => finding.target)).toEqual(["STRUCTURE.md"]);
  });

  it("SN-L4 판이 낮고 겹치면 template_outdated 와 skeleton_name_held 가 따로 둘 다", () => {
    const kinds = lint(manifest(1), ["STRUCTURE.md", "docs"]).map((finding) => finding.kind);
    expect(kinds).toContain("template_outdated");
    expect(kinds).toContain("skeleton_name_held");
  });

  it("손으로 templateVersion 을 올린 프로젝트는 기록에 남은 이름도 신호를 내지 않는다", () => {
    expect(held(lint(manifest(2, { skeletonNames: { through: 4, held: ["STRUCTURE.md"] } }), ["STRUCTURE.md"]))).toEqual([]);
    expect(heldSkeletonNames(manifest(2, { skeletonNames: { through: 4, held: ["STRUCTURE.md"] } }), [])).toEqual([]);
  });
});

describe("project.json 의 skeletonNames (SN-M, 영속 포맷)", () => {
  const json = (extra: Record<string, unknown>) => ({ ...manifest(1), ...extra });

  it("SN-M1 필드 없는 기존 모양은 그대로 읽힌다", () => {
    expect(validateProjectManifest(json({})).ok).toBe(true);
  });

  it("SN-M2 through·held 가 있는 모양은 읽힌다", () => {
    const parsed = validateProjectManifest(json({ skeletonNames: { through: 2, held: ["STRUCTURE.md"] } }));
    expect(parsed.ok && parsed.value.skeletonNames).toEqual({ through: 2, held: ["STRUCTURE.md"] });
  });

  it.each([
    [{ through: "2", held: [] }],
    [{ through: 2, held: "STRUCTURE.md" }],
    [{ through: 2, held: [1] }],
    [{ through: 2, held: [], extra: true }],
    [{ held: [] }],
  ])("SN-M3 모양이 틀린 skeletonNames %j 는 거부된다", (skeletonNames) => {
    expect(validateProjectManifest(json({ skeletonNames })).ok).toBe(false);
  });
});

describe("T-1431 held 항목 판정 — isHeldEntryPath·holdsSkeletonName", () => {
  const H = "/home/u/.sponge/projects/p";
  const held = ["STRUCTURE.md"];

  it("C1 집 바로 아래 held 이름은 held 다", () => {
    expect(isHeldEntryPath(`${H}/STRUCTURE.md`, H, held)).toBe(true);
  });
  it("C2 held 항목 아래도 held 다", () => {
    expect(isHeldEntryPath(`${H}/STRUCTURE.md/x/y.md`, H, held)).toBe(true);
  });
  it("C3 집 자체는 held 가 아니다", () => {
    expect(isHeldEntryPath(H, H, held)).toBe(false);
    expect(isHeldEntryPath(`${H}/`, H, held)).toBe(false);
  });
  it("C4 집 밖은 held 가 아니다 — `..`·다른 프로젝트·승인 폴더", () => {
    expect(isHeldEntryPath(`${H}/../STRUCTURE.md`, H, held)).toBe(false);
    expect(isHeldEntryPath("/home/u/.sponge/projects/q/STRUCTURE.md", H, held)).toBe(false);
    expect(isHeldEntryPath("/home/u/work/STRUCTURE.md", H, held)).toBe(false);
  });
  it("C5 첫 세그먼트만 본다 — 작업 폴더 안의 같은 이름은 held 가 아니다", () => {
    expect(isHeldEntryPath(`${H}/notes/STRUCTURE.md`, H, held)).toBe(false);
  });
  it("C6 접두어 일치·held 아닌 이름은 held 가 아니다", () => {
    expect(isHeldEntryPath(`${H}/STRUCTURE.mdx`, H, held)).toBe(false);
    expect(isHeldEntryPath(`${H}/PROJECT.md`, H, held)).toBe(false);
  });
  it("C7 이름 비교는 pathKey — 대소문자·NFC 무시", () => {
    expect(holdsSkeletonName(["STRUCTURE.md"], "Structure.md")).toBe(true);
    expect(holdsSkeletonName(["café"], "cafe\u0301")).toBe(true);
    expect(isHeldEntryPath(`${H}/Structure.md`, H, held)).toBe(true);
  });
  it("C8 held 가 비면 아무것도 held 가 아니다", () => {
    expect(holdsSkeletonName([], "STRUCTURE.md")).toBe(false);
    expect(isHeldEntryPath(`${H}/STRUCTURE.md`, H, [])).toBe(false);
  });
});
