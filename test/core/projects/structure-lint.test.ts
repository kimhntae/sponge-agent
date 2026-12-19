import { describe, expect, it } from "vitest";
import { CURRENT_TEMPLATE_VERSION, type ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import type { LintFinding } from "../../../src/contracts/projects/context.js";
import { assembleMainContext, assembleSharedContext } from "../../../src/core/projects/assembly.js";
import { lintProject, STRUCTURE_SIGNAL_NAME_LIMIT } from "../../../src/core/projects/lint.js";
import { renderStructureMd } from "../../../src/core/projects/structure-doc.js";
import { structureMdWith } from "../../helpers/structure-table.js";

const manifest: ProjectManifest = {
  name: "daily",
  createdAt: "2026-07-05T00:00:00.000Z",
  templateVersion: CURRENT_TEMPLATE_VERSION,
  agent: {},
};
const RESERVED_DIRS = ["memory", "skills", ".claude"];
const RESERVED_FILES = ["PROJECT.md", "STRUCTURE.md", "todo.md", "memory.md", ".DS_Store", ".gitignore"];

function lint(structure: {
  content?: string | undefined;
  dirs?: string[];
  files?: string[];
  reverted?: boolean;
}): LintFinding[] {
  return lintProject({
    manifest,
    sizes: {},
    currentTemplateVersion: CURRENT_TEMPLATE_VERSION,
    structure: {
      content: "content" in structure ? structure.content : structureMdWith(["주식"]),
      topLevelDirs: structure.dirs ?? [...RESERVED_DIRS, "주식"],
      topLevelFiles: structure.files ?? RESERVED_FILES,
      ...(structure.reverted ? { reverted: true } : {}),
    },
  });
}
const kinds = (findings: LintFinding[]): string[] => findings.map((f) => f.kind);

describe("구조 어긋남 신호", () => {
  it("T-K5-1 표와 폴더가 맞으면 신호가 없다 — sponge의 이름과 점으로 시작하는 이름은 대상이 아니다", () => {
    expect(lint({})).toEqual([]);
  });

  it("T-K5-2 표에 없는 폴더를 이름과 함께 알린다", () => {
    const findings = lint({ dirs: [...RESERVED_DIRS, "주식", "임시"] });
    expect(kinds(findings)).toEqual(["structure_unlisted_folder"]);
    expect(findings[0]!.detail).toContain("임시/");
    expect(findings[0]!.detail).not.toContain("주식/");
  });

  it("T-K5-3 표에 먼저 적고 폴더가 아직 없는 것은 알리지 않는다", () => {
    expect(lint({ content: structureMdWith(["주식", "리서치"]) })).toEqual([]);
  });

  it("T-K5-4 바로 아래에 놓인 파일을 이름과 함께 알린다", () => {
    const findings = lint({ files: [...RESERVED_FILES, "report.md"] });
    expect(kinds(findings)).toEqual(["top_level_file"]);
    expect(findings[0]!.detail).toContain("report.md");
  });

  it("T-K5-6 STRUCTURE.md가 없으면 그것 하나만 알린다 — 폴더마다 쏟아내지 않는다", () => {
    const findings = lint({ content: undefined, dirs: [...RESERVED_DIRS, "a", "b", "c"] });
    expect(kinds(findings)).toEqual(["structure_damaged"]);
  });

  it("T-K5-6 헤딩이 사라졌거나 상한을 넘었으면 각각 알린다", () => {
    expect(kinds(lint({ content: "# 구조\n", dirs: RESERVED_DIRS }))).toEqual(["structure_damaged"]);
    const over = renderStructureMd().replace(
      "\n## Shared folders",
      `${Array.from({ length: 16 }, (_, i) => `| f${i}/ | | |\n`).join("")}\n## Shared folders`,
    );
    expect(kinds(lint({ content: over, dirs: RESERVED_DIRS }))).toEqual(["structure_over_cap"]);
  });

  it("N5 한글 제목의 STRUCTURE.md 는 제목 두 줄이 없는 같은 파일과 신호가 같다", () => {
    const table = (heading: string | null) => [...(heading === null ? [] : [heading]), "", "| 폴더 | 무엇 | 이름 |", "|---|---|---|", "| stocks/ | | |", ""];
    const file = (project: string | null, shared: string | null) => ["# 구조", "", ...table(project), ...table(shared)].join("\n");
    // 폴더 이름은 사유에 그대로 실리므로 영문으로 둔다 — 아래의 "한글 없음"이 제목 표기만 보게.
    const dirs = [...RESERVED_DIRS, "stocks"];
    const korean = lint({ content: file("## 프로젝트 폴더", "## 공유 폴더"), dirs });
    expect(korean).not.toEqual([]);
    expect(korean).toEqual(lint({ content: file(null, null), dirs }));
    for (const finding of korean) expect(finding.detail).not.toMatch(/[가-힣]/);
  });

  it("T-K5-7 macOS가 풀어 쓴 한글(NFD)로 돌려준 폴더 이름도 표의 이름과 같다", () => {
    expect(lint({ dirs: [...RESERVED_DIRS, "주식".normalize("NFD")] })).toEqual([]);
  });

  it("T-K5-7 대소문자가 다르면 다른 폴더다", () => {
    expect(kinds(lint({ content: structureMdWith(["Notes"]), dirs: ["notes"] }))).toEqual(["structure_unlisted_folder"]);
  });

  it("T-K5-8 이름은 정해진 개수까지만 싣고 나머지는 개수로 알린다", () => {
    const many = Array.from({ length: 20 }, (_, i) => `d${String(i).padStart(2, "0")}`);
    const detail = lint({ dirs: many })[0]!.detail;
    expect(detail).toContain(`and ${20 - STRUCTURE_SIGNAL_NAME_LIMIT} more`);
    expect(detail).toContain("d04/");
    expect(detail).not.toContain("d05/");
  });

  it("T-K2-7 직전 편집이 되돌려졌으면 한 번 알린다", () => {
    expect(kinds(lint({ reverted: true }))).toEqual(["structure_reverted"]);
  });

  it("구조 입력이 없는 호출부에서는 검사하지 않는다", () => {
    expect(lintProject({ manifest, sizes: {}, currentTemplateVersion: CURRENT_TEMPLATE_VERSION })).toEqual([]);
  });
});

describe("<project_structure> 조립", () => {
  const stable = { skillsPrompt: "SKILLS", projectMd: "# daily" };

  it("T-K6-1 PROJECT.md 다음, memory.md 앞에 놓인다", () => {
    const { stable: text } = assembleMainContext(stable, { structureMd: "STRUCT", memoryMd: "MEM" });
    const order = ["<project>", "<project_structure>\nSTRUCT\n</project_structure>", "<project_memory>"].map((m) => text.indexOf(m));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("T-K6-2 제3자 입력 세션의 조립에는 들어갈 자리가 없다", () => {
    expect(assembleSharedContext(stable).stable).not.toContain("project_structure");
  });

  it("T-K6-3 STRUCTURE.md가 없으면 빈 블록을 내지 않는다", () => {
    expect(assembleMainContext(stable, { memoryMd: "MEM" }).stable).not.toContain("project_structure");
  });

  it("T-K6-5 STRUCTURE.md가 바뀌어도 그 앞의 prefix는 그대로다", () => {
    const a = assembleMainContext(stable, { structureMd: "A", memoryMd: "MEM" }).stable;
    const b = assembleMainContext(stable, { structureMd: "B", memoryMd: "MEM" }).stable;
    const cut = a.indexOf("<project_structure>");
    expect(a.slice(0, cut)).toBe(b.slice(0, cut));
    expect(a).toBe(assembleMainContext(stable, { structureMd: "A", memoryMd: "MEM" }).stable);
  });
});

describe("구조 어긋남 신호 — 보관 폴더 (명세 WM-04, run 20261014_project-structure-review §5 C5)", () => {
  it("C5 표에 없는 최상위 폴더가 archive 뿐이면 신호가 없다", () => {
    expect(lint({ dirs: [...RESERVED_DIRS, "주식", "archive"] })).toEqual([]);
  });

  it("C5 archive 와 stuff 가 표에 없으면 stuff 만 신호에 나온다", () => {
    const findings = lint({ dirs: [...RESERVED_DIRS, "주식", "archive", "stuff"] });
    expect(kinds(findings)).toEqual(["structure_unlisted_folder"]);
    expect(findings[0]!.detail).toContain("stuff/");
    expect(findings[0]!.detail).not.toContain("archive");
  });
});
