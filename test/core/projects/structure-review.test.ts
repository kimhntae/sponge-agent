/**
 * 구조 점검의 순수 판정 — 조사 사실과 계획 검증 (명세 WM-04·WM-03, run 20261014_project-structure-review §5 E1~E21).
 *
 * "안 쓰는 파일"은 규칙이고 코드가 고른다. 계획은 저장되기 전에 작업 하나씩 걸러진다 — 살아남은 작업은
 * 집 안·뼈대 아님·보관 후보 안·목적지 비어 있음을 만족해야 한다.
 */
import { describe, expect, it } from "vitest";
import type { StructureOp, StructureOpDraft } from "../../../src/contracts/projects/structure-review.js";
import {
  applyOrder,
  archiveDestination,
  deriveReviewFacts,
  dirFingerprint,
  fingerprintOf,
  hasReviewFacts,
  isReviewablePath,
  isStoredOpSafe,
  pathKey,
  sameFingerprint,
  validateStructurePlan,
  type HomeSurvey,
  type ReviewDocs,
  type SurveyEntry,
} from "../../../src/core/projects/structure-review.js";
import { structureMdWith } from "../../helpers/structure-table.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 19, 4, 0, 0);
const OLD = NOW - 200 * DAY;
const RECENT = NOW - 3 * DAY;

const f = (path: string, mtimeMs = OLD, size = 10): SurveyEntry => ({ path, kind: "file", size, mtimeMs });
const d = (path: string, mtimeMs = OLD): SurveyEntry => ({ path, kind: "dir", size: 0, mtimeMs });
const survey = (...entries: SurveyEntry[]): HomeSurvey => ({ entries, truncated: false });
const table = (...folders: string[]): string => structureMdWith(folders);
const facts = (s: HomeSurvey, docs: ReviewDocs = {}) => deriveReviewFacts(s, docs, NOW);

/** 흔한 집: docs/ 에 오래된 파일과 최근 파일, notes/ 는 표에 없다. */
const HOME = survey(
  d("docs"),
  f("docs/old.md"),
  f("docs/old2.md"),
  f("docs/recent.md", RECENT),
  d("docs/sub"),
  f("docs/sub/deep.md"),
  d("notes"),
  f("notes/n.md", RECENT),
);
const HOME_DOCS: ReviewDocs = { structure: table("docs") };
const validate = (ops: StructureOpDraft[], s: HomeSurvey = HOME, docs: ReviewDocs = HOME_DOCS) =>
  validateStructurePlan(ops, s, facts(s, docs), docs.structure);
const survives = (op: StructureOpDraft, s: HomeSurvey = HOME, docs: ReviewDocs = HOME_DOCS): boolean =>
  validate([op], s, docs).ops.length === 1;

const archive = (path: string): StructureOpDraft => ({ kind: "archive", path, reason: "오래됨" });
const move = (from: string, to: string): StructureOpDraft => ({ kind: "move", from, to, reason: "정리" });
const mkdir = (path: string): StructureOpDraft => ({ kind: "mkdir", path, reason: "새 폴더" });
const row = (action: "add" | "remove", folder: string, purpose?: string): StructureOpDraft => ({
  kind: "structureRow",
  action,
  folder,
  ...(purpose === undefined ? {} : { purpose }),
  reason: "표",
});

describe("deriveReviewFacts — 보관 후보", () => {
  it("E1 수정일이 90일보다 오래된 파일만 후보다 — 정확히 90일은 아니다", () => {
    const s = survey(
      d("x"),
      f("x/d89.md", NOW - 89 * DAY),
      f("x/d90.md", NOW - 90 * DAY),
      f("x/d90plus.md", NOW - 90 * DAY - 1),
      f("x/future.md", NOW + DAY),
    );
    expect(facts(s).staleFiles).toEqual(["x/d90plus.md"]);
  });

  it.each(["project", "structure", "todo", "memory"] as const)("E2 %s 문서에 상대 경로가 나오면 후보가 아니다", (doc) => {
    const s = survey(d("x"), f("x/old.md"), f("x/other.md"));
    expect(facts(s, { [doc]: "참고: x/old.md 를 본다" }).staleFiles).toEqual(["x/other.md"]);
  });

  it("E3 파일 이름만 나와도 후보가 아니다", () => {
    const s = survey(d("x"), f("x/report-2025.md"), f("x/other.md"));
    expect(facts(s, { todo: "- report-2025.md 정리" }).staleFiles).toEqual(["x/other.md"]);
  });

  it("E4 한글 이름의 조합형·분해형 차이와 대소문자 차이는 '언급 있음' 쪽으로 읽는다", () => {
    const nfd = "자료/보고서.md".normalize("NFD");
    const s = survey(d("자료".normalize("NFD")), f(nfd), d("x"), f("x/Readme.MD"));
    expect(nfd).not.toBe("자료/보고서.md");
    expect(facts(s, { memory: "자료/보고서.md 는 분기마다 본다. x/readme.md 도." }).staleFiles).toEqual([]);
    expect(facts(s, {}).staleFiles).toEqual([nfd, "x/Readme.MD"]);
  });

  it("E5 문서가 없으면 빈 문서로 본다", () => {
    const s = survey(d("x"), f("x/old.md"));
    expect(() => facts(s, {})).not.toThrow();
    expect(facts(s, {})).toEqual({ staleFiles: ["x/old.md"], unlistedFolders: [], missingFolders: [], strayFiles: [] });
  });

  it("E6 뼈대·점 파일·skills·memory·archive 아래는 오래돼도 어느 사실에도 나오지 않는다", () => {
    const s = survey(
      f("PROJECT.md"),
      f("STRUCTURE.md"),
      f("todo.md"),
      f("memory.md"),
      f(".DS_Store"),
      d(".git"),
      f(".git/config"),
      d("skills"),
      f("skills/a/SKILL.md"),
      d("memory"),
      f("memory/2026-01-01.md"),
      d("archive"),
      f("archive/2026-01-01/x.md"),
      d("docs"),
      f("docs/.hidden"),
      d("docs/.cache"),
      f("docs/.cache/blob"),
    );
    expect(facts(s, { structure: table("docs") })).toEqual({
      staleFiles: [],
      unlistedFolders: [],
      missingFolders: [],
      strayFiles: [],
    });
  });

  it("E7 표에 없는 폴더·표에만 있는 폴더·집 바로 아래 파일이 각각 그 사실에 나온다", () => {
    const s = survey(d("docs"), d("notes"), f("stray.txt", RECENT), f("PROJECT.md"), f(".gitignore"));
    expect(facts(s, { structure: table("docs", "gone") })).toEqual({
      staleFiles: [],
      unlistedFolders: ["notes"],
      missingFolders: ["gone"],
      strayFiles: ["stray.txt"],
    });
  });

  it("E7 표를 읽을 수 없으면 폴더 어긋남은 내지 않는다", () => {
    const s = survey(d("docs"), d("notes"));
    expect(facts(s, { structure: "# 제목만" })).toMatchObject({ unlistedFolders: [], missingFolders: [] });
    expect(facts(s, {})).toMatchObject({ unlistedFolders: [], missingFolders: [] });
  });

  it("E8 어긋남도 오래된 파일도 없으면 사실이 없다", () => {
    const s = survey(d("docs"), f("docs/a.md", RECENT));
    expect(hasReviewFacts(facts(s, { structure: table("docs") }))).toBe(false);
    expect(hasReviewFacts(facts(HOME, HOME_DOCS))).toBe(true);
  });
});

describe("validateStructurePlan — 보관", () => {
  it("E9 최근 파일·문서에 언급된 파일·없는 경로·폴더는 보관되지 않는다", () => {
    expect(survives(archive("docs/recent.md"))).toBe(false);
    expect(survives(archive("docs/old.md"), HOME, { ...HOME_DOCS, todo: "docs/old.md 확인" })).toBe(false);
    expect(survives(archive("docs/none.md"))).toBe(false);
    expect(survives(archive("docs/sub"))).toBe(false);
  });

  it("E10 후보 파일은 통과하고 지문은 조사의 크기와 수정 시각이다", () => {
    const s = survey(d("docs"), f("docs/old.md", OLD, 1234));
    expect(validate([archive("docs/old.md")], s).ops).toEqual([
      { kind: "archive", path: "docs/old.md", reason: "오래됨", source: { kind: "file", size: 1234, mtimeMs: OLD }, dependsOn: [] },
    ]);
  });
});

describe("validateStructurePlan — 건드릴 수 없는 원본", () => {
  const WITH_SKELETON = survey(
    ...HOME.entries,
    f("PROJECT.md"),
    f("STRUCTURE.md"),
    f("memory.md"),
    f("todo.md"),
    d("memory"),
    f("memory/x.md"),
    f("memory/2026-01-01.md"),
    d("skills"),
    f("skills/x.md"),
    d("archive"),
    f("archive/2026-01-01/a.md"),
    f(".env"),
    f("docs/.secret"),
  );

  it.each([
    "../outside.md",
    "/etc/passwd",
    "PROJECT.md",
    "STRUCTURE.md",
    "memory.md",
    "todo.md",
    "memory/x.md",
    "memory/2026-01-01.md",
    "skills/x.md",
    ".env",
    "docs/.secret",
    "archive/2026-01-01/a.md",
    "Memory.md",
    "MEMORY/x.md",
  ])("WM-03 E11 계획은 뼈대를 옮기지 못한다 — 원본 %s", (source) => {
    expect(survives(archive(source), WITH_SKELETON)).toBe(false);
    expect(survives(move(source, "docs/moved.md"), WITH_SKELETON)).toBe(false);
    expect(isReviewablePath(source) && !source.startsWith("/") && !source.includes("..")).toBe(false);
  });

  it("E11 뼈대 이름의 폴더·표 행도 계획에 오르지 못한다", () => {
    for (const name of ["memory", "skills", "archive", ".git", "Archive"]) {
      expect(survives(mkdir(`${name}/x`), WITH_SKELETON), name).toBe(false);
      expect(survives(row("add", name, "x"), WITH_SKELETON), name).toBe(false);
    }
  });
});

describe("validateStructurePlan — 이동", () => {
  it.each([
    ["조사에 없는 원본", move("docs/none.md", "notes/none.md")],
    ["이미 있는 목적지", move("docs/old.md", "docs/old2.md")],
    ["대소문자만 다른 기존 목적지", move("docs/old.md", "docs/OLD2.md")],
    ["자기 안으로", move("docs", "docs/sub/docs")],
    ["원본과 같은 목적지", move("docs/old.md", "docs/old.md")],
    ["memory 아래 목적지", move("docs/old.md", "memory/old.md")],
    ["skills 아래 목적지", move("docs/old.md", "skills/old.md")],
    ["점 폴더 아래 목적지", move("docs/old.md", ".cache/old.md")],
    ["archive 아래 목적지", move("docs/old.md", "archive/2026-10-19/docs/old.md")],
    ["파일이 부모인 목적지", move("docs/old.md", "docs/old2.md/x.md")],
  ])("E12 %s 은 탈락한다", (_label, op) => {
    expect(survives(op)).toBe(false);
  });

  it("WM-03 E12 계획은 집 바로 아래에 파일을 두지 못한다", () => {
    expect(survives(move("docs/old.md", "old.md"))).toBe(false);
    expect(survives(move("docs/old.md", "notes/old.md"))).toBe(true);
    // 폴더는 집 바로 아래로 갈 수 있다.
    expect(survives(move("docs/sub", "sub"))).toBe(true);
  });

  it("E13 같은 목적지·같은 원본을 가진 작업이 둘 다 남지 않는다", () => {
    const sameDest = validate([move("docs/old.md", "notes/x.md"), move("docs/old2.md", "notes/x.md")]).ops;
    expect(sameDest).toHaveLength(1);
    const sameSource = validate([move("docs/old.md", "notes/a.md"), move("docs/old.md", "notes/b.md"), archive("docs/old.md")]).ops;
    expect(sameSource).toHaveLength(1);
    const chain = validate([move("docs/old.md", "notes/b.md"), move("notes/b.md", "notes/c.md")]).ops;
    expect(chain).toHaveLength(1);
    const nested = validate([move("docs", "docs2"), move("docs/old.md", "notes/old.md"), archive("docs/old2.md")]).ops;
    expect(nested).toHaveLength(1);
    const intoMoved = validate([move("docs/sub", "sub"), move("docs/old.md", "docs/sub/old.md")]).ops;
    expect(intoMoved).toHaveLength(1);
  });

  it("E17 조사 경로가 분해형이고 계획 경로가 조합형인 한글 파일은 통과하고, 저장되는 경로는 조사의 실제 경로다", () => {
    const dir = "자료".normalize("NFD");
    const file = `${dir}/${"보고서.md".normalize("NFD")}`;
    const s = survey(d(dir), f(file), d("notes"));
    const docs = { structure: table("자료", "notes") };
    const result = validate([archive("자료/보고서.md"), move("자료/보고서.md", "notes/보고서.md")], s, docs);
    expect(result.ops).toHaveLength(1);
    expect((result.ops[0] as { path: string }).path).toBe(file);
    const moved = validate([move("자료/보고서.md", "notes/보고서.md")], s, docs).ops[0] as { from: string; to: string };
    expect(moved.from).toBe(file);
    expect(moved.to).toBe("notes/보고서.md");
  });
});

describe("validateStructurePlan — 폴더와 표", () => {
  it("E14 이미 있는 경로·뼈대 아래·archive 는 만들 수 없고, 집 바로 아래 새 폴더는 만들 수 있다", () => {
    expect(survives(mkdir("docs"))).toBe(false);
    expect(survives(mkdir("docs/sub"))).toBe(false);
    expect(survives(mkdir("docs/old.md/x"))).toBe(false);
    expect(survives(mkdir("memory/x"))).toBe(false);
    expect(survives(mkdir("skills/x"))).toBe(false);
    expect(survives(mkdir("archive"))).toBe(false);
    expect(survives(mkdir("archive/2026"))).toBe(false);
    expect(survives(mkdir("newfolder"))).toBe(true);
    expect(survives(mkdir("docs/new"))).toBe(true);
    expect(validate([mkdir("newfolder"), mkdir("newfolder")]).ops).toHaveLength(1);
  });

  it("E15 없는 폴더의 행·상한을 넘는 행·81자 용도는 탈락한다 — 잘라서 통과시키지 않는다", () => {
    expect(survives(row("add", "nowhere", "x"))).toBe(false);
    expect(survives(row("add", "notes", "메모"))).toBe(true);
    expect(survives(row("add", "docs", "이미 있음"))).toBe(false);
    expect(survives(row("add", "notes", "가".repeat(81)))).toBe(false);
    expect(survives(row("add", "notes", "a | b"))).toBe(false);

    const fifteen = Array.from({ length: 15 }, (_, i) => `f${i}`);
    const full = survey(...fifteen.map((name) => d(name)), d("extra"));
    const fullDocs = { structure: table(...fifteen) };
    expect(survives(row("add", "extra", "x"), full, fullDocs)).toBe(false);

    // 15행에서 사라진 폴더의 행을 빼면 한 행을 더할 수 있다.
    const withGone = survey(...fifteen.slice(1).map((name) => d(name)), d("extra"));
    const swapped = validate([row("add", "extra", "x"), row("remove", "f0")], withGone, fullDocs).ops;
    expect(swapped.map((op) => op.kind === "structureRow" && op.action)).toEqual(["add", "remove"]);
  });

  it("E15 있는 폴더의 행은 빼지 못한다 — 그 폴더를 이 계획이 옮길 때만", () => {
    expect(survives(row("remove", "docs"))).toBe(false);
    expect(survives(row("remove", "notlisted"))).toBe(false);
    const moved = validate([move("docs", "documents"), row("remove", "docs"), row("add", "documents", "문서")]).ops;
    expect(moved).toHaveLength(3);
    expect(moved[2]).toMatchObject({ kind: "structureRow", action: "add", dependsOn: [1] });
  });

  it("E15 이 계획이 만드는 폴더의 행은 그 작업에 기댄다", () => {
    const result = validate([row("add", "inbox", "받은 것"), mkdir("inbox"), move("docs/old.md", "inbox/old.md")]).ops;
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({ kind: "structureRow", dependsOn: [2] });
    expect(result[1]).toMatchObject({ kind: "mkdir", dependsOn: [] });
    expect(result[2]).toMatchObject({ kind: "move", dependsOn: [2] });
  });

  it("E16 다섯 중 하나가 어기면 넷이 남고, 전부 어기면 남는 것이 없다", () => {
    const mixed = validate([
      archive("docs/old.md"),
      archive("docs/recent.md"),
      move("docs/old2.md", "notes/old2.md"),
      mkdir("inbox"),
      row("add", "notes", "메모"),
    ]);
    expect(mixed.ops).toHaveLength(4);
    expect(mixed.dropped).toBe(1);
    const none = validate([archive("docs/recent.md"), move("x", "y/z"), mkdir("docs")]);
    expect(none).toEqual({ ops: [], dropped: 3 });
  });
});

describe("validateStructurePlan — 적대적 계획", () => {
  it("E18 무엇을 넣어도 살아남은 작업은 불변식을 만족한다", () => {
    const s = survey(
      ...HOME.entries,
      f("PROJECT.md"),
      f("memory.md"),
      d("memory"),
      f("memory/2026-01-01.md"),
      d("skills"),
      d("archive"),
      f("stray.txt"),
    );
    const sources = ["docs/old.md", "docs/old2.md", "docs/recent.md", "docs/sub", "docs", "notes", "stray.txt", "memory.md", "PROJECT.md", "memory/2026-01-01.md", "skills", "archive", "../x", "/abs", "none.md", ".git/config"];
    const dests = ["notes/a.md", "docs/old2.md", "top.md", "archive/2026/a.md", "memory/a.md", "skills/a.md", ".x/a.md", "../a.md", "/abs/a.md", "docs/sub/deep.md", "docs/new/a.md", "inbox"];
    const hostile: StructureOpDraft[] = [];
    for (const source of sources) {
      hostile.push(archive(source));
      for (const dest of dests) hostile.push(move(source, dest));
    }
    for (const dest of dests) {
      hostile.push(mkdir(dest));
      hostile.push(row("add", dest, "x"));
      hostile.push(row("remove", dest));
    }
    expect(hostile.length).toBeGreaterThan(50);

    const stale = new Set(facts(s, HOME_DOCS).staleFiles);
    const existing = new Set(s.entries.map((entry) => pathKey(entry.path)));
    // 순서에 따라 살아남는 작업이 달라지므로 여러 순서로 본다.
    for (let shift = 0; shift < hostile.length; shift += 7) {
      const rotated = [...hostile.slice(shift), ...hostile.slice(0, shift)];
      const ops = validate(rotated, s).ops;
      const usedSources = new Set<string>();
      const usedDests = new Set<string>();
      for (const op of ops) {
        expect(isStoredOpSafe(op), JSON.stringify(op)).toBe(true);
        if (op.kind === "archive") expect(stale.has(op.path), op.path).toBe(true);
        if (op.kind === "archive" || op.kind === "move") {
          const source = pathKey(op.kind === "archive" ? op.path : op.from);
          expect(existing.has(source), source).toBe(true);
          expect(usedSources.has(source), source).toBe(false);
          usedSources.add(source);
        }
        if (op.kind === "move" || op.kind === "mkdir") {
          const dest = pathKey(op.kind === "move" ? op.to : op.path);
          expect(existing.has(dest), dest).toBe(false);
          expect(usedDests.has(dest), dest).toBe(false);
          expect(dest.startsWith("archive"), dest).toBe(false);
          usedDests.add(dest);
        }
        for (const dep of op.dependsOn) expect(dep >= 1 && dep <= ops.length).toBe(true);
      }
    }
  });
});

describe("지문", () => {
  const tree = survey(d("a"), f("a/x.md", 100, 5), f("a/y.md", 200, 7), d("a/sub"), f("a/sub/z.md", 300, 1));

  it("E19 파일의 지문은 크기·수정 시각이 달라지거나 없어지거나 폴더가 되면 다르다", () => {
    const base = fingerprintOf(tree, tree.entries[1]!);
    expect(sameFingerprint(base, { kind: "file", size: 5, mtimeMs: 100 })).toBe(true);
    expect(sameFingerprint(base, { kind: "file", size: 6, mtimeMs: 100 })).toBe(false);
    expect(sameFingerprint(base, { kind: "file", size: 5, mtimeMs: 101 })).toBe(false);
    expect(sameFingerprint(base, undefined)).toBe(false);
    expect(sameFingerprint(base, dirFingerprint([]))).toBe(false);
  });

  it("E19 폴더의 지문은 항목 추가·삭제·안의 파일 수정·안의 이름 바꾸기에 다르다", () => {
    const base = fingerprintOf(tree, tree.entries[0]!);
    const of = (...entries: SurveyEntry[]) => fingerprintOf(survey(d("a"), ...entries), d("a"));
    const same = [f("a/x.md", 100, 5), f("a/y.md", 200, 7), d("a/sub"), f("a/sub/z.md", 300, 1)];
    expect(sameFingerprint(base, of(...same))).toBe(true);
    expect(sameFingerprint(base, of(...same, f("a/new.md", 50, 0)))).toBe(false);
    expect(sameFingerprint(base, of(...same.slice(1)))).toBe(false);
    expect(sameFingerprint(base, of(f("a/x.md", 100, 6), ...same.slice(1)))).toBe(false);
    expect(sameFingerprint(base, of(f("a/x.md", 999, 5), ...same.slice(1)))).toBe(false);
    // 이름만 바꿈 — 개수·크기·시각은 그대로다.
    expect(sameFingerprint(base, of(f("a/renamed.md", 100, 5), ...same.slice(1)))).toBe(false);
    expect(sameFingerprint(base, { kind: "file", size: 13, mtimeMs: 300 })).toBe(false);
  });
});

describe("보관 목적지와 순서", () => {
  it("E20 보관 목적지는 archive/<적용 날짜>/<원래 경로> 다", () => {
    expect(archiveDestination("docs/old/a.md", new Date(2026, 9, 19, 9, 30))).toBe("archive/2026-10-19/docs/old/a.md");
    expect(archiveDestination("a.md", new Date(2026, 0, 5, 23, 59))).toBe("archive/2026-01-05/a.md");
  });

  it("E21 적용은 폴더 만들기 → 이동 → 보관 → 표 순서다", () => {
    const ops = validate([row("add", "inbox", "x"), archive("docs/old.md"), move("docs/old2.md", "inbox/o.md"), mkdir("inbox")]).ops;
    const items = ops.map((op: StructureOp, index) => ({ op, number: index + 1 }));
    expect(applyOrder(items).map((item) => item.op.kind)).toEqual(["mkdir", "move", "archive", "structureRow"]);
    expect(applyOrder(items).map((item) => item.number)).toEqual([4, 3, 2, 1]);
  });
});
