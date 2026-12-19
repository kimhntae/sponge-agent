/**
 * 집 걷기 (명세 WM-04, run 20261014_project-structure-review §5 H1~H7).
 *
 * 읽기만 하고, 심볼릭 링크는 따라가지도 싣지도 않으며, 상한을 넘으면 멈추고 그 사실을 알린다.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { surveyHome } from "../../../src/platform/projects/home-survey.js";
import { snapshotTree, writeAged } from "../../helpers/home-tree.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { resolveBin } from "../../helpers/git-env.js";

let root: string;
let home: string;
let outside: string;
const survey = (max = 5000) => surveyHome(home, { maxEntries: max });
const paths = () => survey().entries.map((entry) => entry.path);

beforeEach(() => {
  root = makeTempDir("sponge-survey-");
  home = path.join(root, "home");
  outside = path.join(root, "outside");
  fs.mkdirSync(home);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "MARKER.txt"), "outside");
});
afterEach(() => {
  fs.chmodSync(home, 0o755);
  cleanupDir(root);
});

describe("surveyHome", () => {
  it("H1 세 단계 깊이의 집 — 상대 경로·종류·크기·수정 시각이 lstat 과 같다", () => {
    writeAged(home, "a.txt", "one", 1_600_000_000_000);
    writeAged(home, "docs/b.md", "twotwo", 1_650_000_000_000);
    writeAged(home, "docs/sub/c.md", "three", 1_700_000_000_000);
    fs.mkdirSync(path.join(home, "empty"));
    const result = survey();
    expect(result.truncated).toBe(false);
    expect(result.entries.map((entry) => entry.path)).toEqual(["a.txt", "docs", "empty", "docs/b.md", "docs/sub", "docs/sub/c.md"]);
    for (const entry of result.entries) {
      const stat = fs.lstatSync(path.join(home, entry.path));
      expect(entry.kind, entry.path).toBe(stat.isDirectory() ? "dir" : "file");
      expect(entry.mtimeMs, entry.path).toBe(stat.mtimeMs);
      expect(entry.size, entry.path).toBe(stat.isDirectory() ? 0 : stat.size);
    }
  });

  it("H1 점으로 시작하는 이름은 어느 깊이에서도 싣지 않고 들어가지도 않는다", () => {
    writeAged(home, ".git/config", "x");
    writeAged(home, "docs/.cache/blob", "x");
    writeAged(home, "docs/.hidden", "x");
    writeAged(home, "docs/a.md", "x");
    expect(paths()).toEqual(["docs", "docs/a.md"]);
  });

  it("H1 얕게 볼 최상위 폴더는 싣되 들어가지 않는다 — 더 깊은 곳의 같은 이름은 들어간다", () => {
    writeAged(home, "memory/2026-01-01.md", "x");
    writeAged(home, "docs/memory/a.md", "x");
    const result = surveyHome(home, { maxEntries: 100, shallowTopLevel: new Set(["memory"]) });
    expect(result.entries.map((entry) => entry.path)).toEqual(["docs", "memory", "docs/memory", "docs/memory/a.md"]);
  });

  it("H2 집 밖 폴더를 가리키는 링크는 링크도 그 안의 파일도 결과에 없다", () => {
    writeAged(home, "docs/a.md", "x");
    fs.symlinkSync(outside, path.join(home, "link-out"));
    fs.symlinkSync(outside, path.join(home, "docs", "nested-link"));
    expect(paths()).toEqual(["docs", "docs/a.md"]);
    expect(JSON.stringify(survey())).not.toContain("MARKER");
  });

  it("H3 파일 링크·끊긴 링크·자기를 가리키는 링크는 결과에 없고 걷기가 끝난다", () => {
    writeAged(home, "a.txt", "x");
    fs.symlinkSync(path.join(home, "a.txt"), path.join(home, "file-link"));
    fs.symlinkSync(path.join(home, "nowhere"), path.join(home, "dangling"));
    fs.symlinkSync(path.join(home, "loop"), path.join(home, "loop"));
    fs.symlinkSync(home, path.join(home, "self"));
    expect(paths()).toEqual(["a.txt"]);
  });

  it("H4 항목이 상한과 같으면 정상이고, 하나 넘으면 상한 초과다", () => {
    for (let i = 0; i < 12; i += 1) writeAged(home, `d${i % 3}/f${i}.txt`, "x");
    // 폴더 3 + 파일 12 = 15
    expect(survey(15)).toMatchObject({ truncated: false });
    expect(survey(15).entries).toHaveLength(15);
    const over = survey(14);
    expect(over.truncated).toBe(true);
    expect(over.entries.length).toBeLessThanOrEqual(14);
  });

  it("H4 5,000개는 정상이고 5,001개는 상한 초과다", () => {
    for (let dir = 0; dir < 10; dir += 1) {
      fs.mkdirSync(path.join(home, `d${dir}`));
      for (let i = 0; i < 499; i += 1) fs.writeFileSync(path.join(home, `d${dir}`, `f${i}`), "");
    }
    expect(survey(5000)).toMatchObject({ truncated: false });
    expect(survey(5000).entries).toHaveLength(5000);
    fs.writeFileSync(path.join(home, "one-more"), "");
    expect(survey(5000).truncated).toBe(true);
  });

  it.runIf(process.getuid?.() !== 0)("H5 읽을 수 없는 하위 폴더가 있어도 던지지 않는다", () => {
    writeAged(home, "ok/a.md", "x");
    writeAged(home, "locked/b.md", "x");
    fs.chmodSync(path.join(home, "locked"), 0o000);
    try {
      expect(() => survey()).not.toThrow();
      expect(paths()).toEqual(["locked", "ok", "ok/a.md"]);
    } finally {
      fs.chmodSync(path.join(home, "locked"), 0o755);
    }
  });

  it("H5 집 폴더 자체가 없어도 던지지 않고 빈 결과다", () => {
    expect(surveyHome(path.join(root, "none"), { maxEntries: 10 })).toEqual({ entries: [], truncated: false });
  });

  it.runIf(process.platform !== "win32")("H6 FIFO 는 결과에 없고 걷기가 2초 안에 끝난다", () => {
    writeAged(home, "a.txt", "x");
    execFileSync(resolveBin("mkfifo"), [path.join(home, "pipe")]);
    const started = Date.now();
    expect(paths()).toEqual(["a.txt"]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("H7 걷기 전후에 집이 그대로다", () => {
    writeAged(home, "docs/a.md", "x", 1_600_000_000_000);
    writeAged(home, "b.txt", "y");
    fs.symlinkSync(outside, path.join(home, "link-out"));
    const before = snapshotTree(home);
    const outsideBefore = snapshotTree(outside);
    survey();
    expect(snapshotTree(home)).toEqual(before);
    expect(snapshotTree(outside)).toEqual(outsideBefore);
  });
});
