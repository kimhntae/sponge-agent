import { describe, expect, it } from "vitest";
import {
  applyStructureRows,
  checkStructureDoc,
  exceedsStructureCap,
  normalizeFolderName,
  parseStructureDoc,
  renderStructureMd,
} from "../../../src/core/projects/structure-doc.js";
import { DEFAULT_BUDGETS } from "../../../src/contracts/projects/manifest.js";
import { checkManagedFile } from "../../../src/core/projects/write-guard.js";
import { structureMdWith } from "../../helpers/structure-table.js";

const HANGUL = /[가-힣]/;
const damaged = (content: string) =>
  checkManagedFile(content, "STRUCTURE.md", DEFAULT_BUDGETS).filter((f) => f.kind === "structure_damaged");

const doc = (projectRows: string[], sharedRows: string[] = []): string =>
  [
    "# 구조",
    "",
    "## Project folders",
    "",
    "| 폴더 | 무엇을 두는가 | 파일 이름 |",
    "|---|---|---|",
    ...projectRows.map((name) => `| ${name} | 설명 | 규칙 |`),
    "",
    "## Shared folders",
    "",
    "| 폴더 | 무엇을 내놓는가 | 파일 이름 |",
    "|---|---|---|",
    ...sharedRows.map((name) => `| ${name} | 설명 | 규칙 |`),
    "",
  ].join("\n");

/** 제목도 표 머리도 영어인 파일 — 새 프로젝트가 받는 모양. */
const englishDoc = (projectRows: readonly string[] = []): string =>
  [
    "# Structure",
    "",
    "## Project folders",
    "",
    "| Folder | What goes here | File names |",
    "|---|---|---|",
    ...projectRows.map((name) => `| ${name}/ | notes | rule |`),
    "",
    "## Shared folders",
    "",
    "| Folder | What it offers | File names |",
    "|---|---|---|",
    "",
  ].join("\n");

const names = (n: number, prefix = "폴더"): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}/`);

describe("STRUCTURE.md 파서", () => {
  it("T-K2-1 표 둘을 따로 읽고 머리·구분선은 행으로 세지 않는다", () => {
    expect(parseStructureDoc(doc(["주식/", "리서치/"], ["요약/"]))).toEqual({
      projectFolders: ["주식", "리서치"],
      sharedFolders: ["요약"],
    });
  });

  it("T-K2-2 표마다 15행까지 — 16행은 초과, 두 표는 따로 센다", () => {
    expect(exceedsStructureCap(doc(names(15)))).toBe(false);
    expect(exceedsStructureCap(doc(names(15), names(15, "공유")))).toBe(false);
    expect(exceedsStructureCap(doc(names(16)))).toBe(true);
    expect(checkStructureDoc(doc(names(3), names(16, "공유")))).toEqual([
      { kind: "too_many_rows", table: "shared", count: 16 },
    ]);
  });

  it("T-K2-3 같은 폴더가 두 행이면 위반이다 — 끝의 /·백틱·공백은 같은 이름으로 본다", () => {
    expect(checkStructureDoc(doc(["주식/", "`주식`"]))).toEqual([
      { kind: "duplicate_folder", table: "project", name: "주식" },
    ]);
  });

  it("T-K2-4 표가 없거나 문장이 섞여도 던지지 않는다", () => {
    expect(parseStructureDoc("")).toEqual({ projectFolders: undefined, sharedFolders: undefined });
    expect(checkStructureDoc("# 구조\n")).toEqual([
      { kind: "missing_heading", heading: "## Project folders" },
      { kind: "missing_heading", heading: "## Shared folders" },
    ]);
    const mixed = doc(["주식/"]).replace("## Shared folders", "주식 폴더는 종목별로 나눈다.\n\n## Shared folders");
    expect(parseStructureDoc(mixed).projectFolders).toEqual(["주식"]);
    expect(parseStructureDoc("## Project folders\n\n| 폴더 | 무엇 | 이름 |\n|---|---|---|\n| 주식/ | | |\n").projectFolders).toEqual(["주식"]);
  });

  it("K8 S2 영어 표 머리 줄은 행으로 세지 않는다", () => {
    expect(parseStructureDoc(englishDoc())).toEqual({ projectFolders: [], sharedFolders: [] });
  });

  it("K9 S7 표 칸 안의 제목 글자는 제목으로 읽히지 않는다", () => {
    const content = englishDoc(["notes"]).replace(
      "| notes/ | notes | rule |",
      "| notes/ | see ## Shared folders | rule |\n| more/ | ## Project folders | rule |",
    );
    expect(parseStructureDoc(content).projectFolders).toEqual(["notes", "more"]);
    expect(parseStructureDoc(content).sharedFolders).toEqual([]);
  });

  it.each([
    ["제목 줄 그대로", "## Project folders", true],
    ["앞뒤 공백", "  ## Project folders  ", true],
    ["뒤에 글자가 붙은 줄", "## Project folders (old)", false],
    ["한 단계 아래 제목", "### Project folders", false],
    ["줄이 없다", null, false],
  ] as const)("A1 쓰기 검사·구조 검사·표 파서가 같은 줄에서 같은 판정을 낸다 — %s", (_label, line, isHeading) => {
    const lines = englishDoc(["notes"]).split("\n");
    const at = lines.indexOf("## Project folders");
    const content = (line === null ? [...lines.slice(0, at), ...lines.slice(at + 1)] : lines.with(at, line)).join("\n");
    const missing = checkStructureDoc(content).filter((v) => v.kind === "missing_heading");
    if (isHeading) {
      expect(damaged(content)).toEqual([]);
      expect(missing).toEqual([]);
      expect(parseStructureDoc(content).projectFolders).toEqual(["notes"]);
    } else {
      expect(damaged(content)).toHaveLength(1);
      expect(missing).toEqual([{ kind: "missing_heading", heading: "## Project folders" }]);
      expect(parseStructureDoc(content).projectFolders).toBeUndefined();
    }
  });

  it("N4 한글 제목의 STRUCTURE.md 는 제목이 없는 파일이다 — 표를 읽지 않고 두 제목이 다 소실이다", () => {
    const korean = doc(["주식/"], ["요약/"]).replace("## Project folders", "## 프로젝트 폴더").replace("## Shared folders", "## 공유 폴더");
    expect(parseStructureDoc(korean)).toEqual({ projectFolders: undefined, sharedFolders: undefined });
    expect(checkStructureDoc(korean)).toEqual([
      { kind: "missing_heading", heading: "## Project folders" },
      { kind: "missing_heading", heading: "## Shared folders" },
    ]);
    expect(exceedsStructureCap(korean)).toBe(false);
  });

  it("헤딩 소실은 상한 초과가 아니다 — 되돌림 대상이 아니다", () => {
    expect(exceedsStructureCap("# 구조\n")).toBe(false);
  });

  it("macOS가 돌려주는 풀어 쓴 한글(NFD)과 표의 이름(NFC)이 같은 이름이다", () => {
    expect(normalizeFolderName("주식".normalize("NFD"))).toBe("주식".normalize("NFC"));
    expect(normalizeFolderName(" `주식/` ")).toBe("주식");
  });
});

describe("STRUCTURE.md 생성", () => {
  it("T-K9-5 새 프로젝트의 것은 헤딩 둘과 빈 표 — 위반이 없다", () => {
    const empty = renderStructureMd();
    expect(parseStructureDoc(empty)).toEqual({ projectFolders: [], sharedFolders: [] });
    expect(checkStructureDoc(empty)).toEqual([]);
  });

  it("C-6 새 프로젝트의 STRUCTURE.md 는 바이트 단위로 그대로다 (T-553 이전 출력)", () => {
    expect(renderStructureMd()).toBe(
      "# Structure\n\n## Project folders\n\n| Folder | What goes here | File names |\n|---|---|---|\n\n## Shared folders\n\n| Folder | What it offers | File names |\n|---|---|---|\n",
    );
  });

  it.each([0, 2, 16])("K10 S8 새로 만드는 STRUCTURE.md(폴더 %i개)는 영어 제목이고 자기 계약의 검사를 통과한다", (count) => {
    const folders = Array.from({ length: count }, (_, i) => `f${String(i + 1)}`);
    const content = structureMdWith(folders);
    expect(content.split("\n")[0]).toBe("# Structure");
    for (const heading of ["## Project folders", "## Shared folders"]) {
      expect(content.split("\n").filter((line) => line === heading), heading).toHaveLength(1);
    }
    expect(content).not.toMatch(HANGUL);
    expect(parseStructureDoc(content).projectFolders).toEqual(folders.slice(0, 15));
    expect(checkStructureDoc(content)).toEqual([]);
    expect(damaged(content)).toEqual([]);
  });

  it("T-K7-9 폴더가 15개를 넘으면 15행까지만 적는다", () => {
    const rendered = structureMdWith(names(20).map((n) => n.replace("/", "")));
    expect(parseStructureDoc(rendered).projectFolders).toHaveLength(15);
    expect(checkStructureDoc(rendered)).toEqual([]);
  });
});

describe("applyStructureRows — 표의 행만 고친다 (명세 WM-04, run 20261014_project-structure-review §5 D1~D9)", () => {
  const rowsOf = (content: string) => parseStructureDoc(content).projectFolders ?? [];
  const add = (folder: string, purpose = "설명") => ({ action: "add" as const, folder, purpose });
  const remove = (folder: string) => ({ action: "remove" as const, folder });
  const WITH_PROSE = [
    "# 구조",
    "",
    "여기는 내가 적은 문장이다.",
    "",
    "## Project folders",
    "",
    "표 위의 메모.",
    "",
    "| 폴더 | 무엇을 두는가 | 파일 이름 |",
    "|---|---|---|",
    "| 주식/ | 종목 메모 | 종목.md |",
    "| 여행/ | 일정 | |",
    "",
    "표 아래의 메모.",
    "",
    "## Shared folders",
    "",
    "| 폴더 | 무엇을 내놓는가 | 파일 이름 |",
    "|---|---|---|",
    "| 뉴스/ | 요약 | |",
    "",
    "끝 문장.",
    "",
  ].join("\n");
  /** 표의 행(헤더·구분선 포함)을 뺀 나머지 줄 — 표 밖이 그대로인지 본다. */
  const outsideProjectRows = (content: string, folders: string[]): string =>
    content.split("\n").filter((line) => !folders.some((name) => line.startsWith(`| ${name}/ |`))).join("\n");
  const fifteen = Array.from({ length: 15 }, (_, i) => `f${i}`);

  it("D1 행을 더해도 표 밖의 문장과 공유 폴더 표는 그대로다", () => {
    const { content, outcomes } = applyStructureRows(WITH_PROSE, [add("메모", "짧은 글")]);
    expect(outcomes).toEqual([{ applied: true }]);
    expect(rowsOf(content)).toEqual(["주식", "여행", "메모"]);
    expect(outsideProjectRows(content, ["메모"])).toBe(WITH_PROSE);
    expect(parseStructureDoc(content).sharedFolders).toEqual(["뉴스"]);
    expect(content).toContain("| 메모/ | 짧은 글 | |");
  });

  it("D2 행을 빼도 표 밖의 문장과 공유 폴더 표는 그대로다", () => {
    const { content, outcomes } = applyStructureRows(WITH_PROSE, [remove("여행")]);
    expect(outcomes).toEqual([{ applied: true }]);
    expect(rowsOf(content)).toEqual(["주식"]);
    expect(content).toBe(WITH_PROSE.replace("| 여행/ | 일정 | |\n", ""));
    expect(parseStructureDoc(content).sharedFolders).toEqual(["뉴스"]);
  });

  it("D3 상한을 넘는 추가는 건너뛴다 — 있던 행은 그대로다", () => {
    const full = structureMdWith(fifteen);
    const one = applyStructureRows(full, [add("extra")]);
    expect(one.content).toBe(full);
    expect(one.outcomes).toEqual([{ applied: false, reason: "cap" }]);

    const two = applyStructureRows(structureMdWith(fifteen.slice(0, 14)), [add("a"), add("b")]);
    expect(two.outcomes).toEqual([{ applied: true }, { applied: false, reason: "cap" }]);
    expect(rowsOf(two.content)).toHaveLength(15);
  });

  it("D4 15행에서 삭제 하나와 추가 하나는 둘 다 반영된다 — 삭제를 먼저 센다", () => {
    const result = applyStructureRows(structureMdWith(fifteen), [add("extra"), remove("f3")]);
    expect(result.outcomes).toEqual([{ applied: true }, { applied: true }]);
    expect(rowsOf(result.content)).toHaveLength(15);
    expect(rowsOf(result.content)).toContain("extra");
    expect(rowsOf(result.content)).not.toContain("f3");
  });

  it("D5 이미 있는 폴더의 추가와 없는 행의 삭제는 건너뛰고 본문이 바이트 그대로다", () => {
    const result = applyStructureRows(WITH_PROSE, [add("주식"), remove("없는폴더"), add("`여행/`")]);
    expect(result.content).toBe(WITH_PROSE);
    expect(result.outcomes).toEqual([
      { applied: false, reason: "already" },
      { applied: false, reason: "already" },
      { applied: false, reason: "already" },
    ]);
  });

  it("D6 같은 목록을 두 번 적용하면 둘째는 전부 건너뛰고 결과가 같다", () => {
    const changes = [add("메모"), remove("여행"), add("자료")];
    const first = applyStructureRows(WITH_PROSE, changes);
    const second = applyStructureRows(first.content, changes);
    expect(second.content).toBe(first.content);
    expect(second.outcomes.every((outcome) => !outcome.applied)).toBe(true);
  });

  it("D7 제목만 있는 새 문서·CRLF 문서·끝 개행 없는 문서에서도 더한 행이 읽히고 줄 끝 관례가 유지된다", () => {
    const fresh = applyStructureRows(renderStructureMd(), [add("메모")]);
    expect(rowsOf(fresh.content)).toEqual(["메모"]);
    expect(parseStructureDoc(fresh.content).sharedFolders).toEqual([]);

    const crlf = structureMdWith(["a"]).replace(/\n/g, "\r\n");
    const crlfResult = applyStructureRows(crlf, [add("메모")]);
    expect(rowsOf(crlfResult.content)).toEqual(["a", "메모"]);
    expect(crlfResult.content.replace(/\r\n/g, "")).not.toContain("\n");

    const noNewline = "## Project folders\n\n| Folder | What | Files |\n|---|---|---|\n| a/ | | |";
    const tail = applyStructureRows(noNewline, [add("메모")]);
    expect(rowsOf(tail.content)).toEqual(["a", "메모"]);
    expect(tail.content.endsWith("\n")).toBe(false);
  });

  it("D7 표가 없는 문서는 건드리지 않는다", () => {
    for (const content of ["", "# 제목만", "## Project folders\n\n표가 없다"]) {
      const result = applyStructureRows(content, [add("메모")]);
      expect(result.content).toBe(content);
      expect(result.outcomes).toEqual([{ applied: false, reason: "no_table" }]);
    }
  });

  it("D8 용도나 폴더에 세로줄·백틱·개행이 있으면 그 행은 건너뛴다 — 열이 깨지지 않는다", () => {
    const result = applyStructureRows(WITH_PROSE, [
      add("메모", "a | b"),
      add("자료", "한 줄\n두 줄"),
      add("코드", "`x`"),
      add("a|b"),
      add("정상", "괜찮다"),
    ]);
    expect(result.outcomes.map((outcome) => outcome.applied)).toEqual([false, false, false, false, true]);
    expect(rowsOf(result.content)).toEqual(["주식", "여행", "정상"]);
  });

  it("D9 어떤 결과도 기존 검사를 통과하고 행 수가 상한 안이다", () => {
    const inputs = [WITH_PROSE, renderStructureMd(), structureMdWith(fifteen), structureMdWith(fifteen.slice(0, 14))];
    const changeSets = [
      [add("메모")],
      [remove("주식"), remove("f0"), add("x"), add("y"), add("z")],
      Array.from({ length: 20 }, (_, i) => add(`n${i}`)),
      [add("메모"), add("메모"), remove("메모")],
    ];
    for (const input of inputs) {
      for (const changes of changeSets) {
        const { content } = applyStructureRows(input, changes);
        expect(checkStructureDoc(content).filter((v) => v.kind !== "missing_heading")).toEqual([]);
        expect(rowsOf(content).length).toBeLessThanOrEqual(15);
        expect(damaged(content)).toEqual(damaged(input));
      }
    }
  });
});
