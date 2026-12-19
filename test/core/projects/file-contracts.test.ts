import { describe, expect, it } from "vitest";
import { USER_PROFILE_CONTRACT } from "../../../src/core/projects/file-contracts.js";
import { isManagedFileName, managedFileAlternation } from "../../../src/core/projects/file-contracts.js";
import { DEFAULT_BUDGETS } from "../../../src/contracts/projects/manifest.js";
import {
  DAILY_LOG_CONTRACT,
  DAILY_SUMMARY_CONTRACT,
  INJECTED_FILE_NAMES,
  MANAGED_FILE_CONTRACTS,
  type InjectedFileName,
  MANAGED_FILE_NAMES,
  RESERVED_ENTRIES,
  STRUCTURE_MAX_ROWS_PER_TABLE,
  canonicalManagedFileName,
  isReservedEntryName,
} from "../../../src/core/projects/file-contracts.js";
import { PERSONAL_LAYER_ENTRIES } from "../../../src/core/projects/personal-layer.js";
import { detectManagedFileTargetPath } from "../../../src/core/projects/write-guard.js";
import { detectManagedFileTarget } from "../../../src/core/security/project-path-command.js";
import { ROOT_PROTECTED_ENTRIES } from "../../../src/core/security/delete-guard.js";

const base = "/home/u/.sponge/projects/stocks";

describe("파일 계약 — 한 표에서 파생된다", () => {
  it("T-K1-1 감시 대상 관리 파일은 넷이다", () => {
    expect([...MANAGED_FILE_NAMES].sort()).toEqual(["PROJECT.md", "STRUCTURE.md", "memory.md", "todo.md"]);
  });

  it.each(MANAGED_FILE_NAMES.map((name) => [name]))("T-K1-2 감시 정규식이 %s를 잡는다", (name) => {
    expect(detectManagedFileTargetPath(`${base}/${name}`)).toEqual({ projectId: "stocks", file: name });
    expect(detectManagedFileTarget(`echo x >> ~/.sponge/projects/stocks/${name}`)).toEqual({ projectId: "stocks", file: name });
  });

  it.each([["NOTES.md"], ["xPROJECT.md"], ["notes/PROJECT.md"], ["skills/memory/SKILL.md"]])(
    "T-K1-3 이름만 닮은 %s는 관리 파일이 아니다",
    (name) => {
      expect(detectManagedFileTargetPath(`${base}/${name}`)).toBeNull();
    },
  );

  it("T-K1-4 예약된 이름은 관리 파일·개인층·스킬 폴더를 모두 담고, 삭제 보호 목록이 그것을 포함한다", () => {
    const names = RESERVED_ENTRIES.map((entry) => entry.name);
    for (const name of [...MANAGED_FILE_NAMES, ...PERSONAL_LAYER_ENTRIES.map((e) => e.name), "skills"]) {
      expect(names, name).toContain(name);
      expect(ROOT_PROTECTED_ENTRIES, name).toContain(name);
    }
    expect(new Set(names).size).toBe(names.length);
    expect(isReservedEntryName("memory")).toBe(true);
    expect(isReservedEntryName("주식")).toBe(false);
  });

  it("T-K1-5 C1 H7 필수 헤딩 — PROJECT.md는 새 셋, STRUCTURE.md는 표 둘, 표기는 영어 하나다", () => {
    expect(MANAGED_FILE_CONTRACTS["PROJECT.md"].requiredHeadings).toEqual(["## Identity", "## Always", "## Never"]);
    expect(MANAGED_FILE_CONTRACTS["STRUCTURE.md"].requiredHeadings).toEqual(["## Project folders", "## Shared folders"]);
    for (const contract of [MANAGED_FILE_CONTRACTS["todo.md"], MANAGED_FILE_CONTRACTS["memory.md"], DAILY_LOG_CONTRACT]) {
      expect(contract.requiredHeadings, contract.name).toEqual([]);
    }
    for (const contract of Object.values(MANAGED_FILE_CONTRACTS)) {
      for (const heading of contract.requiredHeadings) expect(heading).not.toMatch(/[가-힣]/);
    }
  });

  it("T-K1-6 무른 상한은 project.json의 예산 키를 가리키고, STRUCTURE.md만 단단한 행 수 상한이다", () => {
    for (const contract of [...Object.values(MANAGED_FILE_CONTRACTS), DAILY_LOG_CONTRACT, DAILY_SUMMARY_CONTRACT]) {
      if (contract.cap.kind === "soft") expect(DEFAULT_BUDGETS[contract.cap.budgetKey]).toBeGreaterThan(0);
    }
    // T-1428: the daily log and summary have no budget — the code that writes/injects them bounds them.
    expect(DAILY_LOG_CONTRACT.cap).toEqual({ kind: "harness" });
    expect(DAILY_SUMMARY_CONTRACT.cap).toEqual({ kind: "harness" });
    expect(MANAGED_FILE_CONTRACTS["STRUCTURE.md"].cap).toEqual({ kind: "hard", maxRowsPerTable: 15 });
    expect(STRUCTURE_MAX_ROWS_PER_TABLE).toBe(15);
    expect(Object.keys(DEFAULT_BUDGETS).sort()).toEqual(["memoryMd", "projectMd", "todoMd"]);
  });
});

/** 이름마다 변형 셋 — 전부 대문자 · 전부 소문자 · 섞음. */
const CASE_VARIANTS: ReadonlyArray<readonly [string, string]> = [
  ["PROJECT.md", "PROJECT.MD"], ["PROJECT.md", "project.md"], ["PROJECT.md", "Project.MD"],
  ["STRUCTURE.md", "STRUCTURE.MD"], ["STRUCTURE.md", "structure.md"], ["STRUCTURE.md", "Structure.md"],
  ["todo.md", "TODO.MD"], ["todo.md", "todo.md"], ["todo.md", "Todo.Md"],
  ["memory.md", "MEMORY.MD"], ["memory.md", "memory.md"], ["memory.md", "MEMORY.md"],
];

describe("canonicalManagedFileName — 대소문자만 다른 이름을 정식 표기로", () => {
  it("MC-01 정식 이름은 그대로", () => {
    for (const name of MANAGED_FILE_NAMES) expect(canonicalManagedFileName(name)).toBe(name);
  });

  it.each(CASE_VARIANTS)("MC-02 정식 %s ← %s", (canonical, variant) => {
    expect(canonicalManagedFileName(variant)).toBe(canonical);
  });

  it("MC-03 네 이름의 소문자 형태가 서로 다르다 — 맵이 한 항목을 덮어쓰지 않는다", () => {
    expect(new Set(MANAGED_FILE_NAMES.map((n) => n.toLowerCase())).size).toBe(MANAGED_FILE_NAMES.length);
  });

  it.each([
    "", "notes.md", "NOTES.MD", "xPROJECT.md", "todo", "memory", "project.json", "todo.md.bak",
    " todo.md", "todo.md ", "notes/PROJECT.md",
  ])("MC-04 모르는 이름 %j 은 undefined", (name) => {
    expect(canonicalManagedFileName(name)).toBeUndefined();
  });

  it.each(CASE_VARIANTS)("MC-05 정규식이 잡는 변형 %s ← %s 은 변환도 된다", (_canonical, variant) => {
    expect(detectManagedFileTarget(`echo x >> ~/.sponge/projects/stocks/${variant}`)).not.toBeNull();
    expect(canonicalManagedFileName(variant)).toBeDefined();
  });
});

/**
 * 사용자 프로필(`USER.md`)의 계약은 관리 파일 표 **밖**에 있다 (명세 PM-20, run 20261013_agent-harness-6-user-profile §5).
 * 표의 키에서 감시 정규식·예약 이름·삭제 보호가 파생되므로, 표에 넣으면 모든 프로젝트 폴더의 `USER.md` 라는 이름에 규칙이 걸린다.
 */
describe("사용자 프로필 계약 — 관리 파일 표의 파생은 그대로다", () => {
  it("UP-10 관리 파일 표의 키 집합은 변경 전 넷 그대로이고 USER.md 가 없다", () => {
    expect(Object.keys(MANAGED_FILE_CONTRACTS)).toEqual(["PROJECT.md", "STRUCTURE.md", "todo.md", "memory.md"]);
    expect(MANAGED_FILE_NAMES).toEqual(["PROJECT.md", "STRUCTURE.md", "todo.md", "memory.md"]);
    expect(isManagedFileName("USER.md")).toBe(false);
    expect(canonicalManagedFileName("user.md")).toBeUndefined();
    expect(managedFileAlternation()).toBe("PROJECT\\.md|STRUCTURE\\.md|todo\\.md|memory\\.md");
  });

  it("UP-11 감시 정규식·예약 이름·삭제 보호 목록은 프로젝트 폴더의 USER.md 를 가리키지 않는다", () => {
    expect(detectManagedFileTargetPath(`${base}/USER.md`)).toBeNull();
    expect(detectManagedFileTargetPath("/home/u/.sponge/shared/USER.md")).toBeNull();
    expect(RESERVED_ENTRIES.map((entry) => entry.name)).not.toContain("USER.md");
    expect(isReservedEntryName("USER.md")).toBe(false);
    expect(ROOT_PROTECTED_ENTRIES).not.toContain("USER.md");
  });

  it("PM-20 UP-12 프로필 계약은 단단한 상한을 갖는다", () => {
    expect(USER_PROFILE_CONTRACT).toMatchObject({
      name: "USER.md",
      cap: { kind: "hard", maxLines: 12, maxLineChars: 80 },
    });
    // 일일 로그 계약과 같은 자리(표 밖의 한 건)다.
    expect(Object.values(MANAGED_FILE_CONTRACTS).map((contract) => contract.name)).not.toContain(USER_PROFILE_CONTRACT.name);
    expect(DAILY_LOG_CONTRACT.name).not.toBe(USER_PROFILE_CONTRACT.name);
  });
});

describe("주입 여부 — 지시 파일 범위의 원본 (PM-25, T-084 D2)", () => {
  it("PM-25 FC-1 모든 계약에 injected 가 boolean 으로 있고, 주입되는 계약은 일곱이다", () => {
    const all = [...Object.values(MANAGED_FILE_CONTRACTS), DAILY_LOG_CONTRACT, DAILY_SUMMARY_CONTRACT, USER_PROFILE_CONTRACT];
    for (const contract of all) expect(typeof contract.injected, contract.name).toBe("boolean");
    expect(all.filter((contract) => contract.injected).map((contract) => contract.name).sort()).toEqual(
      ["PROJECT.md", "STRUCTURE.md", "USER.md", "memory.md", "memory/logs/<date>.md", "memory/summary/<date>.md", "todo.md"].sort(),
    );
  });

  it("PM-25 FC-2 INJECTED_FILE_NAMES 는 injected 인 관리 파일과 같다", () => {
    expect(INJECTED_FILE_NAMES).toEqual(MANAGED_FILE_NAMES.filter((name) => MANAGED_FILE_CONTRACTS[name].injected));
    // 타입 수준: 관리 파일이 아닌 이름은 InjectedFileName 이 아니다(`pnpm typecheck:test`).
    // @ts-expect-error — "NOTES.md" 는 주입되는 파일이 아니다
    const notInjected: InjectedFileName = "NOTES.md";
    expect(notInjected).toBe("NOTES.md");
    // 사용자 프로필은 공용 구역 파일이라 프로젝트 폴더에서 읽는 주입 이름이 아니다.
    // @ts-expect-error — "USER.md" 는 프로젝트 폴더 관리 파일이 아니다
    const profile: InjectedFileName = "USER.md";
    expect(profile).toBe("USER.md");
  });
});

describe("구조 점검의 보관 폴더와 상수 (명세 WM-04, run 20261014_project-structure-review §5 C1)", () => {
  it("C1 뼈대 목록은 이전 목록에 archive 폴더 한 줄이 더해진 것이다", async () => {
    const contracts = await import("../../../src/core/projects/file-contracts.js");
    // T-1424: the list is taken from the template version table, version by version, so STRUCTURE.md (version 2) comes last.
    expect(contracts.RESERVED_ENTRIES).toEqual([
      { name: "PROJECT.md", kind: "file" },
      { name: "todo.md", kind: "file" },
      { name: "memory.md", kind: "file" },
      { name: "memory", kind: "dir" },
      { name: "skills", kind: "dir" },
      { name: "archive", kind: "dir", movableContents: true },
      { name: "STRUCTURE.md", kind: "file" },
    ]);
    expect(contracts.STRUCTURE_ARCHIVE_DIR).toBe("archive");
    expect(contracts.isReservedEntryName("archive")).toBe(true);
    expect(contracts.isReservedEntryName("archive.zip")).toBe(false);
  });

  it("C1 구조 점검의 상수 — 90일, 5,000개 (30건·80자는 contracts/projects/structure-review 가 지킨다)", async () => {
    const contracts = await import("../../../src/core/projects/file-contracts.js");
    expect(contracts.STRUCTURE_REVIEW_STALE_DAYS).toBe(90);
    expect(contracts.STRUCTURE_REVIEW_MAX_ENTRIES).toBe(5000);
  });
});

describe("일일 요약 계약 — 관리 파일·지시층에 섞이지 않는다 (일일 요약 D10)", () => {
  it("DAILY_SUMMARY_CONTRACT 는 주입된다", () => {
    expect(DAILY_SUMMARY_CONTRACT.name).toBe("memory/summary/<date>.md");
    expect(DAILY_SUMMARY_CONTRACT.injected).toBe(true);
  });

  it("일일 로그 계약의 경로는 memory/logs/ 다", () => {
    expect(DAILY_LOG_CONTRACT.name).toBe("memory/logs/<date>.md");
  });

  it("관리 파일 표·주입 이름 목록에 memory 경로가 없다", () => {
    expect(Object.keys(MANAGED_FILE_CONTRACTS).filter((name) => name.startsWith("memory/"))).toEqual([]);
    expect(INJECTED_FILE_NAMES.filter((name: string) => name.startsWith("memory/"))).toEqual([]);
  });
});
