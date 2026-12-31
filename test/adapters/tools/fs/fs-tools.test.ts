import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import type { Tool, ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { createGlobTool } from "../../../../src/adapters/tools/fs/glob-tool.js";
import { createGrepTool } from "../../../../src/adapters/tools/fs/grep-tool.js";
import { createReadFileTool } from "../../../../src/adapters/tools/fs/read-file-tool.js";
import { createWriteFileTool } from "../../../../src/adapters/tools/fs/write-file-tool.js";
import { createEditFileTool } from "../../../../src/adapters/tools/fs/edit-file-tool.js";
import { createDeleteFileTool } from "../../../../src/adapters/tools/fs/delete-file-tool.js";
import { createFsTools } from "../../../../src/adapters/tools/fs/index.js";
import { declarePathsFor } from "../../../../src/adapters/tools/path-declarations.js";
import { PathBoundaryPolicy } from "../../../../src/app/security/policies/path-boundary-policy.js";
import { lexicalPath, toAbsolute, toDeletionTarget } from "../../../../src/adapters/tools/fs/shared.js";
import { buildDefaultDenyReadPaths } from "../../../../src/core/security/sandbox-defaults.js";
import { isReadDenied } from "../../../../src/core/security/path-boundary.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";
import { testPathBoundary } from "../../../helpers/path-boundary.js";
import { startCpuTimer } from "../../../helpers/cpu-time.js";

let root: string;
const signal = new AbortController().signal;

beforeAll(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sponge-fs-tools-"));
  await fs.promises.mkdir(path.join(root, "src", "nested"), { recursive: true });
  await fs.promises.mkdir(path.join(root, "node_modules"), { recursive: true });
  await fs.promises.writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\nconst needle = 2;\n");
  await fs.promises.writeFile(path.join(root, "src", "nested", "b.ts"), "// needle here\n");
  await fs.promises.writeFile(path.join(root, "src", "c.md"), "# doc\n");
  await fs.promises.writeFile(path.join(root, "node_modules", "skip.ts"), "needle\n");
  const lines = Array.from({ length: 30 }, (_, i) => `line ${String(i + 1)}`).join("\n");
  await fs.promises.writeFile(path.join(root, "many.txt"), lines);
});

afterAll(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe("glob", () => {
  it("패턴에 맞는 파일의 절대경로를 반환한다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGlobTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    const out = (await registry.executeTool("glob", { pattern: "**/*.ts" }, signal)) as string;
    expect(out).toContain(path.join(root, "src", "a.ts"));
    expect(out).toContain(path.join(root, "src", "nested", "b.ts"));
    expect(out).not.toContain("c.md");
  });

  it("node_modules 등 잡음 디렉토리는 순회하지 않는다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGlobTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    const out = (await registry.executeTool("glob", { pattern: "**/*.ts" }, signal)) as string;
    expect(out).not.toContain("node_modules");
  });

  it("매칭이 없으면 그 사실을 알린다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGlobTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    const out = await registry.executeTool("glob", { pattern: "**/*.nope" }, signal);
    expect(out).toBe("No files matched.");
  });

  it("스키마를 만족하지 않는 입력은 예외를 던진다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGlobTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    await expect(registry.executeTool("glob", {}, signal)).rejects.toThrow(/invalid input/);
  });
});

describe("grep", () => {
  it("정규식에 맞는 줄을 path:line 형식으로 반환한다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    const out = (await registry.executeTool("grep", { pattern: "needle" }, signal)) as string;
    expect(out).toContain("a.ts:2:");
    expect(out).toContain("b.ts:1:");
  });

  it("glob으로 검색 대상을 좁힌다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    const out = (await registry.executeTool(
      "grep",
      { pattern: "needle", glob: "src/nested/**" },
      signal,
    )) as string;
    expect(out).toContain("b.ts");
    expect(out).not.toContain("a.ts");
  });

  it("매칭이 없으면 그 사실을 알린다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    expect(await registry.executeTool("grep", { pattern: "zzz-none" }, signal)).toBe(
      "No matches found.",
    );
  });

  it("잘못된 정규식은 조용히 넘기지 않고 알린다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    await expect(registry.executeTool("grep", { pattern: "([" }, signal)).rejects.toThrow(
      /invalid regular expression/,
    );
  });
});

describe("read_file", () => {
  it("줄 번호를 붙여 내용을 반환한다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createReadFileTool(root)]);
    const out = (await registry.executeTool("read_file", { path: "src/c.md" }, signal)) as string;
    expect(out).toContain("1\t# doc");
  });

  it("offset/limit으로 줄 범위를 제한한다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createReadFileTool(root)]);
    const out = (await registry.executeTool(
      "read_file",
      { path: "many.txt", offset: 5, limit: 3 },
      signal,
    )) as string;
    expect(out).toContain("5\tline 5");
    expect(out).toContain("7\tline 7");
    expect(out).not.toContain("line 8");
    expect(out).toContain("more lines");
  });

  it("범위 밖 offset은 빈 범위임을 알린다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createReadFileTool(root)]);
    const out = await registry.executeTool("read_file", { path: "many.txt", offset: 999 }, signal);
    expect(out).toBe("[no lines in the requested range]");
  });

  it("읽을 수 없는 파일은 예외를 던진다 (조용히 빈 결과를 주지 않는다)", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createReadFileTool(root)]);
    await expect(
      registry.executeTool("read_file", { path: "missing.txt" }, signal),
    ).rejects.toThrow(/cannot read file/);
  });
});

/** 바이트로 읽게 바뀌어도 글 파일의 결과는 그대로다 (T-2396). */
describe("read_file 의 글 파일", () => {
  const readBytes = async (bytes: Buffer): Promise<unknown> => {
    await fs.promises.writeFile(path.join(root, "bytes.txt"), bytes);
    return createReadFileTool(root).execute({ path: "bytes.txt" }, signal);
  };

  it.each([
    ["RT1 BOM 을 지우지 않는다", Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a, 0x62]), "1\t\ufeffa\n2\tb"],
    ["RT2 깨진 UTF-8 은 대체 글자로 보인다", Buffer.from([0x61, 0xff, 0x62]), "1\ta\ufffdb"],
    ["RT3 한글·이모지·CRLF", Buffer.from("가나\r\n🧽 스폰지\n끝"), "1\t가나\r\n2\t🧽 스폰지\n3\t끝"],
  ])("%s", async (_name, bytes, expected) => {
    expect(await readBytes(bytes)).toBe(expected);
  });

  it("RT4 NUL 은 바이트가 아니라 앞 4096자에서 찾는다", async () => {
    expect(await readBytes(Buffer.from(`${"가".repeat(4095)}\0`))).toBe(MODEL_COPY.results.readFile.binaryUnknown);
    expect(await readBytes(Buffer.from(`${"가".repeat(4096)}\0`))).toMatch(/^1\t가/);
  });
});

describe("read_file·grep 출력과 줄머리 없는 결과 (T-2055)", () => {
  /** 통로로 받은 결과와 돌려준 결과. */
  const run = async (tool: Tool, input: unknown) => {
    const reported: unknown[] = [];
    const returned = await tool.execute(input, signal, { onUnmarkedResult: (result) => reported.push(result) });
    return { returned, reported, plain: await tool.execute(input, signal) };
  };
  const at = (...parts: string[]): string => path.join(fs.realpathSync.native(root), ...parts); // grep 은 실제 경로를 보여 준다

  it.each([
    ["전체", "src/a.ts", {}, "1\texport const a = 1;\n2\tconst needle = 2;\n3\t"],
    ["범위", "many.txt", { offset: 5, limit: 3 }, "5\tline 5\n6\tline 6\n7\tline 7\n… 23 more lines"],
    ["범위 밖", "many.txt", { offset: 999 }, "[no lines in the requested range]"],
  ])("LP-07 read_file %s 출력은 그대로다", async (_name, file, range, expected) => {
    expect(await createReadFileTool(root).execute({ path: file, ...range }, signal)).toBe(expected);
  });

  it("LP-07 grep 출력은 그대로다", async () => {
    const out = await createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) }).execute({ pattern: "needle" }, signal);
    const lines = [`${at("src", "a.ts")}:2: const needle = 2;`, `${at("src", "nested", "b.ts")}:1: // needle here`];
    expect((out as string).split("\n").sort()).toEqual(lines.sort());
    expect(await createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) }).execute({ pattern: "zzz-none" }, signal)).toBe("No matches found.");
  });

  it("LP-08·09 통로가 있어도 없어도 돌려주는 글이 같고, 알린 결과는 보여 준 줄에서 번호만 뺀 것이다", async () => {
    const part = await run(createReadFileTool(root), { path: "many.txt", offset: 5, limit: 3 });
    expect(part.returned).toBe(part.plain);
    expect(part.reported).toEqual(["line 5\nline 6\nline 7\n… 23 more lines"]);
    const found = await run(createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) }), { pattern: "needle" });
    expect(found.returned).toBe(found.plain);
    expect(found.reported).toHaveLength(1);
  });

  it("LP-11·12·15 sponge 가 붙인 머리만 빠진다 — 원문의 비슷한 머리는 남고, 맞지 않는 줄은 없고, 파일 이름 조각도 없다", async () => {
    const dir = at("marks");
    await fs.promises.mkdir(dir, { recursive: true });
    const name = "x:1: y.txt";
    const content = "12\t글 hit\n다른 줄\na:3: 글 hit";
    await fs.promises.writeFile(path.join(dir, name), content);
    expect((await run(createReadFileTool(dir), { path: name })).reported).toEqual([content]);
    const found = await run(createGrepTool({ workingDir: dir, getBoundary: () => testPathBoundary(dir) }), { pattern: "hit" });
    expect(found.reported).toEqual(["12\t글 hit\na:3: 글 hit"]);
    expect((found.returned as string).split("\n")).toEqual([
      `${path.join(dir, name)}:1: 12\t글 hit`,
      `${path.join(dir, name)}:3: a:3: 글 hit`,
    ]);
  });
});

describe("write_file", () => {
  it("파일을 쓰고 부모 디렉토리를 만든다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createWriteFileTool(root)]);
    const out = (await registry.executeTool(
      "write_file",
      { path: "deep/nested/new.txt", content: "hello" },
      signal,
    )) as string;
    expect(out).toContain("bytes");
    expect(await fs.promises.readFile(path.join(root, "deep", "nested", "new.txt"), "utf-8")).toBe(
      "hello",
    );
  });

  it("기존 파일을 통째로 덮어쓴다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createWriteFileTool(root)]);
    const target = path.join(root, "overwrite.txt");
    await fs.promises.writeFile(target, "old content here");
    await registry.executeTool("write_file", { path: "overwrite.txt", content: "new" }, signal);
    expect(await fs.promises.readFile(target, "utf-8")).toBe("new");
  });

  it("결과에 내용을 되돌려주지 않는다 (토큰 낭비 방지)", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createWriteFileTool(root)]);
    const out = (await registry.executeTool(
      "write_file",
      { path: "echo.txt", content: "SECRET-PAYLOAD" },
      signal,
    )) as string;
    expect(out).not.toContain("SECRET-PAYLOAD");
  });
});

describe("edit_file — 정확 일치 치환", () => {
  async function seed(name: string, content: string): Promise<string> {
    const target = path.join(root, name);
    await fs.promises.writeFile(target, content);
    return target;
  }

  it("유일한 매칭을 치환한다", async () => {
    const target = await seed("edit-ok.txt", "alpha\nbeta\ngamma\n");
    const registry: ToolRegistry = toolRegistryForTest([createEditFileTool(root)]);
    await registry.executeTool(
      "edit_file",
      { path: "edit-ok.txt", old_string: "beta", new_string: "BETA" },
      signal,
    );
    expect(await fs.promises.readFile(target, "utf-8")).toBe("alpha\nBETA\ngamma\n");
  });

  /** 원자성 — "에러가 났다"만 보면 부분 쓰기를 놓친다. 파일이 그대로인지 확인한다. */
  it("매칭 0건 → 에러 + 파일 무변경", async () => {
    const original = "alpha\nbeta\n";
    const target = await seed("edit-miss.txt", original);
    const registry: ToolRegistry = toolRegistryForTest([createEditFileTool(root)]);
    await expect(
      registry.executeTool(
        "edit_file",
        { path: "edit-miss.txt", old_string: "zzz", new_string: "x" },
        signal,
      ),
    ).rejects.toThrow(/not found/);
    expect(await fs.promises.readFile(target, "utf-8")).toBe(original);
  });

  it("매칭 복수건 + replace_all 없음 → 에러 + 파일 무변경", async () => {
    const original = "dup\nmiddle\ndup\n";
    const target = await seed("edit-dup.txt", original);
    const registry: ToolRegistry = toolRegistryForTest([createEditFileTool(root)]);
    await expect(
      registry.executeTool(
        "edit_file",
        { path: "edit-dup.txt", old_string: "dup", new_string: "X" },
        signal,
      ),
    ).rejects.toThrow(/appears 2 times/);
    expect(await fs.promises.readFile(target, "utf-8")).toBe(original);
  });

  it("매칭 복수건 + replace_all: true → 전부 치환", async () => {
    const target = await seed("edit-all.txt", "dup\nmiddle\ndup\n");
    const registry: ToolRegistry = toolRegistryForTest([createEditFileTool(root)]);
    await registry.executeTool(
      "edit_file",
      { path: "edit-all.txt", old_string: "dup", new_string: "X", replace_all: true },
      signal,
    );
    expect(await fs.promises.readFile(target, "utf-8")).toBe("X\nmiddle\nX\n");
  });

  it("old_string과 new_string이 같으면 에러", async () => {
    await seed("edit-same.txt", "a\n");
    const registry: ToolRegistry = toolRegistryForTest([createEditFileTool(root)]);
    await expect(
      registry.executeTool(
        "edit_file",
        { path: "edit-same.txt", old_string: "a", new_string: "a" },
        signal,
      ),
    ).rejects.toThrow(/identical/);
  });

  it("없는 파일은 에러", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createEditFileTool(root)]);
    await expect(
      registry.executeTool(
        "edit_file",
        { path: "nope.txt", old_string: "a", new_string: "b" },
        signal,
      ),
    ).rejects.toThrow(/cannot read file/);
  });
});

describe("createFsToolRegistry", () => {
  it("일곱 도구를 노출한다", async () => {
    const tools = await toolRegistryForTest(createFsTools({ workingDir: root, getBoundary: () => testPathBoundary(root) })).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "delete_file",
      "edit_file",
      "glob",
      "grep",
      "move_file",
      "read_file",
      "write_file",
    ]);
  });

  it("도구 정의의 inputSchema가 JSON Schema 형태다 (스키마 이중 유지 없음)", async () => {
    const tools = await toolRegistryForTest(createFsTools({ workingDir: root, getBoundary: () => testPathBoundary(root) })).listTools();
    const readFile = tools.find((t) => t.name === "read_file")!;
    expect(readFile.inputSchema["type"]).toBe("object");
    expect(Object.keys(readFile.inputSchema["properties"] as object)).toContain("path");
  });
});

describe("경로 선언", () => {
  it("read_file은 대상 파일을 읽기로 신고한다", () => {
    const declared = declarePathsFor("read_file", { path: "src/a.ts" }, { workingDir: root });
    // `asWritten` is the lexical shape (T-074) — `root` itself, not its realpath.
    expect(declared).toEqual([
      { path: path.join(fs.realpathSync(root), "src", "a.ts"), mode: "read", asWritten: path.join(root, "src", "a.ts") },
    ]);
  });

  it("glob·grep은 탐색 루트를 읽기로 신고한다", () => {
    expect(declarePathsFor("glob", { pattern: "*", path: "src" }, { workingDir: root })).toEqual([
      { path: path.join(fs.realpathSync(root), "src"), mode: "read", asWritten: path.join(root, "src") },
    ]);
    expect(declarePathsFor("grep", { pattern: "x" }, { workingDir: root })).toEqual([
      { path: fs.realpathSync(root), mode: "read", asWritten: path.resolve(root) },
    ]);
  });

  /**
   * 상대경로 해석 기준이 도구 실행과 선언에서 어긋나면 판정이 무의미해진다.
   * 둘 다 workingDir을 쓴다는 계약을 고정한다.
   */
  it("상대경로를 workingDir 기준 절대경로로 정규화한다", () => {
    const declared = declarePathsFor("read_file", { path: "./src/../src/a.ts" }, { workingDir: root });
    expect(declared?.[0]?.path).toBe(path.join(fs.realpathSync(root), "src", "a.ts"));
  });

  /**
   * `PathAccess` union이 write 선언에 content를 강제한다 — 빠뜨리면 컴파일되지
   * 않으므로 InjectionWritePolicy의 스캔이 조용히 비워질 수 없다.
   */
  it("write_file은 mode:write + 쓸 내용 전체를 신고한다", () => {
    expect(declarePathsFor("write_file", { path: "out.txt", content: "BODY" }, { workingDir: root })).toEqual([
      { path: path.join(fs.realpathSync(root), "out.txt"), mode: "write", content: "BODY", asWritten: path.join(root, "out.txt") },
    ]);
  });

  /** edit은 파일 전체가 아니라 **새로 유입되는 조각**(new_string)만 신고한다. */
  it("edit_file은 new_string만 내용으로 신고한다", () => {
    expect(
      declarePathsFor(
        "edit_file",
        { path: "out.txt", old_string: "OLD", new_string: "NEW" },
        { workingDir: root },
      ),
    ).toEqual([
      { path: path.join(fs.realpathSync(root), "out.txt"), mode: "write", content: "NEW", asWritten: path.join(root, "out.txt") },
    ]);
  });

  it("쓰기 도구도 스키마 미충족이면 빈 배열 (fail-closed)", () => {
    expect(declarePathsFor("write_file", { path: "x" }, { workingDir: root })).toEqual([]);
    expect(declarePathsFor("edit_file", { path: "x", old_string: "a" }, { workingDir: root })).toEqual([]);
  });
});

/**
 * delete_file — 되돌릴 수 없는 동작이라 매 테스트가 자기 tmpdir만 쓴다.
 * 보호 대상 판정은 `test/core/security/delete-guard.test.ts`(순수 함수)가 전수한다.
 */
describe("delete_file", () => {
  let dir: string;
  let outside: string;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sponge-delete-"));
    outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sponge-delete-outside-"));
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
    await fs.promises.rm(outside, { recursive: true, force: true });
  });

  const real = (p: string): string => fs.realpathSync(p);

  it("DF-01: 파일을 삭제하고 절대경로를 알린다", async () => {
    await fs.promises.writeFile(path.join(dir, "a.txt"), "x");
    const out = await toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", { path: "a.txt" });
    expect(out).toBe(`Deleted ${path.join(real(dir), "a.txt")}`);
    expect(fs.existsSync(path.join(dir, "a.txt"))).toBe(false);
  });

  it("DF-02: 디렉토리는 recursive 없이 지우지 않는다", async () => {
    await fs.promises.mkdir(path.join(dir, "d"));
    await expect(
      toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", { path: "d" }),
    ).rejects.toThrow(/recursive: true/);
    expect(fs.existsSync(path.join(dir, "d"))).toBe(true);
  });

  it("DF-03: recursive면 하위까지 삭제한다", async () => {
    await fs.promises.mkdir(path.join(dir, "d", "x", "y"), { recursive: true });
    await fs.promises.writeFile(path.join(dir, "d", "x", "y", "f.txt"), "x");
    const out = await toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", {
      path: "d",
      recursive: true,
    });
    expect(out).toBe(`Deleted directory ${path.join(real(dir), "d")}`);
    expect(fs.existsSync(path.join(dir, "d"))).toBe(false);
  });

  it("DF-04: 없는 경로는 명시적 오류", async () => {
    await expect(
      toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", { path: "nope" }),
    ).rejects.toThrow(/does not exist/);
  });

  it("DF-05: 스키마 위반은 실행 거부 + 선언 빈 배열 (fail-closed)", async () => {
    const registry = toolRegistryForTest([createDeleteFileTool(dir)]);
    await expect(registry.executeTool("delete_file", { path: 1 })).rejects.toThrow(/invalid input/);
    await expect(
      registry.executeTool("delete_file", { path: "a", extra: true }),
    ).rejects.toThrow(/invalid input/);
    expect(declarePathsFor("delete_file", { path: 1 }, { workingDir: dir })).toEqual([]);
  });

  it("DF-06: mode:delete로 대상 엔트리를 신고한다", () => {
    expect(declarePathsFor("delete_file", { path: "a.txt" }, { workingDir: dir })).toEqual([
      { path: path.join(real(dir), "a.txt"), mode: "delete", asWritten: path.join(dir, "a.txt") },
    ]);
  });

  it("DF-07: 재귀 삭제는 하위 심링크를 따라가지 않는다", async () => {
    const secret = path.join(outside, "secret.txt");
    await fs.promises.writeFile(secret, "keep");
    await fs.promises.mkdir(path.join(dir, "d"));
    await fs.promises.symlink(secret, path.join(dir, "d", "link"));
    await toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", { path: "d", recursive: true });
    expect(fs.existsSync(secret)).toBe(true);
  });

  /**
   * ISSUE-01 회귀: 대상까지 realpath하면 "밖에 놓인 링크 → 안의 파일"이 안쪽 경로로
   * 판정돼 통과하고, 실제로는 밖의 링크가 지워진다. 링크 엔트리 자체를 신고해야 한다.
   */
  it("DF-S1: 샌드박스 밖의 링크는 안을 가리켜도 경계 밖으로 판정된다", async () => {
    const inside = path.join(dir, "target.txt");
    await fs.promises.writeFile(inside, "x");
    const link = path.join(outside, "link");
    await fs.promises.symlink(inside, link);

    const declared = declarePathsFor("delete_file", { path: link }, { workingDir: dir });
    expect(declared).toEqual([{ path: path.join(real(outside), "link"), mode: "delete", asWritten: link }]);
    const verdict = new PathBoundaryPolicy().check({
      toolName: "delete_file",
      channelId: "t",
      channelType: "cli",
      isOwner: true,
      paths: declared!,
      sandbox: makeSandboxSpec({ writePaths: [real(dir)] }),
    });
    expect(verdict).toBe("deny");
  });

  it("DF-S2: 안의 링크를 지우면 링크만 사라지고 가리키던 파일은 남는다", async () => {
    const secret = path.join(outside, "secret.txt");
    await fs.promises.writeFile(secret, "keep");
    await fs.promises.symlink(secret, path.join(dir, "link"));
    const out = await toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", { path: "link" });
    expect(out).toBe(`Deleted ${path.join(real(dir), "link")}`);
    await expect(fs.promises.lstat(path.join(dir, "link"))).rejects.toThrow();
    expect(fs.existsSync(secret)).toBe(true);
  });

  it("DF-S3: 부모 경로의 심링크는 정규화한다", async () => {
    const alias = path.join(outside, "alias");
    await fs.promises.symlink(dir, alias);
    expect(declarePathsFor("delete_file", { path: "f.txt" }, { workingDir: alias })).toEqual([
      // The parent link is resolved for the judged path only; `asWritten` keeps the alias (T-074).
      { path: path.join(real(dir), "f.txt"), mode: "delete", asWritten: path.join(alias, "f.txt") },
    ]);
  });

  it("DF-S4: 선언 경로와 실제 삭제 경로가 같다", async () => {
    await fs.promises.writeFile(path.join(dir, "same.txt"), "x");
    const declared = declarePathsFor("delete_file", { path: "same.txt" }, { workingDir: dir });
    const out = await toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", { path: "same.txt" });
    expect(out).toBe(`Deleted ${declared![0]!.path}`);
  });

  it("OB-01: 완료 로그에 경로를 남기지 않는다", async () => {
    await fs.promises.writeFile(path.join(dir, "log.txt"), "x");
    const info = vi.fn();
    const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never;
    await toolRegistryForTest([createDeleteFileTool(dir, logger)]).executeTool("delete_file", { path: "log.txt" });
    expect(info).toHaveBeenCalledWith("tool.delete_file.completed", { recursive: false, kind: "file" });
    expect(JSON.stringify(info.mock.calls)).not.toContain(dir);
  });
});

// `~` 전개 — 선언 = 실행 (run 20260929_default-sponge-seal §5 F1~F6, 2026-09-28 F-9).
// 예전에는 `~/.sponge/x`가 `<workingDir>/~/.sponge/x`로 풀려 ENOENT였다.
describe("~ 경로 전개", () => {
  let H: string;
  let W: string;
  const real = (p: string) => fs.realpathSync(p);

  beforeEach(async () => {
    H = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sponge-home-"));
    W = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sponge-work-"));
    await fs.promises.mkdir(path.join(H, ".sponge"), { recursive: true });
    await fs.promises.writeFile(path.join(H, ".sponge", "sponge.config.json"), "{}");
    // 선언자·레지스트리는 기본값 os.homedir()를 쓴다 — POSIX에서는 HOME을 따른다.
    vi.stubEnv("HOME", H);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.promises.rm(H, { recursive: true, force: true });
    await fs.promises.rm(W, { recursive: true, force: true });
  });

  it("PM-06 toAbsolute는 ~/ 경로를 홈으로 전개한다", () => {
    const out = toAbsolute(W, "~/.sponge/sponge.config.json", H);
    expect(out).toBe(path.join(real(H), ".sponge", "sponge.config.json"));
    expect(out).not.toContain(`${path.sep}~${path.sep}`);
    expect(out.startsWith(real(W))).toBe(false);
  });

  it("PM-14 read_file 선언 경로 = ~ 전개 후 절대경로", () => {
    expect(declarePathsFor("read_file", { path: "~/.sponge/sponge.config.json" }, { workingDir: W })).toEqual([
      { path: path.join(real(H), ".sponge", "sponge.config.json"), mode: "read", asWritten: path.join(H, ".sponge", "sponge.config.json") },
    ]);
  });

  it("PM-06 PM-14 전개된 선언 경로는 봉인 판정에서 hard", () => {
    const spec = {
      denyReadPaths: buildDefaultDenyReadPaths({ homeDir: real(H), spongeDataDir: "/tmp/elsewhere" }),
      allowReadPaths: [],
    };
    for (const p of ["~/.sponge/sponge.config.json", "~/.ssh/id_rsa"]) {
      const declared = declarePathsFor("read_file", { path: p }, { workingDir: W });
      expect(isReadDenied(declared![0]!.path, spec), p).toBe(true);
    }
  });

  it("read_file 실행은 선언과 같은 파일을 연다", async () => {
    await fs.promises.writeFile(path.join(H, ".sponge", "note.txt"), "HOME-FILE");
    await fs.promises.mkdir(path.join(W, "~", ".sponge"), { recursive: true });
    await fs.promises.writeFile(path.join(W, "~", ".sponge", "note.txt"), "DECOY");
    const out = (await toolRegistryForTest([createReadFileTool(W)]).executeTool("read_file", { path: "~/.sponge/note.txt" })) as string;
    expect(out).toContain("HOME-FILE");
    expect(out).not.toContain("DECOY");
  });

  it("toDeletionTarget도 ~/ 를 같은 규칙으로 전개한다", async () => {
    await fs.promises.writeFile(path.join(H, "x"), "x");
    const expected = path.join(real(H), "x");
    expect(toDeletionTarget(W, "~/x", H)).toBe(expected);
    expect(declarePathsFor("delete_file", { path: "~/x" }, { workingDir: W })).toEqual([
      { path: expected, mode: "delete", asWritten: path.join(H, "x") },
    ]);
  });

  it("glob·grep의 ~ 경로도 전개된다", async () => {
    await fs.promises.mkdir(path.join(H, "d"));
    expect(declarePathsFor("glob", { pattern: "*", path: "~" }, { workingDir: W })).toEqual([
      { path: real(H), mode: "read", asWritten: H },
    ]);
    expect(declarePathsFor("grep", { pattern: "x", path: "~/d" }, { workingDir: W })).toEqual([
      { path: path.join(real(H), "d"), mode: "read", asWritten: path.join(H, "d") },
    ]);
  });

  it("~ 아닌 경로 해석은 바뀌지 않는다", () => {
    for (const p of ["rel/x", "a/~/b", "~foo"]) {
      expect(toAbsolute(W, p, H), p).toBe(path.resolve(real(W), p));
    }
    expect(toAbsolute(W, "/abs/none", H)).toBe("/abs/none");
  });
});

describe("GP 패턴 상한 (glob·grep)", () => {
  const bomb = "{1..9999}{1..9999}{1..9999}{1..9999}";

  it("GP-20 glob: 길이 초과 패턴은 오류 (상한 숫자 포함)", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGlobTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    await expect(registry.executeTool("glob", { pattern: "a".repeat(1025) }, signal)).rejects.toThrow(/1024/);
  });

  it("GP-21 glob: 전개 폭발 패턴은 파일 수와 무관하게 즉시 거절된다", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sponge-gp-"));
    try {
      for (let i = 0; i < 20; i++) await fs.promises.writeFile(path.join(dir, `f${String(i)}.ts`), "x");
      const registry: ToolRegistry = toolRegistryForTest([createGlobTool({ workingDir: dir, getBoundary: () => testPathBoundary(dir) })]);
      const used = startCpuTimer();
      await expect(registry.executeTool("glob", { pattern: bomb }, signal)).rejects.toThrow(/100/);
      expect(used()).toBeLessThan(500);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("GP-22 존재하지 않는 하위 경로여도 패턴 오류가 우선한다 (glob·grep)", async () => {
    const globTool: ToolRegistry = toolRegistryForTest([createGlobTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    await expect(
      globTool.executeTool("glob", { pattern: bomb, path: "no-such-dir" }, signal),
    ).rejects.toThrow(/100/);
    const grepTool: ToolRegistry = toolRegistryForTest([createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    await expect(
      grepTool.executeTool("grep", { pattern: "x", glob: bomb, path: "no-such-dir" }, signal),
    ).rejects.toThrow(/100/);
  });

  it("GP-23 glob: 정상 패턴은 수천 파일에서도 정확하고 빠르다", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sponge-gp-"));
    try {
      for (let d = 0; d < 30; d++) {
        const sub = path.join(dir, `d${String(d)}`);
        await fs.promises.mkdir(sub);
        for (let i = 0; i < 100; i++) await fs.promises.writeFile(path.join(sub, `f${String(i)}.ts`), "x");
      }
      const registry: ToolRegistry = toolRegistryForTest([createGlobTool({ workingDir: dir, getBoundary: () => testPathBoundary(dir) })]);
      const start = Date.now();
      const out = (await registry.executeTool("glob", { pattern: "**/*.{ts,tsx}", limit: 1000 }, signal)) as string;
      expect(out.split("\n").filter((l) => l.endsWith(".ts"))).toHaveLength(1000);
      expect(out).toContain("more (limit 1000)");
      expect(Date.now() - start).toBeLessThan(5000);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("GP-25 grep: glob 인자가 상한을 넘으면 파일을 읽기 전에 오류", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    await expect(
      registry.executeTool("grep", { pattern: "needle", glob: "a".repeat(1025) }, signal),
    ).rejects.toThrow(/1024/);
    await expect(
      registry.executeTool("grep", { pattern: "needle", glob: bomb }, signal),
    ).rejects.toThrow(/100/);
  });

  it("GP-26 grep: 정상 glob 필터는 변경 전과 같다", async () => {
    const registry: ToolRegistry = toolRegistryForTest([createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]);
    const out = (await registry.executeTool("grep", { pattern: "needle", glob: "**/*.{ts,tsx}" }, signal)) as string;
    expect(out).toContain("a.ts");
    expect(out).toContain("b.ts");
    const md = await registry.executeTool("grep", { pattern: "needle", glob: "**/*.md" }, signal);
    expect(md).toBe("No matches found.");
  });
});

describe("createFsToolRegistry — 항상 7종 (run 20261019_trust-tool-exposure W4)", () => {
  it("W4 읽기 3종 + 쓰기 4종을 항상 등록한다 — 신뢰별 숨김은 세션 실행기의 필터가 한다", async () => {
    const names = (await toolRegistryForTest(createFsTools({ workingDir: root, getBoundary: () => testPathBoundary(root) })).listTools()).map((t) => t.name).sort();
    expect(names).toEqual(["delete_file", "edit_file", "glob", "grep", "move_file", "read_file", "write_file"]);
  });
});

/**
 * T-074 — 거부 문구에 보일 경로(`asWritten`)는 파일시스템을 보지 않은 모양이고, 판정 경로는 그대로다
 * (design 20261021_deny-reason-path §5 C7·C7b·C8·C9).
 */
describe("lexicalPath — 거부 문구에 보일 경로 (T-074)", () => {
  let W: string;
  let H: string;
  beforeEach(async () => {
    W = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sponge-lex-w-"));
    H = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sponge-lex-h-"));
  });
  afterEach(async () => {
    await fs.promises.rm(W, { recursive: true, force: true });
    await fs.promises.rm(H, { recursive: true, force: true });
  });

  it("C7 ~ 펼침 + 작업 폴더 기준 resolve — 없는 경로도 같은 규칙", () => {
    expect(lexicalPath(W, "~/a/../b", H)).toBe(path.join(H, "b"));
    expect(lexicalPath(W, "~", H)).toBe(H);
    expect(lexicalPath(W, "sub/f", H)).toBe(path.join(W, "sub", "f"));
    expect(lexicalPath(W, "../y", H)).toBe(path.resolve(W, "../y"));
    expect(lexicalPath(W, "/abs/p/../q", H)).toBe("/abs/q");
  });

  it("C7b $HOME·${HOME} 는 파일 도구에서 펼치지 않는다 — 판정 경로(toAbsolute)와 같은 규칙", () => {
    for (const token of ["$HOME/x", "${HOME}/x"]) {
      expect(lexicalPath(W, token, H), token).toBe(path.join(W, token));
      expect(toAbsolute(W, token, H).startsWith(fs.realpathSync(W)), token).toBe(true);
    }
  });

  it("C8 링크를 따라가지 않는다 — 판정 경로만 링크 대상이다", async () => {
    const target = path.join(H, "target");
    await fs.promises.mkdir(target);
    await fs.promises.symlink(target, path.join(W, "l"));
    expect(lexicalPath(W, "l/x", H)).toBe(path.join(W, "l", "x"));
    expect(lexicalPath(W, "l/x", H)).not.toContain(target);
    expect(toAbsolute(W, "l", H)).toBe(fs.realpathSync(target));
    if (process.platform === "darwin") {
      // /tmp is a link to /private/tmp on macOS; the shown path keeps what was written.
      expect(lexicalPath(W, "/tmp/q", H)).toBe("/tmp/q");
    }
  });

  it("C9 선언자 6곳 — 판정 경로는 링크를 푼 값 그대로, asWritten 은 링크를 쓴 모양", async () => {
    const target = path.join(H, "target");
    await fs.promises.mkdir(target);
    await fs.promises.writeFile(path.join(target, "f"), "x");
    await fs.promises.symlink(target, path.join(W, "l"));
    vi.stubEnv("HOME", H);
    try {
      const real = fs.realpathSync(target);
      const shown = path.join(W, "l", "f");
      const cases = [
        ["read_file", { path: "l/f" }, path.join(real, "f")],
        ["write_file", { path: "l/f", content: "c" }, path.join(real, "f")],
        ["edit_file", { path: "l/f", old_string: "x", new_string: "y" }, path.join(real, "f")],
        ["delete_file", { path: "l/f" }, path.join(real, "f")],
      ] as const;
      for (const [tool, input, judged] of cases) {
        const [declared] = declarePathsFor(tool, input, { workingDir: W })!;
        expect(declared?.path, tool).toBe(judged);
        expect(declared?.asWritten, tool).toBe(shown);
      }
      for (const tool of ["glob", "grep"] as const) {
        const [declared] = declarePathsFor(tool, { pattern: "*", path: "l" }, { workingDir: W })!;
        expect(declared?.path, tool).toBe(real);
        expect(declared?.asWritten, tool).toBe(path.join(W, "l"));
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("전체 경로 패턴 (T-2056)", () => {
  const run = (tool: "glob" | "grep", input: object) =>
    toolRegistryForTest([createGlobTool({ workingDir: root, getBoundary: () => testPathBoundary(root) }), createGrepTool({ workingDir: root, getBoundary: () => testPathBoundary(root) })]).executeTool(tool, input, signal) as Promise<string>;
  const declared = (tool: "glob" | "grep", input: object) => declarePathsFor(tool, input, { workingDir: root });
  const refusal = (argument: string) =>
    MODEL_COPY.results.fsErrors.globAnchored.replaceAll("{{argument}}", argument);

  it("GA-30·31 전체 경로 패턴은 그 폴더를 `path` 로 준 것과 같은 결과를 낸다", async () => {
    const out = await run("glob", { pattern: `${root}/src/**` });
    expect(out).toContain(path.join("src", "nested", "b.ts"));
    expect(out).toBe(await run("glob", { pattern: "**", path: `${root}/src` }));
    expect(await run("glob", { pattern: `${root}/src/a.ts` })).toBe(path.join(fs.realpathSync(root), "src", "a.ts"));
  });

  it("GA-32 grep 의 glob 필터에 준 전체 경로도 같다", async () => {
    const out = await run("grep", { pattern: "needle", glob: `${root}/src/nested/*.ts` });
    expect(out).toContain("b.ts:1:");
    expect(out).toBe(await run("grep", { pattern: "needle", glob: "*.ts", path: `${root}/src/nested` }));
  });

  it("GA-10·11·12 선언은 `path` 로 준 선언과 같다", () => {
    const pairs: [string, string][] = [
      [`${root}/src/**`, `${root}/src`],
      ["~/x/**", "~/x"],
      [`${root}/src/../src/**`, `${root}/src`],
    ];
    for (const [pattern, folder] of pairs) {
      expect(declared("glob", { pattern }), pattern).toEqual(declared("glob", { pattern: "**", path: folder }));
      expect(declared("grep", { pattern: "x", glob: pattern }), pattern).toEqual(
        declared("grep", { pattern: "x", glob: "**", path: folder }),
      );
    }
  });

  it.each([
    ["GA-34", { pattern: "/" }],
    ["GA-35", { pattern: "/a/*/../x" }],
    ["GA-36", { pattern: "/a/b/" }],
    ["GA-37", { pattern: "/a/**", path: "src" }],
  ])("%s 나눌 수 없으면 걷지 않고 `path` 를 쓰라고 알린다", async (_id, input) => {
    await expect(run("glob", input)).rejects.toThrow(refusal("pattern"));
    await expect(run("grep", { pattern: "needle", glob: input.pattern, ...("path" in input ? { path: input.path } : {}) })).rejects.toThrow(
      refusal("glob"),
    );
    expect(declared("glob", input)).toEqual(declared("glob", { pattern: "*", ...("path" in input ? { path: input.path } : {}) }));
  });

  it("GA-38·39·40 상대 패턴과 맞는 파일이 없을 때의 결과는 그대로다", async () => {
    expect(await run("glob", { pattern: "src/**/*.ts" })).toContain("b.ts");
    expect(await run("glob", { pattern: "./src/*.ts" })).toBe("No files matched.");
    expect(await run("glob", { pattern: `${root}/src/**/*.nope` })).toBe("No files matched.");
    expect(await run("grep", { pattern: "needle", glob: `${root}/src/*.nope` })).toBe("No matches found.");
  });
});

describe("판정한 경로로 연다 (T-2423)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "sponge-judged-")));
    fs.writeFileSync(path.join(dir, "a.txt"), "needle");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const toolsOf = () => toolRegistryForTest(createFsTools({ workingDir: dir, getBoundary: () => testPathBoundary(dir) }));
  const CALLS: readonly [string, unknown][] = [
    ["write_file", { path: "a.txt", content: "x" }],
    ["edit_file", { path: "a.txt", old_string: "needle", new_string: "x" }],
    ["delete_file", { path: "a.txt" }],
    ["move_file", { from: "a.txt", to: "b.txt" }],
    ["read_file", { path: "a.txt" }],
    ["grep", { pattern: "needle" }],
    ["glob", { pattern: "*" }],
  ];

  it.each(CALLS)("JP-2 %s — 판정 없이 직접 부르면 작업 폴더 기준으로 푼다", async (name, input) => {
    await expect(toolsOf().executeTool(name, input, signal)).resolves.toEqual(expect.any(String));
  });

  it.each(CALLS)("PM-06 JP-3 %s — 판정 목록에 그 접근이 없으면 입력을 다시 풀지 않고 실패한다", async (name, input) => {
    await expect(toolsOf().executeTool(name, input, signal, { judgedPaths: [] })).rejects.toThrow("no path was judged");
    expect(fs.readdirSync(dir)).toEqual(["a.txt"]);
    expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("needle");
  });

  it("WK-1 걷는 중 하위 폴더가 링크가 되거나 사라지면 그 항목만 빠진다", async () => {
    for (const name of ["linked", "gone", "kept"]) {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, "x.txt"), "needle");
    }
    const readdir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
    let first = true;
    vi.spyOn(fs.promises, "readdir").mockImplementation((async (...args: unknown[]) => {
      const entries = await readdir(...args);
      if (first) {
        first = false;
        fs.renameSync(path.join(dir, "linked"), path.join(dir, "aside"));
        fs.symlinkSync(path.join(dir, "aside"), path.join(dir, "linked"));
        fs.rmSync(path.join(dir, "gone"), { recursive: true });
      }
      return entries;
    }) as never);
    const found = String(await toolsOf().executeTool("glob", { pattern: "**/*.txt" }, signal));
    expect(found.split("\n")).toEqual([path.join(dir, "a.txt"), path.join(dir, "kept/x.txt")]);
  });
});
