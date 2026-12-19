/**
 * 보존 정리의 파일 포트 — run 20261025_state-retention §5 F1~F4.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRetentionFiles, RetentionOutsideRootError } from "../../../src/platform/system-jobs/retention-files.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let base: string;
let root: string;
beforeEach(() => {
  base = makeTempDir("retention-files-");
  root = path.join(base, "state");
  fs.mkdirSync(root, { recursive: true });
});
afterEach(() => cleanupDir(base));

describe("listFiles", () => {
  it("F1 일반 파일만 — 하위 폴더·파일 링크·폴더 링크는 빠진다", () => {
    const dir = path.join(root, "snapshots");
    fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "a-memory.md"), "a");
    fs.writeFileSync(path.join(base, "outside.txt"), "o");
    fs.symlinkSync(path.join(base, "outside.txt"), path.join(dir, "link-memory.md"));
    fs.symlinkSync(path.join(dir, "sub"), path.join(dir, "dirlink"));
    const entries = createRetentionFiles().listFiles(dir, root);
    expect(entries.map((e) => e.name)).toEqual(["a-memory.md"]);
    expect(entries[0]!.mtimeMs).toBe(fs.statSync(path.join(dir, "a-memory.md")).mtimeMs);
  });

  it("F2 없는 폴더는 빈 목록", () => {
    expect(createRetentionFiles().listFiles(path.join(root, "nope"), root)).toEqual([]);
  });

  it("F3 실제 경로가 root 밖인 폴더(링크)는 목록을 내지 않고 오류", () => {
    const outside = path.join(base, "elsewhere");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "x-memory.md"), "x");
    fs.mkdirSync(path.join(root, "projects"));
    fs.symlinkSync(outside, path.join(root, "projects", "p"));
    expect(() => createRetentionFiles().listFiles(path.join(root, "projects", "p"), root)).toThrow(RetentionOutsideRootError);
  });

  it("F6 root 자체가 링크여도 실제 경로가 그 안이면 정상 목록", () => {
    const linkRoot = path.join(base, "state-link");
    fs.symlinkSync(root, linkRoot);
    fs.mkdirSync(path.join(root, "snapshots"));
    fs.writeFileSync(path.join(root, "snapshots", "a-memory.md"), "a");
    expect(createRetentionFiles().listFiles(path.join(linkRoot, "snapshots"), linkRoot).map((e) => e.name)).toEqual(["a-memory.md"]);
  });

  it("F4 removeFile — 지우고, 없는 파일은 성공", () => {
    const file = path.join(root, "a");
    fs.writeFileSync(file, "a");
    const files = createRetentionFiles();
    files.removeFile(file);
    expect(fs.existsSync(file)).toBe(false);
    expect(() => files.removeFile(file)).not.toThrow();
  });
});

describe("listFolders · removeFolder (T-1749)", () => {
  it("SKP-6 바로 아래 실제 폴더만 — 하위의 하위·파일·링크는 빠진다", () => {
    const dir = path.join(root, "points");
    fs.mkdirSync(path.join(dir, "real", "deep"), { recursive: true });
    fs.writeFileSync(path.join(dir, "file"), "f");
    fs.symlinkSync(path.join(dir, "real"), path.join(dir, "dirlink"));
    fs.symlinkSync(path.join(dir, "file"), path.join(dir, "filelink"));
    fs.symlinkSync(path.join(dir, "missing"), path.join(dir, "broken"));
    expect(createRetentionFiles().listFolders(dir, root)).toEqual(["real"]);
  });

  it("SKP-7 없는 폴더는 빈 목록", () => {
    expect(createRetentionFiles().listFolders(path.join(root, "nope"), root)).toEqual([]);
  });

  it("SKP-8 실제 경로가 root 밖이면 오류, root 자체가 링크면 정상 목록", () => {
    const outside = path.join(base, "elsewhere");
    fs.mkdirSync(path.join(outside, "x"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "points"));
    expect(() => createRetentionFiles().listFolders(path.join(root, "points"), root)).toThrow(RetentionOutsideRootError);

    const linkRoot = path.join(base, "state-link");
    fs.symlinkSync(root, linkRoot);
    fs.mkdirSync(path.join(root, "inside", "y"), { recursive: true });
    expect(createRetentionFiles().listFolders(path.join(linkRoot, "inside"), linkRoot)).toEqual(["y"]);
  });

  it("SKP-9 removeFolder — 안까지 지우고, 없는 폴더는 성공하며, 형제는 남는다", () => {
    const target = path.join(root, "a");
    fs.mkdirSync(path.join(target, "sub"), { recursive: true });
    fs.writeFileSync(path.join(target, "sub", "f"), "f");
    fs.mkdirSync(path.join(root, "b"));
    const files = createRetentionFiles();
    files.removeFolder(target);
    expect(fs.existsSync(target)).toBe(false);
    expect(() => files.removeFolder(target)).not.toThrow();
    expect(fs.existsSync(path.join(root, "b"))).toBe(true);
  });

  it("SKP-10 removeFolder 는 안의 링크를 따라가지 않는다", () => {
    const outside = path.join(base, "elsewhere");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep"), "keep");
    const target = path.join(root, "a");
    fs.mkdirSync(target);
    fs.symlinkSync(outside, path.join(target, "dirlink"));
    fs.symlinkSync(path.join(outside, "keep"), path.join(target, "filelink"));
    createRetentionFiles().removeFolder(target);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(outside)).toEqual(["keep"]);
    expect(fs.readFileSync(path.join(outside, "keep"), "utf-8")).toBe("keep");
  });

  it("SKP-11 하드 링크된 원본은 내용·inode 가 그대로고 링크 수만 준다", () => {
    const original = path.join(base, "memory.md");
    fs.writeFileSync(original, "facts");
    const target = path.join(root, "a");
    fs.mkdirSync(target);
    fs.linkSync(original, path.join(target, "memory.md"));
    const before = fs.statSync(original);
    expect(before.nlink).toBe(2);
    createRetentionFiles().removeFolder(target);
    const after = fs.statSync(original);
    expect(after.ino).toBe(before.ino);
    expect(after.nlink).toBe(1);
    expect(fs.readFileSync(original, "utf-8")).toBe("facts");
  });
});
