import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isSkeletonPointFolderName,
  SkeletonRestorePoint,
  skeletonPointFolderName,
} from "../../../src/platform/projects/skeleton-restore-point.js";
import { skeletonRestoreScope } from "../../../src/core/projects/skeleton-restore.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { makeLogger } from "../../helpers/logger.js";

/**
 * 명령 뒤 뼈대 확인의 복구 지점(T-1741) — 실제 임시 폴더에서 하드 링크로 잡고, 증분으로 맞추고, 없어진 것을 되돌린다.
 */
const SCOPE = skeletonRestoreScope([]);

let root: string;
let home: string;
let stateDir: string;

function write(rel: string, content = "x"): void {
  const target = path.join(home, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function listAll(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      out.push(r);
      if (e.isDirectory()) walk(path.join(d, e.name), r);
    }
  };
  walk(dir, "");
  return out.sort();
}

function point(sessionKey = "agent:main:cli", options: { maxEntries?: number; link?: (a: string, b: string) => void } = {}) {
  return new SkeletonRestorePoint({
    home,
    pointDir: path.join(stateDir, "skeleton-restore", skeletonPointFolderName(sessionKey)),
    logger: makeLogger(),
    ...options,
  });
}

beforeEach(() => {
  root = makeTempDir("sponge-skel-point-");
  home = path.join(root, "projects", "p");
  stateDir = path.join(root, "state", "projects", "p");
  write("PROJECT.md", "# p\n");
  write("memory.md", "m\n");
  write("todo.md", "t\n");
  write("memory/logs/2026-11-01.md", "log\n");
  write("memory/summary/2026-11-01.md", "sum\n");
  write("archive/2026-10/a.md", "arch\n");
  write("skills/s/SKILL.md", "skill\n");
  write("notes/free.md", "free\n");
});
afterEach(() => cleanupDir(root));

describe("SkeletonRestorePoint", () => {
  it("P1 첫 잡기 — 범위의 파일이 모두 지점에 있고 inode 가 원본과 같다", () => {
    const p = point();
    const entries = p.take(SCOPE);
    const files = entries.filter((e) => e.kind === "file").map((e) => e.path).sort();
    expect(files).toEqual(["PROJECT.md", "archive/2026-10/a.md", "memory.md", "memory/logs/2026-11-01.md", "memory/summary/2026-11-01.md", "todo.md"]);
    const pointDir = path.join(stateDir, "skeleton-restore", skeletonPointFolderName("agent:main:cli"));
    for (const rel of files) {
      expect(fs.statSync(path.join(pointDir, rel)).ino).toBe(fs.statSync(path.join(home, rel)).ino);
    }
  });

  it("P2 무변경 두 번째 잡기 — 지점 파일을 다시 만들지 않는다", () => {
    const p = point();
    p.take(SCOPE);
    const pointFile = path.join(stateDir, "skeleton-restore", skeletonPointFolderName("agent:main:cli"), "memory.md");
    const before = fs.statSync(pointFile);
    p.take(SCOPE);
    const again = fs.statSync(pointFile);
    expect(again.ino).toBe(before.ino);
    expect(again.ctimeMs).toBe(before.ctimeMs);
  });

  it("P3 이름 바꿔 저장 뒤 다음 잡기에서 지점이 새 inode 에 다시 잇는다", () => {
    const p = point();
    p.take(SCOPE);
    const tmp = path.join(home, ".memory.md.tmp");
    fs.writeFileSync(tmp, "new\n");
    fs.renameSync(tmp, path.join(home, "memory.md"));
    p.take(SCOPE);
    const pointFile = path.join(stateDir, "skeleton-restore", skeletonPointFolderName("agent:main:cli"), "memory.md");
    expect(fs.statSync(pointFile).ino).toBe(fs.statSync(path.join(home, "memory.md")).ino);
    expect(p.read("memory.md")).toBe("new\n");
  });

  it("P4 두 잡기 사이에 원본이 없어지면 지점에서도 빠진다", () => {
    const p = point();
    p.take(SCOPE);
    fs.rmSync(path.join(home, "memory/logs/2026-11-01.md"));
    const entries = p.take(SCOPE);
    expect(entries.map((e) => e.path)).not.toContain("memory/logs/2026-11-01.md");
    const pointFile = path.join(stateDir, "skeleton-restore", skeletonPointFolderName("agent:main:cli"), "memory/logs/2026-11-01.md");
    expect(fs.existsSync(pointFile)).toBe(false);
  });

  it("P5 rename 으로 꺼내도 없는 것으로 보고, 되돌린 파일은 옮겨 간 파일과 별개다 (D61)", () => {
    const p = point();
    p.take(SCOPE);
    fs.mkdirSync(path.join(home, "docs"));
    fs.renameSync(path.join(home, "archive/2026-10/a.md"), path.join(home, "docs/a.md"));
    expect(p.observe().kind("archive/2026-10/a.md")).toBeUndefined();
    p.copyBack("archive/2026-10/a.md");
    expect(fs.readFileSync(path.join(home, "archive/2026-10/a.md"), "utf8")).toBe("arch\n");
    expect(fs.statSync(path.join(home, "archive/2026-10/a.md")).ino).not.toBe(fs.statSync(path.join(home, "docs/a.md")).ino);
  });

  it("P6 unlink 로 지워도 없는 것으로 보고, 같은 내용으로 되돌린다 (D61)", () => {
    const p = point();
    p.take(SCOPE);
    fs.unlinkSync(path.join(home, "archive/2026-10/a.md"));
    expect(p.observe().kind("archive/2026-10/a.md")).toBeUndefined();
    p.copyBack("archive/2026-10/a.md");
    expect(fs.readFileSync(path.join(home, "archive/2026-10/a.md"), "utf8")).toBe("arch\n");
  });

  it.each(["EXDEV", "EPERM"])("P7 링크가 %s 로 실패하면 그 항목만 사본 — 나머지는 링크, 예외는 나가지 않는다", (code) => {
    const link = (from: string, to: string): void => {
      if (from.endsWith("memory.md")) throw Object.assign(new Error(code), { code });
      fs.linkSync(from, to);
    };
    const p = point("agent:main:cli", { link });
    const entries = p.take(SCOPE);
    expect(entries.find((e) => e.path === "memory.md")).toEqual({ path: "memory.md", kind: "file" });
    const pointDir = path.join(stateDir, "skeleton-restore", skeletonPointFolderName("agent:main:cli"));
    expect(fs.statSync(path.join(pointDir, "todo.md")).ino).toBe(fs.statSync(path.join(home, "todo.md")).ino);
    fs.rmSync(path.join(home, "memory.md"));
    p.copyBack("memory.md");
    expect(fs.readFileSync(path.join(home, "memory.md"), "utf8")).toBe("m\n");
  });

  it("P8 범위 항목 수가 상한을 넘으면 앞쪽만 잡고 경고 1건", () => {
    const logger = makeLogger();
    const p = new SkeletonRestorePoint({ home, pointDir: path.join(stateDir, "pt"), logger, maxEntries: 3 });
    const entries = p.take(SCOPE);
    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.path)).toEqual(["PROJECT.md", "todo.md", "memory.md"]);
    expect(logger.warn.mock.calls.filter(([event]) => event === "project.skeleton_point.too_many")).toHaveLength(1);
  });

  it("P9 지점은 상태 폴더에만 생긴다 — 집의 전체 목록은 그대로", () => {
    const before = listAll(home);
    point().take(SCOPE);
    expect(listAll(home)).toEqual(before);
    expect(fs.existsSync(path.join(stateDir, "skeleton-restore"))).toBe(true);
  });

  it("P10 세션 키마다 지점 폴더가 따로 — 새로 시작한 쪽만 비워진다", () => {
    expect(skeletonPointFolderName("a")).not.toBe(skeletonPointFolderName("b"));
    point("a").take(SCOPE);
    point("b").take(SCOPE);
    const dirA = path.join(stateDir, "skeleton-restore", skeletonPointFolderName("a"));
    const dirB = path.join(stateDir, "skeleton-restore", skeletonPointFolderName("b"));
    fs.writeFileSync(path.join(dirA, "stale"), "old");
    fs.writeFileSync(path.join(dirB, "stale"), "old");
    point("a").take(SCOPE);
    expect(fs.existsSync(path.join(dirA, "stale"))).toBe(false);
    expect(fs.existsSync(path.join(dirB, "stale"))).toBe(true);
  });

  it("P11 심볼릭 링크는 잡지 않는다", () => {
    fs.symlinkSync("/etc/hosts", path.join(home, "memory/link.md"));
    const entries = point().take(SCOPE);
    expect(entries.map((e) => e.path)).not.toContain("memory/link.md");
  });

  it("P12 되돌리기 복사는 이미 있는 파일을 덮지 않고 실패한다", () => {
    const p = point();
    p.take(SCOPE);
    fs.rmSync(path.join(home, "memory/logs/2026-11-01.md"));
    write("memory/logs/2026-11-01.md", "someone else\n");
    expect(() => p.copyBack("memory/logs/2026-11-01.md")).toThrow();
    expect(fs.readFileSync(path.join(home, "memory/logs/2026-11-01.md"), "utf8")).toBe("someone else\n");
  });

  it("P13 T-1769 관찰한 종류 — 링크는 대상이 무엇이든(끊겨도) 링크다", () => {
    fs.symlinkSync(path.join(home, "todo.md"), path.join(home, "to-file"));
    fs.symlinkSync(path.join(home, "notes"), path.join(home, "to-dir"));
    fs.symlinkSync(path.join(home, "nowhere"), path.join(home, "broken"));
    const { kind } = point().observe();
    expect(["todo.md", "notes", "to-file", "to-dir", "broken", "absent"].map(kind)).toEqual([
      "file",
      "dir",
      "link",
      "link",
      "link",
      undefined,
    ]);
  });

  it("P14 T-1769 stamp 는 제자리에서 바뀐 내용을 드러낸다 — 이름 바꿔 저장은 지점을 바꾸지 않는다", () => {
    const LOG = "memory/logs/2026-11-01.md";
    const SUMMARY = "memory/summary/2026-11-01.md";
    const at = (rel: string): string => path.join(home, rel);
    const p = point();
    const entries = p.take(SCOPE);
    const heldStamp = (rel: string) => entries.find((e) => e.path === rel)?.stamp;
    const now = (rel: string) => p.observe().stamp(rel);
    expect(heldStamp("todo.md")).toBeDefined();
    expect(now("todo.md")).toEqual(heldStamp("todo.md"));

    fs.truncateSync(at(LOG));
    fs.unlinkSync(at(LOG));
    expect(now(LOG)?.size).toBe(0);
    expect(now(LOG)).not.toEqual(heldStamp(LOG));

    fs.utimesSync(at(SUMMARY), new Date(1_000_000), new Date(1_000_000));
    expect(now(SUMMARY)?.size).toBe(heldStamp(SUMMARY)?.size);
    expect(now(SUMMARY)).not.toEqual(heldStamp(SUMMARY));

    fs.writeFileSync(at("memory.tmp"), "another length\n");
    fs.renameSync(at("memory.tmp"), at("memory.md"));
    fs.unlinkSync(at("memory.md"));
    expect(now("memory.md")).toEqual(heldStamp("memory.md"));
  });

  it("P14 T-1769 사본으로 잡은 항목에는 stamp 가 없고, 비운 뒤 지워도 명령 전 내용으로 돌아온다", () => {
    const LOG = "memory/logs/2026-11-01.md";
    const p = point("agent:main:cli", {
      link: () => {
        throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      },
    });
    expect(p.take(SCOPE).find((e) => e.path === LOG)).toEqual({ path: LOG, kind: "file" });
    fs.truncateSync(path.join(home, LOG));
    fs.unlinkSync(path.join(home, LOG));
    expect(p.observe().stamp(LOG)).toBeUndefined();
    p.copyBack(LOG);
    expect(fs.readFileSync(path.join(home, LOG), "utf8")).toBe("log\n");
  });

  it("P15 T-1769 removeLink 는 링크만 걷고, 링크가 아니면 던지고 남긴다", () => {
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "f.md"), "outside\n");
    const p = point();
    for (const target of [path.join(outside, "f.md"), outside, path.join(root, "nowhere")]) {
      fs.symlinkSync(target, path.join(home, "l"));
      p.removeLink("l");
      expect(fs.lstatSync(path.join(home, "l"), { throwIfNoEntry: false })).toBeUndefined();
    }
    expect(listAll(outside)).toEqual(["f.md"]);
    expect(fs.readFileSync(path.join(outside, "f.md"), "utf8")).toBe("outside\n");

    const before = listAll(home);
    for (const rel of ["todo.md", "notes", "absent"]) expect(() => p.removeLink(rel), rel).toThrow();
    expect(listAll(home)).toEqual(before);
    expect(fs.readFileSync(path.join(home, "todo.md"), "utf8")).toBe("t\n");
  });
});

describe("지점 폴더 이름 모양 (T-1749)", () => {
  it("SKP-1 어떤 세션 키로 만든 이름도 지점 이름 모양이다", () => {
    const keys = [
      "project:main:cli",
      "project:alpha:telegram:123:456",
      "project:alpha:cron:job-1",
      "agent:main:cli",
      "",
      "프로젝트:한글 키",
      "k".repeat(10_000),
    ];
    expect(keys.filter((key) => !isSkeletonPointFolderName(skeletonPointFolderName(key)))).toEqual([]);
  });

  it("SKP-2 모양이 다른 이름은 지점 이름이 아니다", () => {
    const good = skeletonPointFolderName("a");
    const bad = ["a".repeat(15), "a".repeat(17), "ABCDEF0123456789", "g".repeat(16), "", ` ${good}`, `${good} `, `${good}\n`, ".."];
    expect(bad.filter((name) => isSkeletonPointFolderName(name))).toEqual([]);
  });
});
