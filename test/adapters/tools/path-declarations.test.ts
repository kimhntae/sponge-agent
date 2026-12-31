/**
 * test/adapters/tools/path-declarations.test.ts
 *
 * `declarePathsFor`의 세 갈래 계약 (2026-09-20).
 *
 * 조립된 도구 집합과의 **완전성 대조**는 여기가 아니라
 * `test/app/security/policy-reachability.test.ts`의 Test F에 있다 — 그쪽에 정규 조립을
 * 만드는 `canonicalToolNames()`가 이미 있고, 목록을 두 곳에 적으면 갈린다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../helpers/test-tool-registry.js";
import {
  checkedDeclarers,
  declarePathsFor,
  isPathExemptToolName,
  pathsToJudge,
  PATH_DECLARING_TOOL_NAMES,
  PATH_EXEMPT_TOOL_NAMES,
} from "../../../src/adapters/tools/path-declarations.js";
import { TOOL_CATALOG } from "../../../src/adapters/tools/catalog.js";
import { declareGlobPaths } from "../../../src/adapters/tools/fs/glob-tool.js";
import { declareGrepPaths } from "../../../src/adapters/tools/fs/grep-tool.js";
import { declareReadFilePaths } from "../../../src/adapters/tools/fs/read-file-tool.js";
import { declareWriteFilePaths } from "../../../src/adapters/tools/fs/write-file-tool.js";
import { declareEditFilePaths } from "../../../src/adapters/tools/fs/edit-file-tool.js";
import { declareDeleteFilePaths } from "../../../src/adapters/tools/fs/delete-file-tool.js";
import { createMoveFileTool, declareMoveFilePaths } from "../../../src/adapters/tools/fs/move-file-tool.js";
import { toAbsolute } from "../../../src/adapters/tools/fs/shared.js";
import { NAMES_NO_PATH, declareReceivedFilePaths } from "../../../src/adapters/tools/sessions/received-file-tool.js";
import { declareSkillDraftPaths } from "../../../src/adapters/tools/skills/declare-skill-paths.js";

const WD = "/tmp";

describe("T4 — 반환값 세 갈래", () => {
  it("등록된 면제 도구 → undefined (경로 판정 대상 아님)", () => {
    expect(declarePathsFor("bash", { command: "ls" }, { workingDir: WD })).toBeUndefined();
    expect(declarePathsFor("web_search", { query: "x" }, { workingDir: WD })).toBeUndefined();
  });

  it("경로 도구인데 입력이 스키마 미충족 → [] (fail-closed)", () => {
    expect(declarePathsFor("read_file", {}, { workingDir: WD })).toEqual([]);
  });

  it("어느 목록에도 없는 이름 → [] (fail-closed). 모르는 것을 안전하다고 읽지 않는다", () => {
    expect(declarePathsFor("mcp__search__query", { q: "x" }, { workingDir: WD })).toEqual([]);
  });

  it("미등록 이름은 신고된다 — 거부만 하고 침묵하면 원인을 찾을 수 없다", () => {
    const onUnregisteredTool = vi.fn();
    declarePathsFor("mcp__search__query", {}, { workingDir: WD, onUnregisteredTool });
    expect(onUnregisteredTool).toHaveBeenCalledWith("mcp__search__query");
  });

  it("신고 창구가 없어도 판정은 같다 — 관측이 빠졌다고 보안 결정이 달라지지 않는다", () => {
    expect(declarePathsFor("unknown_tool", {}, { workingDir: WD })).toEqual([]);
  });
});

describe("T4 — 두 목록의 불변식", () => {
  it("PD-60 project_distill은 경로 면제 목록에 있다 (경로를 인자로 받지 않는 도구)", () => {
    expect(isPathExemptToolName("project_distill")).toBe(true);
  });

  it("교집합이 비어 있다", () => {
    const both = PATH_DECLARING_TOOL_NAMES.filter((n) => isPathExemptToolName(n));
    expect(both).toEqual([]);
  });

  it("면제 목록이 비어 있지 않다 (목록이 통째로 날아가면 전 도구가 거부된다)", () => {
    expect(PATH_EXEMPT_TOOL_NAMES.length).toBeGreaterThan(0);
  });
});

describe("T4 — 기준은 호출부가 준다", () => {
  it("같은 상대경로도 기준이 다르면 다른 절대경로로 신고된다", () => {
    const a = declarePathsFor("read_file", { path: "x.txt" }, { workingDir: "/tmp" });
    const b = declarePathsFor("read_file", { path: "x.txt" }, { workingDir: "/var" });
    expect(a).not.toEqual(b);
  });
});

/** `user_profile_update` 는 경로를 받지 않는다 — 대상이 코드에 고정돼 있다 (명세 PM-20, UP-92). */
describe("user_profile_update — 경로 없는 도구", () => {
  it("UP-92 경로 없는 도구 목록에만 있고, 경로 판정 대상이 아니다", () => {
    expect(PATH_EXEMPT_TOOL_NAMES).toContain("user_profile_update");
    expect(PATH_DECLARING_TOOL_NAMES).not.toContain("user_profile_update");
    expect(isPathExemptToolName("user_profile_update")).toBe(true);
    expect(declarePathsFor("user_profile_update", { slot: "name", value: "태" }, { workingDir: WD })).toBeUndefined();
    // 입력에 경로처럼 보이는 값이 있어도 경로로 읽지 않는다.
    expect(declarePathsFor("user_profile_update", { slot: "name", value: "/etc/passwd" }, { workingDir: WD })).toBeUndefined();
  });
});

/**
 * T-554 C16 — 이름 목록이 `as const` 배열 하나가 되고 선언자 맵이 모듈 상수가 된 뒤에도
 * 경로 선언 대상 도구 집합과 각 도구의 선언은 그대로다 (보안 경계).
 */
describe("T14 — 경로 선언 도구 집합과 선언 불변", () => {
  const SKILLS = "/tmp/sponge-t554-skills";
  const OPTS = { workingDir: WD, projectSkillsDir: SKILLS };
  const skillDraft = { name: "my-skill", description: "d", body: "b" };
  /** 이름마다 선언이 나오는 입력과, 이 run 전 맵이 그 이름에 묶던 선언자(같은 기준으로 만든 것). */
  const CASES: Record<string, { input: unknown; declarer: (input: unknown) => readonly unknown[] }> = {
    glob: { input: { pattern: "*.ts", path: "src" }, declarer: declareGlobPaths(WD) },
    grep: { input: { pattern: "x", path: "src" }, declarer: declareGrepPaths(WD) },
    read_file: { input: { path: "a.txt" }, declarer: declareReadFilePaths(WD) },
    write_file: { input: { path: "a.txt", content: "c" }, declarer: declareWriteFilePaths(WD) },
    edit_file: { input: { path: "a.txt", old_string: "a", new_string: "b" }, declarer: declareEditFilePaths(WD) },
    delete_file: { input: { path: "a.txt" }, declarer: declareDeleteFilePaths(WD) },
    move_file: { input: { from: "a.txt", to: "d/b.txt" }, declarer: declareMoveFilePaths(WD) },
    received_file: { input: { id: "x", copy_to: "d/a.zip" }, declarer: (input) => [declareReceivedFilePaths(WD)(input)].flat() },
    skill_create: { input: skillDraft, declarer: declareSkillDraftPaths(SKILLS) },
    skill_update: { input: skillDraft, declarer: declareSkillDraftPaths(SKILLS) },
  };

  it("T14 이름 집합은 기존 8개에 move_file(T-1771)·received_file(T-2409)을 더한 것과 정확히 같다 (MD-3)", () => {
    expect(PATH_DECLARING_TOOL_NAMES).toHaveLength(10);
    expect([...PATH_DECLARING_TOOL_NAMES].sort()).toEqual(
      ["delete_file", "edit_file", "glob", "grep", "move_file", "read_file", "received_file", "skill_create", "skill_update", "write_file"],
    );
  });

  it.each(Object.keys(CASES))("T14 %s 는 이 run 전과 같은 선언을 돌려준다", (name) => {
    const { input, declarer } = CASES[name]!;
    const declared = declarePathsFor(name, input, OPTS);
    expect(declared).toEqual(declarer(input));
    expect(declared?.length).toBeGreaterThan(0);
  });

  it("T14 같은 opts 로 두 번 불러도 결과가 같다 — 모듈 상태 없음", () => {
    for (const [name, { input }] of Object.entries(CASES)) {
      expect(declarePathsFor(name, input, OPTS), name).toEqual(declarePathsFor(name, input, OPTS));
    }
  });

  it("T14 프로토타입 이름(constructor·toString)은 경로 도구가 아니다 — 미등록으로 거부", () => {
    expect(declarePathsFor("constructor", {}, { workingDir: WD })).toEqual([]);
    expect(declarePathsFor("toString", {}, { workingDir: WD })).toEqual([]);
  });
});

describe("move_file 의 경로 선언 (T-1771)", () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync.native(makeTempDir("sponge-move-declare-"));
  });
  afterEach(() => cleanupDir(root));

  it("MD-1 from 읽기·from 삭제(moved)·to 쓰기(movedFile, content 없음) 셋이고, 다른 도구는 그 표시를 내지 않는다", () => {
    const declared = declarePathsFor("move_file", { from: "archive/a.md", to: "docs/a.md" }, { workingDir: root }) ?? [];
    const from = path.join(root, "archive/a.md");
    const to = path.join(root, "docs/a.md");
    expect(declared).toHaveLength(3);
    expect(declared).toEqual(
      expect.arrayContaining([
        { path: from, mode: "read", asWritten: from },
        { path: from, mode: "delete", moved: true, asWritten: from },
        { path: to, mode: "write", movedFile: true, asWritten: to },
      ]),
    );
    expect(declared.some((access) => "content" in access)).toBe(false);

    const others: Record<string, unknown> = {
      glob: { pattern: "*.ts" },
      grep: { pattern: "x" },
      read_file: { path: "a" },
      write_file: { path: "a", content: "c" },
      edit_file: { path: "a", old_string: "a", new_string: "b" },
      delete_file: { path: "a" },
      received_file: { id: "x", copy_to: "d/a.zip" },
      skill_create: { name: "s", description: "d", body: "b" },
      skill_update: { name: "s", description: "d", body: "b" },
    };
    expect([...Object.keys(others), "move_file"].sort()).toEqual([...PATH_DECLARING_TOOL_NAMES].sort());
    for (const [name, input] of Object.entries(others)) {
      const accesses = declarePathsFor(name, input, { workingDir: root, projectSkillsDir: path.join(root, "skills") }) ?? [];
      expect(accesses.length, name).toBeGreaterThan(0);
      for (const access of accesses) {
        expect("moved" in access, name).toBe(false);
        // 받은 파일을 꺼내는 것도 검사하지 않은 내용의 쓰기다 (T-2409).
        expect("movedFile" in access, name).toBe(name === "received_file");
      }
    }
  });

  it.each([{ from: "a" }, { to: "b" }, { from: "", to: "b" }, { from: "a", to: "" }, { from: "a", to: "b", extra: 1 }])(
    "MD-2 %o 는 빈 선언(닫힌 쪽)이고 실행도 거부된다",
    async (input) => {
      expect(declarePathsFor("move_file", input, { workingDir: root })).toEqual([]);
      await expect(
        toolRegistryForTest([createMoveFileTool(root)]).executeTool("move_file", input),
      ).rejects.toThrow(/invalid input/);
    },
  );

  it("MD-4 부모가 심링크면 선언한 실경로에서 실제로 옮겨진다", async () => {
    fs.mkdirSync(path.join(root, "real-from"));
    fs.mkdirSync(path.join(root, "real-to"));
    fs.symlinkSync("real-from", path.join(root, "l-from"));
    fs.symlinkSync("real-to", path.join(root, "l-to"));
    fs.writeFileSync(path.join(root, "real-from/a"), "x");
    const input = { from: "l-from/a", to: "l-to/b" };
    const declared = declarePathsFor("move_file", input, { workingDir: root }) ?? [];
    expect(declared.map((access) => access.path)).toEqual([
      path.join(root, "real-from/a"),
      path.join(root, "real-from/a"),
      path.join(root, "real-to/b"),
    ]);
    await toolRegistryForTest([createMoveFileTool(root)]).executeTool("move_file", input);
    expect(fs.readdirSync(path.join(root, "real-from"))).toEqual([]);
    expect(fs.readFileSync(path.join(root, "real-to/b"), "utf8")).toBe("x");
  });

  it("MD-4 목적지가 대상이 있는 심링크면 그 대상을 선언하고, 실행은 아무것도 바꾸지 않는다", async () => {
    fs.writeFileSync(path.join(root, "a"), "x");
    fs.writeFileSync(path.join(root, "target"), "t");
    fs.symlinkSync("target", path.join(root, "link"));
    const input = { from: "a", to: "link" };
    const declared = declarePathsFor("move_file", input, { workingDir: root }) ?? [];
    expect(declared.find((access) => access.mode === "write")?.path).toBe(path.join(root, "target"));
    await expect(
      toolRegistryForTest([createMoveFileTool(root)]).executeTool("move_file", input),
    ).rejects.toThrow("already exists");
    expect(fs.readFileSync(path.join(root, "a"), "utf8")).toBe("x");
    expect(fs.readFileSync(path.join(root, "target"), "utf8")).toBe("t");
    expect(fs.readlinkSync(path.join(root, "link"))).toBe("target");
  });
});

/** T-1826 — the path-declaring names come from the catalog fact, and the declarer table is checked against them. */
describe("T-1826 PD 경로 선언 이름은 카탈로그에서, declarer 표는 기동 검사", () => {
  it("T-1826 PD-1 PATH_DECLARING_TOOL_NAMES 는 카탈로그 declaresPaths 참 집합 = 기존 아홉", () => {
    const fromCatalog = TOOL_CATALOG.filter((entry) => entry.security.declaresPaths).map((entry) => entry.name);
    expect([...PATH_DECLARING_TOOL_NAMES].sort()).toEqual(fromCatalog.sort());
    expect([...PATH_DECLARING_TOOL_NAMES].sort()).toEqual(
      ["delete_file", "edit_file", "glob", "grep", "move_file", "read_file", "received_file", "skill_create", "skill_update", "write_file"],
    );
  });

  it("T-1826 PD-2 선언 도구에 declarer 가 빠지면 그 이름을 담아 던진다", () => {
    expect(() => checkedDeclarers(["glob", "grep"], { glob: 1 })).toThrow(/grep/);
  });

  it("T-1826 PD-3 선언하지 않는 도구의 declarer 가 남으면 그 이름을 담아 던진다", () => {
    expect(() => checkedDeclarers(["glob"], { glob: 1, web_fetch: 2 })).toThrow(/web_fetch/);
    expect(checkedDeclarers(["glob"], { glob: 1 })).toEqual({ glob: 1 });
  });
});

describe("received_file 의 경로 선언 (T-2409)", () => {
  const ID = "2026-12-28-0123456789abcdef";
  const declare = (input: unknown, workingDir = WD) => declarePathsFor("received_file", input, { workingDir });

  it("PD1 목록과 읽기는 경로가 없다 — 판정 대상이 아니다", () => {
    for (const input of [{}, { id: ID }, { id: ID, pages: "1-3" }]) expect(declare(input)).toBeUndefined();
  });

  it("PD2 꺼내기는 그 세션 기준의 쓰기 하나이고, 부모가 링크여도 실행이 쓰는 경로와 같다", () => {
    const root = fs.realpathSync.native(makeTempDir("sponge-received-declare-"));
    try {
      const at = path.join(root, "work/a.zip");
      expect(declare({ id: ID, copy_to: "work/a.zip" }, root)).toEqual([{ path: at, mode: "write", movedFile: true, asWritten: at }]);
      expect(declare({ id: ID, copy_to: "work/a.zip", pages: "2", offset: 1, limit: 1, text_only: true }, root)).toEqual(declare({ id: ID, copy_to: "work/a.zip" }, root));
      fs.mkdirSync(path.join(root, "real"));
      fs.symlinkSync(path.join(root, "real"), path.join(root, "link"));
      expect(declare({ id: ID, copy_to: "link/a.zip" }, root)).toEqual([
        { path: toAbsolute(root, "link/a.zip"), mode: "write", movedFile: true, asWritten: path.join(root, "link/a.zip") },
      ]);
    } finally {
      cleanupDir(root);
    }
  });

  it("PD3 읽을 수 없는 입력은 면제가 아니라 거부다", () => {
    for (const copy_to of ["", " ", null, 3, ["a"]]) expect(declare({ id: ID, copy_to }), JSON.stringify(copy_to)).toEqual([]);
    expect(declare({ id: ID, copyTo: "a" })).toEqual([]);
  });

  it("PD4 빠뜨린 선언은 거부이고, 이름 붙인 값만 면제한다", () => {
    expect(pathsToJudge(undefined)).toEqual([]);
    expect(pathsToJudge([])).toEqual([]);
    expect(pathsToJudge(NAMES_NO_PATH)).toBeUndefined();
  });

  it("PD5 다른 경로 도구는 입력이 비어도 면제되지 않는다", () => {
    const others = PATH_DECLARING_TOOL_NAMES.filter((name) => name !== "received_file");
    expect(others).toHaveLength(9);
    for (const name of others) expect(declarePathsFor(name, {}, { workingDir: WD, projectSkillsDir: "/tmp/s" }), name).not.toBeUndefined();
  });
});
