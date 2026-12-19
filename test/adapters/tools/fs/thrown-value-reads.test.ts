/**
 * T-732 — fs 도구가 던져진 값을 캐스트 없이 읽는다(`contracts/errors.ts`).
 *
 * code 가 있으면 문구는 그대로, code 가 없거나 `null`·문자열이 던져져도 TypeError 로 터지지 않고
 * `unknown error` 를 낸다. delete 의 멈춘 위치는 문자열 `path` 일 때만 붙는다.
 * fs 호출을 spy 로 실패시키므로 매 테스트 뒤 되돌린다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createReadFileTool } from "../../../../src/adapters/tools/fs/read-file-tool.js";
import { createWriteFileTool } from "../../../../src/adapters/tools/fs/write-file-tool.js";
import { createEditFileTool } from "../../../../src/adapters/tools/fs/edit-file-tool.js";
import { createDeleteFileTool } from "../../../../src/adapters/tools/fs/delete-file-tool.js";
import { createGrepTool } from "../../../../src/adapters/tools/fs/grep-tool.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";
import { testPathBoundary } from "../../../helpers/path-boundary.js";

let dir: string;

beforeEach(async () => {
  dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sponge-thrown-value-"));
  await fs.promises.writeFile(path.join(dir, "a.txt"), "hello\n");
  await fs.promises.mkdir(path.join(dir, "d"));
  await fs.promises.writeFile(path.join(dir, "d", "x.txt"), "x");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await fs.promises.rm(dir, { recursive: true, force: true });
});

const withCode = (code: string): Error => Object.assign(new Error(code), { code });

describe("read/write/edit — code 가 있으면 문구 그대로 (C2)", () => {
  it("read_file EACCES", async () => {
    vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(withCode("EACCES"));
    await expect(toolRegistryForTest([createReadFileTool(dir)]).executeTool("read_file", { path: "a.txt" })).rejects.toThrow(
      "read_file: cannot read file — EACCES",
    );
  });

  it("write_file EROFS", async () => {
    vi.spyOn(fs.promises, "writeFile").mockRejectedValueOnce(withCode("EROFS"));
    await expect(
      toolRegistryForTest([createWriteFileTool(dir)]).executeTool("write_file", { path: "b.txt", content: "y" }),
    ).rejects.toThrow("write_file: cannot write file — EROFS");
  });
});

describe("code 없는 값·null·문자열이 던져져도 unknown error (C3)", () => {
  it.each([[null], ["boom"], [new Error("no code")], [{ code: 42 }]])("read_file %o", async (thrown) => {
    vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(thrown);
    await expect(toolRegistryForTest([createReadFileTool(dir)]).executeTool("read_file", { path: "a.txt" })).rejects.toThrow(
      "read_file: cannot read file — unknown error",
    );
  });

  it("write_file null", async () => {
    vi.spyOn(fs.promises, "writeFile").mockRejectedValueOnce(null);
    await expect(
      toolRegistryForTest([createWriteFileTool(dir)]).executeTool("write_file", { path: "b.txt", content: "y" }),
    ).rejects.toThrow("write_file: cannot write file — unknown error");
  });

  it("edit_file 읽기 실패 null", async () => {
    vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(null);
    await expect(
      toolRegistryForTest([createEditFileTool(dir)]).executeTool(
        "edit_file",
        { path: "a.txt", old_string: "hello", new_string: "bye" },
      ),
    ).rejects.toThrow("edit_file: cannot read file — unknown error");
  });

  it("edit_file 쓰기 실패 문자열", async () => {
    vi.spyOn(fs.promises, "writeFile").mockRejectedValueOnce("disk gone");
    await expect(
      toolRegistryForTest([createEditFileTool(dir)]).executeTool(
        "edit_file",
        { path: "a.txt", old_string: "hello", new_string: "bye" },
      ),
    ).rejects.toThrow("edit_file: cannot write file — unknown error");
  });
});

describe("delete_file — 멈춘 위치는 문자열 path 일 때만 (C4)", () => {
  it("code·path 가 있으면 둘 다 문구에", async () => {
    vi.spyOn(fs.promises, "rm").mockRejectedValueOnce(Object.assign(withCode("ENOTEMPTY"), { path: "/x/y" }));
    await expect(
      toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", { path: "d", recursive: true }),
    ).rejects.toThrow("delete_file: cannot delete — ENOTEMPTY at /x/y");
  });

  it.each([[123], [undefined]])("path 가 문자열이 아니면(%s) code 만", async (p) => {
    vi.spyOn(fs.promises, "rm").mockRejectedValueOnce(Object.assign(withCode("ENOTEMPTY"), { path: p }));
    const attempt = toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", { path: "d", recursive: true });
    await expect(attempt).rejects.toThrow(/^delete_file: cannot delete — ENOTEMPTY$/);
  });

  it("null 이 던져지면 unknown error", async () => {
    vi.spyOn(fs.promises, "unlink").mockRejectedValueOnce(null);
    await expect(toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", { path: "a.txt" })).rejects.toThrow(
      /^delete_file: cannot delete — unknown error$/,
    );
  });

  it("lstat 이 code 없이 실패하면 inspect 문구에 unknown error", async () => {
    vi.spyOn(fs.promises, "lstat").mockRejectedValueOnce("weird");
    await expect(toolRegistryForTest([createDeleteFileTool(dir)]).executeTool("delete_file", { path: "a.txt" })).rejects.toThrow(
      "delete_file: cannot inspect path — unknown error",
    );
  });
});

describe("grep — 정규식 오류가 Error 가 아니면 String(값) (C8)", () => {
  it("비 Error 값은 undefined 가 아니라 그 값의 문자열", async () => {
    const RealRegExp = RegExp;
    vi.stubGlobal(
      "RegExp",
      function FakeRegExp(this: unknown, pattern: string, flags?: string) {
        if (pattern === "needle(") throw "bad pattern";
        return new RealRegExp(pattern, flags);
      },
    );
    await expect(
      toolRegistryForTest([createGrepTool({ workingDir: dir, getBoundary: () => testPathBoundary(dir) })]).executeTool("grep", { pattern: "needle(" }),
    ).rejects.toThrow("grep: invalid regular expression — bad pattern");
  });
});
