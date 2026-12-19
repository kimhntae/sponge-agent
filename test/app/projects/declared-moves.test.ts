import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeclaredMoves } from "../../../src/app/projects/declared-moves.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";

/** 도는 확인에 옮기기를 알리는 객체(T-1776) — 어느 확인에 무엇이 쌓이고 언제 풀리는지. 판정은 `skeleton-restore.test.ts`. */
let root: string;
let logger: MockLogger;
let moves: DeclaredMoves;

const homeOf = (projectId: string): string => path.join(root, "projects", projectId);
const at = (projectId: string, rel: string): string => path.join(homeOf(projectId), rel);

beforeEach(() => {
  root = fs.realpathSync.native(makeTempDir("sponge-declared-moves-"));
  for (const id of ["p", "p2", "q"]) fs.mkdirSync(homeOf(id), { recursive: true });
  logger = makeLogger();
  moves = new DeclaredMoves({ homeOf, logger });
});
afterEach(() => cleanupDir(root));

describe("DeclaredMoves (T-1776)", () => {
  it("AT-D1 같은 프로젝트의 모든 확인이 나감·들어옴을 순서대로 받는다", () => {
    const watches = [moves.begin("p"), moves.begin("p")];
    moves.fileMoved(at("p", "archive/a.md"), at("p", "docs/a.md"));
    for (const watch of watches) {
      expect(watch.moves()).toEqual([
        { kind: "out", path: "archive/a.md", covers: "self" },
        { kind: "in", path: "docs/a.md" },
      ]);
    }
  });

  it("AT-D2 프로젝트를 준 알림은 그 프로젝트에만 가고, 폴더만 아래 전부를 덮는다", () => {
    const p = moves.begin("p");
    const q = moves.begin("q");
    moves.entryMoved("p", "archive/f.md", "docs/f.md", "file");
    moves.entryMoved("p", "archive/d", "docs/d", "dir");
    moves.emptyFolderRemoved("p", "archive/e");
    expect(p.moves()).toEqual([
      { kind: "out", path: "archive/f.md", covers: "self" },
      { kind: "in", path: "docs/f.md" },
      { kind: "out", path: "archive/d", covers: "tree" },
      { kind: "in", path: "docs/d" },
      { kind: "out", path: "archive/e", covers: "self" },
    ]);
    expect(q.moves()).toEqual([]);
  });

  it("AT-D3 이름의 앞부분만 같은 프로젝트에는 알리지 않는다", () => {
    const p = moves.begin("p");
    const p2 = moves.begin("p2");
    moves.fileMoved(at("p2", "archive/a.md"), at("p2", "docs/a.md"));
    expect(p.moves()).toEqual([]);
    expect(p2.moves()).toHaveLength(2);
  });

  it("AT-D4 프로젝트 폴더가 링크를 거쳐도 링크를 푼 경로와 맞는다", () => {
    const link = path.join(root, "linked");
    fs.symlinkSync(path.join(root, "projects"), link);
    const linked = new DeclaredMoves({ homeOf: (id) => path.join(link, id), logger });
    const watch = linked.begin("p");
    linked.fileMoved(at("p", "archive/a.md"), at("p", "docs/a.md"));
    expect(watch.moves()).toEqual([
      { kind: "out", path: "archive/a.md", covers: "self" },
      { kind: "in", path: "docs/a.md" },
    ]);
  });

  it.each<[string, () => [string, string], unknown[], unknown[]]>([
    ["안→밖", () => [at("p", "archive/a.md"), path.join(root, "out.md")], [{ kind: "out", path: "archive/a.md", covers: "self" }], []],
    ["밖→안", () => [path.join(root, "out.md"), at("p", "archive/a.md")], [{ kind: "in", path: "archive/a.md" }], []],
    ["밖→밖", () => [path.join(root, "a.md"), path.join(root, "b.md")], [], []],
    [
      "p→q",
      () => [at("p", "archive/a.md"), at("q", "archive/b.md")],
      [{ kind: "out", path: "archive/a.md", covers: "self" }],
      [{ kind: "in", path: "archive/b.md" }],
    ],
    ["..으로 시작하는 이름", () => [at("p", "..notes/a.md"), path.join(root, "b.md")], [{ kind: "out", path: "..notes/a.md", covers: "self" }], []],
    ["프로젝트 폴더 자체", () => [homeOf("p"), path.join(root, "b")], [], []],
  ])("AT-D5 %s — 프로젝트 안에 있는 쪽만 쌓는다", (_name, paths, inP, inQ) => {
    const p = moves.begin("p");
    const q = moves.begin("q");
    moves.fileMoved(...paths());
    expect(p.moves()).toEqual(inP);
    expect(q.moves()).toEqual(inQ);
  });

  it("AT-D6 없는 프로젝트 폴더면 절대경로 알림만 받지 않고, 던지거나 폴더를 만들지 않는다", () => {
    const watch = moves.begin("gone");
    moves.fileMoved(at("gone", "archive/a.md"), at("gone", "docs/a.md"));
    expect(watch.moves()).toEqual([]);
    moves.entryMoved("gone", "archive/a.md", "docs/a.md", "file");
    expect(watch.moves()).toHaveLength(2);
    expect(fs.existsSync(homeOf("gone"))).toBe(false);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(root);
  });

  it("AT-D7 homeOf 가 던져도 begin 은 던지지 않고, 다른 확인은 알림을 받는다", () => {
    const partly = new DeclaredMoves({
      homeOf: (id) => {
        if (id === "bad") throw new Error("no such project");
        return homeOf(id);
      },
      logger,
    });
    const bad = partly.begin("bad");
    const good = partly.begin("p");
    partly.fileMoved(at("p", "archive/a.md"), at("p", "docs/a.md"));
    expect(bad.moves()).toEqual([]);
    expect(good.moves()).toHaveLength(2);
    bad.end();
    good.end();
    expect(partly.watching).toBe(0);
  });

  it("AT-D8 end 는 자기 등록만, 한 번만 푼다", () => {
    const first = moves.begin("p");
    const second = moves.begin("p");
    expect(moves.watching).toBe(2);
    first.end();
    expect(moves.watching).toBe(1);
    first.end();
    expect(moves.watching).toBe(1);
    moves.emptyFolderRemoved("p", "archive/e");
    expect(second.moves()).toHaveLength(1);
    expect(first.moves()).toEqual([]);
    second.end();
    expect(moves.watching).toBe(0);
    expect(() => {
      moves.fileMoved(at("p", "a.md"), at("p", "b.md"));
      moves.entryMoved("p", "a", "b", "dir");
      moves.emptyFolderRemoved("p", "a");
    }).not.toThrow();
  });

  it("AT-D9 시작하기 전의 옮기기는 받지 않는다", () => {
    const first = moves.begin("p");
    moves.emptyFolderRemoved("p", "archive/e");
    const second = moves.begin("p");
    expect(first.moves()).toHaveLength(1);
    expect(second.moves()).toEqual([]);
  });
});
