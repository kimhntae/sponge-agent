/**
 * 집 안 이동 (명세 WM-04, run 20261014_project-structure-review §5 J1~J9).
 *
 * 무엇을 시키든 지우지 않고, 덮어쓰지 않고, 집 밖으로 나가지 않는다. 계획 검증을 건너뛴 요청이 와도
 * 이 계층이 따로 막는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HomeMover } from "../../../src/platform/projects/home-mover.js";
import { contentMultiset, snapshotTree, writeAged } from "../../helpers/home-tree.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let root: string;
let home: string;
let outside: string;
let mover: HomeMover;
const read = (rel: string) => fs.readFileSync(path.join(home, rel), "utf-8");
const exists = (rel: string) => fs.existsSync(path.join(home, rel));

beforeEach(() => {
  root = makeTempDir("sponge-mover-");
  home = path.join(root, "home");
  outside = path.join(root, "outside");
  fs.mkdirSync(home);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "MARKER.txt"), "outside");
  mover = new HomeMover(home);
});
afterEach(() => cleanupDir(root));

describe("HomeMover.move", () => {
  it("J1 없는 부모 폴더 아래로 옮기면 크기와 수정 시각이 그대로다", () => {
    writeAged(home, "docs/a.md", "hello", 1_600_000_000_000);
    const before = mover.fingerprint("docs/a.md");
    const result = mover.move("docs/a.md", "archive/2026-10-19/docs/a.md");
    expect(result).toEqual({ ok: true, createdDirs: ["archive", "archive/2026-10-19", "archive/2026-10-19/docs"] });
    expect(exists("docs/a.md")).toBe(false);
    expect(read("archive/2026-10-19/docs/a.md")).toBe("hello");
    expect(mover.fingerprint("archive/2026-10-19/docs/a.md")).toEqual(before);
    expect(before).toEqual({ kind: "file", size: 5, mtimeMs: 1_600_000_000_000 });
  });

  it("J1 폴더도 통째로 옮기고 지문이 그대로다", () => {
    writeAged(home, "docs/a.md", "a", 1_600_000_000_000);
    writeAged(home, "docs/sub/b.md", "bb", 1_650_000_000_000);
    const before = mover.fingerprint("docs");
    expect(mover.move("docs", "documents")).toEqual({ ok: true, createdDirs: [] });
    expect(read("documents/sub/b.md")).toBe("bb");
    expect(mover.fingerprint("documents")).toEqual(before);
    expect(mover.fingerprint("docs")).toBeUndefined();
  });

  it("WM-04 J2 어떤 순서로 적용·되돌려도 파일이 사라지지 않는다 — 목적지에 파일·폴더·빈 폴더가 있으면 실패하고 둘 다 그대로다", () => {
    writeAged(home, "a.md", "source");
    writeAged(home, "x/file.md", "dest-file");
    writeAged(home, "x/dir/inner.md", "dest-dir");
    fs.mkdirSync(path.join(home, "x/empty"));
    const before = snapshotTree(home);
    for (const dest of ["x/file.md", "x/dir", "x/empty"]) {
      expect(mover.move("a.md", dest), dest).toEqual({ ok: false, reason: "dest_exists" });
    }
    expect(snapshotTree(home)).toEqual(before);
    writeAged(home, "srcdir/s.md", "s");
    const withDir = snapshotTree(home);
    for (const dest of ["x/file.md", "x/dir", "x/empty"]) {
      expect(mover.move("srcdir", dest), dest).toEqual({ ok: false, reason: "dest_exists" });
    }
    expect(snapshotTree(home)).toEqual(withDir);
  });

  it.runIf(process.platform === "darwin")("J3 대소문자만 다른 목적지가 있으면 실패하고 둘 다 그대로다", () => {
    writeAged(home, "a.md", "source");
    writeAged(home, "docs/Readme.md", "dest");
    const before = snapshotTree(home);
    expect(mover.move("a.md", "docs/README.md")).toEqual({ ok: false, reason: "dest_exists" });
    expect(snapshotTree(home)).toEqual(before);
  });

  it.each([
    ["../outside/x.md", "docs/x.md"],
    ["docs/a.md", "../outside/a.md"],
    ["/etc/hosts", "docs/hosts"],
    ["docs/a.md", "/tmp/a.md"],
    ["docs/../../outside/MARKER.txt", "docs/m.txt"],
    ["docs/a.md", "docs/../../outside/a.md"],
    ["", "docs/x"],
    ["docs/a.md", ""],
    [".", "docs/x"],
  ])("J4 %s → %s 은 집 밖이라 거부된다", (from, to) => {
    writeAged(home, "docs/a.md", "x");
    const before = [snapshotTree(home), snapshotTree(outside)];
    expect(mover.move(from, to)).toEqual({ ok: false, reason: "outside" });
    expect([snapshotTree(home), snapshotTree(outside)]).toEqual(before);
  });

  it("J5 부모가 집 밖을 가리키는 링크이면 원본 쪽이든 목적지 쪽이든 거부되고 집 밖은 그대로다", () => {
    writeAged(home, "docs/a.md", "x");
    fs.symlinkSync(outside, path.join(home, "out"));
    const outsideBefore = snapshotTree(outside);
    expect(mover.move("out/MARKER.txt", "docs/marker.txt")).toEqual({ ok: false, reason: "outside" });
    expect(mover.move("docs/a.md", "out/a.md")).toEqual({ ok: false, reason: "outside" });
    expect(mover.move("docs/a.md", "out/new/a.md")).toEqual({ ok: false, reason: "outside" });
    expect(mover.makeDir("out/newdir")).toEqual({ ok: false, reason: "outside" });
    expect(mover.fingerprint("out/MARKER.txt")).toBeUndefined();
    expect(snapshotTree(outside)).toEqual(outsideBefore);
    expect(read("docs/a.md")).toBe("x");
  });

  it("J6 원본이 링크이면 거부된다", () => {
    writeAged(home, "docs/a.md", "x");
    fs.symlinkSync(path.join(home, "docs/a.md"), path.join(home, "docs/link.md"));
    fs.symlinkSync(outside, path.join(home, "dirlink"));
    expect(mover.move("docs/link.md", "docs/moved.md")).toEqual({ ok: false, reason: "symlink" });
    expect(mover.move("dirlink", "moved-dir")).toEqual({ ok: false, reason: "symlink" });
    expect(fs.lstatSync(path.join(home, "docs/link.md")).isSymbolicLink()).toBe(true);
    expect(mover.fingerprint("docs/link.md")).toBeUndefined();
  });

  it("J6 없는 원본은 missing 이다", () => {
    expect(mover.move("docs/none.md", "docs/x.md")).toEqual({ ok: false, reason: "missing" });
  });

  it("J7 rename 이 다른 볼륨 오류로 실패하면 실패 결과이고 원본이 그대로다 — 복사 후 삭제로 돌아가지 않는다", () => {
    writeAged(home, "docs/a.md", "payload");
    const calls: string[] = [];
    const failing = new HomeMover(home, {
      rename: (from, to) => {
        calls.push(`${from}→${to}`);
        throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
      },
    });
    const before = snapshotTree(home);
    expect(failing.move("docs/a.md", "newdir/deep/a.md")).toEqual({ ok: false, reason: "io" });
    expect(calls).toHaveLength(1);
    // 이동을 위해 만든 부모 폴더도 남기지 않는다.
    expect(snapshotTree(home)).toEqual(before);
  });
});

describe("HomeMover.makeDir · removeEmptyDir", () => {
  it("폴더를 만들고 만든 것을 알려 준다 — 이미 있으면 실패한다", () => {
    expect(mover.makeDir("a/b")).toEqual({ ok: true, createdDirs: ["a", "a/b"] });
    expect(mover.makeDir("a/b")).toEqual({ ok: false, reason: "dest_exists" });
    expect(mover.makeDir("a/c")).toEqual({ ok: true, createdDirs: ["a/c"] });
    writeAged(home, "f.txt", "x");
    expect(mover.makeDir("f.txt")).toEqual({ ok: false, reason: "dest_exists" });
    expect(mover.makeDir("f.txt/sub")).toEqual({ ok: false, reason: "outside" });
  });

  it("J8 빈 폴더만 치운다 — 차 있는 폴더·집 밖·집 루트는 거부된다", () => {
    writeAged(home, "full/a.md", "x");
    fs.mkdirSync(path.join(home, "empty"));
    writeAged(home, "f.txt", "x");
    expect(mover.removeEmptyDir("full")).toEqual({ ok: false, reason: "not_empty" });
    expect(read("full/a.md")).toBe("x");
    expect(mover.removeEmptyDir("empty")).toEqual({ ok: true });
    expect(exists("empty")).toBe(false);
    expect(mover.removeEmptyDir("../outside")).toEqual({ ok: false, reason: "outside" });
    expect(mover.removeEmptyDir("")).toEqual({ ok: false, reason: "outside" });
    expect(mover.removeEmptyDir(".")).toEqual({ ok: false, reason: "outside" });
    expect(mover.removeEmptyDir("none")).toEqual({ ok: false, reason: "missing" });
    // 파일은 폴더가 아니다 — 치우지 않는다.
    expect(mover.removeEmptyDir("f.txt").ok).toBe(false);
    expect(read("f.txt")).toBe("x");
    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.existsSync(home)).toBe(true);
  });
});

describe("HomeMover — 정적 보증", () => {
  // WM-04 J9's static half (the module uses no deleting or overwriting fs call) reads the source as text:
  // test/tooling/platform/projects/home-mover.test.ts.

  it("J9 여러 번 옮기고 되옮겨도 내용의 집합이 같다", () => {
    writeAged(home, "docs/a.md", "A");
    writeAged(home, "docs/b.md", "B");
    writeAged(home, "notes/c.md", "C");
    const before = contentMultiset(home);
    mover.move("docs/a.md", "archive/2026-10-19/docs/a.md");
    mover.move("docs/b.md", "notes/c.md"); // 실패 — 목적지 있음
    mover.move("notes", "memo");
    mover.move("archive/2026-10-19/docs/a.md", "docs/a.md");
    mover.removeEmptyDir("archive/2026-10-19/docs");
    mover.removeEmptyDir("docs"); // 실패 — 차 있음
    expect(contentMultiset(home)).toEqual(before);
    expect(read("docs/b.md")).toBe("B");
  });
});
