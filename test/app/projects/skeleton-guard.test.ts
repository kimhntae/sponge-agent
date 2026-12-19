import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSkeletonGuard } from "../../../src/app/projects/skeleton-guard.js";
import type { CommandOriginals, CommandOriginalsSlot } from "../../../src/app/projects/command-originals.js";
import { DeclaredMoves } from "../../../src/app/projects/declared-moves.js";
import type { ManagedFile } from "../../../src/core/projects/write-guard.js";
import { MANAGED_FILE_NAMES } from "../../../src/core/projects/file-contracts.js";
import type { RestoreManagedFile } from "../../../src/app/projects/managed-file-restore.js";
import { SkeletonRestorePoint } from "../../../src/platform/projects/skeleton-restore-point.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";

/**
 * 명령 뒤 뼈대 확인의 묶기(T-1741) — held 읽기·지점 맞추기·되돌리기·로그·알림. 지점은 실제 임시 폴더, 나머지는 주입.
 */
let root: string;
let home: string;
let logger: MockLogger;
let declaredMoves: DeclaredMoves;

function write(rel: string, content: string): void {
  const target = path.join(home, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

/** The managed restore as a recorder that writes the file, like the store and the writer do. */
function recordingRestore(): RestoreManagedFile & { mock: { calls: unknown[][] } } {
  return vi.fn((_projectId: string, file: string, content: string) => {
    fs.writeFileSync(path.join(home, file), content);
  }) as unknown as RestoreManagedFile & { mock: { calls: unknown[][] } };
}

function guard(options: {
  held?: () => readonly string[] | undefined;
  restore?: RestoreManagedFile;
  point?: SkeletonRestorePoint;
  originals?: { capture: CommandOriginals["capture"] };
  declaredMoves?: Pick<DeclaredMoves, "begin">;
} = {}) {
  const restore = options.restore ?? recordingRestore();
  const point = options.point ?? newPoint();
  const originals = options.originals ?? fakeOriginals({});
  return createSkeletonGuard({ projectId: "p", point, heldNames: options.held ?? (() => []), restore, originals, declaredMoves: options.declaredMoves ?? declaredMoves, logger });
}

const newPoint = (): SkeletonRestorePoint =>
  new SkeletonRestorePoint({ home, pointDir: path.join(root, "state", "pt"), logger });

/** `capture` 만 있는 가짜 원본 — 부를 때마다 다음 칸을 준다(마지막 칸은 되풀이). */
function fakeOriginals(...slots: Partial<Record<ManagedFile, string | null>>[]) {
  let calls = 0;
  const capture = vi.fn((_runId: string, projectId: string, _held: readonly string[]): CommandOriginalsSlot => {
    const files = slots[Math.min(calls++, slots.length - 1)] ?? {};
    return { projectId, files: new Map(Object.entries(files) as [ManagedFile, string | null][]) };
  });
  return { capture };
}

const events = (name: string): unknown[][] =>
  [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls].filter(([event]) => event === name);

beforeEach(() => {
  root = makeTempDir("sponge-skel-guard-");
  home = path.join(root, "projects", "p");
  logger = makeLogger();
  declaredMoves = new DeclaredMoves({ homeOf: () => home, logger });
  write("PROJECT.md", "# p\n");
  write("memory.md", "facts\n");
  write("STRUCTURE.md", "user's own\n");
  write("memory/logs/x.md", "log\n");
});
afterEach(() => cleanupDir(root));

describe("createSkeletonGuard", () => {
  it("G1 무변경이면 빈 문자열, 로그 없음", () => {
    const check = guard().beforeCommand();
    expect(check.afterCommand()).toBe("");
    expect(events("project.skeleton.restored")).toHaveLength(0);
  });

  it("G2 memory.md 를 지우면 관리 파일 복원 길로 되돌리고 로그·알림 한 줄", () => {
    const restore = recordingRestore();
    const check = guard({ restore }).beforeCommand();
    fs.rmSync(path.join(home, "memory.md"));
    const line = check.afterCommand();
    expect(fs.readFileSync(path.join(home, "memory.md"), "utf8")).toBe("facts\n");
    expect(restore.mock.calls).toEqual([["p", "memory.md", "facts\n", "skeleton-restore"]]);
    expect(events("project.skeleton.restored")).toHaveLength(1);
    expect(line).toContain("memory.md");
    expect(line.split("\n")).toHaveLength(1);
  });

  it("G3 일일 로그는 지점에서 새 파일로 복사 — 관리 파일 길을 거치지 않는다", () => {
    const restore = recordingRestore();
    const point = new SkeletonRestorePoint({ home, pointDir: path.join(root, "state", "pt"), logger });
    const check = guard({ restore, point }).beforeCommand();
    fs.rmSync(path.join(home, "memory/logs/x.md"));
    check.afterCommand();
    expect(fs.readFileSync(path.join(home, "memory/logs/x.md"), "utf8")).toBe("log\n");
    expect(restore.mock.calls).toEqual([]);
    expect(fs.statSync(path.join(home, "memory/logs/x.md")).ino).not.toBe(fs.statSync(path.join(root, "state", "pt", "memory", "logs", "x.md")).ino);
  });

  it("G4 사용자가 든 이름은 지워져도 되돌리지 않는다", () => {
    const check = guard({ held: () => ["STRUCTURE.md"] }).beforeCommand();
    fs.rmSync(path.join(home, "STRUCTURE.md"));
    expect(check.afterCommand()).toBe("");
    expect(fs.existsSync(path.join(home, "STRUCTURE.md"))).toBe(false);
  });

  it("G5 held 를 못 읽으면 그 명령은 확인하지 않는다 — 경고, 빈 문자열, 던지지 않음", () => {
    const check = guard({
      held: () => {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      },
    }).beforeCommand();
    fs.rmSync(path.join(home, "memory.md"));
    expect(check.afterCommand()).toBe("");
    expect(fs.existsSync(path.join(home, "memory.md"))).toBe(false);
    expect(events("project.skeleton_guard.held_unreadable")).toHaveLength(1);
  });

  it("G6 되돌리기가 실패하면 알림에 못 되돌린 항목, 오류 로그, 던지지 않음", () => {
    const point = new SkeletonRestorePoint({ home, pointDir: path.join(root, "state", "pt"), logger });
    vi.spyOn(point, "copyBack").mockImplementation(() => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });
    const check = guard({ point }).beforeCommand();
    fs.rmSync(path.join(home, "memory/logs/x.md"));
    const line = check.afterCommand();
    expect(line).toContain("memory/logs/x.md");
    expect(line).toContain("could not be put back");
    expect(events("project.skeleton.restore_failed")).toHaveLength(1);
  });

  it("G7 지점 잡기가 던지면 before 는 던지지 않고 로그, after 는 빈 문자열", () => {
    const point = new SkeletonRestorePoint({ home, pointDir: path.join(root, "state", "pt"), logger });
    vi.spyOn(point, "take").mockImplementation(() => {
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    });
    const check = guard({ point }).beforeCommand();
    expect(check.afterCommand()).toBe("");
    expect(events("project.skeleton_guard.point_failed")).toHaveLength(1);
  });

  it("G8 집이 없으면(프로젝트 삭제 중) 아무것도 하지 않는다", () => {
    const restore = recordingRestore();
    const check = guard({ restore }).beforeCommand();
    fs.rmSync(home, { recursive: true, force: true });
    expect(check.afterCommand()).toBe("");
    expect(fs.existsSync(home)).toBe(false);
    expect(restore.mock.calls).toEqual([]);
  });

  it("G9 held 는 명령마다 읽는다 — 사이에 바뀌면 다음 명령에 반영", () => {
    let held: readonly string[] = ["STRUCTURE.md"];
    const heldNames = vi.fn(() => held);
    const g = guard({ held: heldNames });
    g.beforeCommand().afterCommand();
    held = [];
    const check = g.beforeCommand();
    fs.rmSync(path.join(home, "STRUCTURE.md"));
    expect(check.afterCommand()).toContain("STRUCTURE.md");
    expect(heldNames).toHaveBeenCalledTimes(2);
  });

  it("afterCommand 는 한 번만 되돌린다", () => {
    const restore = recordingRestore();
    const check = guard({ restore }).beforeCommand();
    fs.rmSync(path.join(home, "memory.md"));
    check.afterCommand();
    fs.rmSync(path.join(home, "memory.md"));
    expect(check.afterCommand()).toBe("");
    expect(restore.mock.calls).toHaveLength(1);
  });
});

describe("createSkeletonGuard — 명령 전 내용과 링크 (T-1769)", () => {
  const CHANGED = "content changed during the command";
  const TAKE_OUT = "the copy you made is still where you put it";
  const at = (rel: string): string => path.join(home, rel);
  const text = (rel: string): string => fs.readFileSync(at(rel), "utf8");
  const emptyAndRemove = (rel: string): void => {
    fs.truncateSync(at(rel));
    fs.rmSync(at(rel));
  };

  it.each([...MANAGED_FILE_NAMES])("G10 비운 뒤 지운 %s 는 capture 가 돌려준 칸의 내용으로 돌아온다", (file) => {
    write(file, "before\n");
    const restore = recordingRestore();
    const originals = fakeOriginals({ [file]: "before\n" });
    const held = ["docs"];
    const check = guard({ restore, originals, held: () => held }).beforeCommand("r1");
    emptyAndRemove(file);
    const line = check.afterCommand();
    expect(originals.capture.mock.calls).toEqual([["r1", "p", held]]);
    expect(restore.mock.calls).toEqual([["p", file, "before\n", "skeleton-restore"]]);
    expect(text(file)).toBe("before\n");
    expect(line).not.toContain(CHANGED);
    expect(events("project.skeleton.original_missing")).toHaveLength(0);
  });

  const MISSING: [string, string | undefined, Partial<Record<ManagedFile, string | null>>][] = [
    ["runId 가 없으면", undefined, { "memory.md": "unused" }],
    ["칸에 그 파일이 없으면", "r1", {}],
    ["칸의 값이 null 이면", "r1", { "memory.md": null }],
  ];

  it.each(MISSING)("G11 %s 지점 내용으로 되돌리고 경고·changed 로 드러낸다", (_name, runId, slot) => {
    const restore = recordingRestore();
    const originals = fakeOriginals(slot);
    const check = guard({ restore, originals }).beforeCommand(runId);
    emptyAndRemove("memory.md");
    const line = check.afterCommand();
    expect(restore.mock.calls).toEqual([["p", "memory.md", "", "skeleton-restore"]]);
    expect(events("project.skeleton.original_missing")).toEqual([
      ["project.skeleton.original_missing", { projectId: "p", file: "memory.md" }],
    ]);
    expect(line.slice(line.indexOf(CHANGED))).toContain("memory.md");
    expect(line).toContain(CHANGED);
    expect(originals.capture).toHaveBeenCalledTimes(runId === undefined ? 0 : 1);
  });

  it.each(MISSING)("G12 %s — 지우기만 했으면 명령 전 내용으로 돌아오고 changed 는 없다", (_name, runId, slot) => {
    const check = guard({ originals: fakeOriginals(slot) }).beforeCommand(runId);
    fs.rmSync(at("memory.md"));
    const line = check.afterCommand();
    expect(text("memory.md")).toBe("facts\n");
    expect(events("project.skeleton.original_missing")).toHaveLength(1);
    expect(line).not.toContain(CHANGED);
  });

  it.each(["비운 뒤·지우기 전", "지운 뒤"])("G13 같은 runId 의 다음 호출이 %s에 끼어도 앞 호출이 쥔 칸으로 돌아온다", (when) => {
    const g = guard({ originals: fakeOriginals({ "memory.md": "facts\n" }, { "memory.md": "" }) });
    const first = g.beforeCommand("r1");
    fs.truncateSync(at("memory.md"));
    if (when === "지운 뒤") fs.rmSync(at("memory.md"));
    g.beforeCommand("r1");
    fs.rmSync(at("memory.md"), { force: true });
    const line = first.afterCommand();
    expect(text("memory.md")).toBe("facts\n");
    expect(line).toContain("put back at their own paths: memory.md");
    expect(line).not.toContain(CHANGED);
    expect(events("project.skeleton.original_missing")).toHaveLength(0);
  });

  it("G14 held 읽기가 던지면 확인도 capture 도 하지 않는다", () => {
    const originals = fakeOriginals({ "memory.md": "facts\n" });
    const check = guard({
      originals,
      held: () => {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      },
    }).beforeCommand("r1");
    emptyAndRemove("memory.md");
    expect(check.afterCommand()).toBe("");
    expect(originals.capture).not.toHaveBeenCalled();
    expect(fs.existsSync(at("memory.md"))).toBe(false);
    expect(events("project.skeleton_guard.held_unreadable")).toHaveLength(1);
  });

  it.each([
    ["undefined(held 없음)", undefined, []],
    ["STRUCTURE.md", ["STRUCTURE.md"], ["STRUCTURE.md"]],
  ])("G14 held 가 %s 이면 확인하고 capture 에 그 held 를 넘긴다", (_name, held, passed) => {
    const originals = fakeOriginals({ "memory.md": "facts\n" });
    const check = guard({ originals, held: () => held }).beforeCommand("r1");
    emptyAndRemove("memory.md");
    const line = check.afterCommand();
    expect(originals.capture.mock.calls).toEqual([["r1", "p", passed]]);
    expect(text("memory.md")).toBe("facts\n");
    expect(line).toContain("put back at their own paths: memory.md");
    expect(events("project.skeleton_guard.held_unreadable")).toHaveLength(0);
    expect(events("project.skeleton.original_missing")).toHaveLength(0);
  });

  it("G15 링크를 걷지 못하면 그 폴더와 아래를 시도하지 않는다 — 링크 너머는 그대로", () => {
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    const point = newPoint();
    const check = guard({ point }).beforeCommand("r1");
    fs.rmSync(at("memory"), { recursive: true });
    fs.symlinkSync(outside, at("memory"));
    vi.spyOn(point, "removeLink").mockImplementation(() => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });
    const makeFolder = vi.spyOn(point, "makeFolder");
    const copyBack = vi.spyOn(point, "copyBack");
    const line = check.afterCommand();
    expect(makeFolder).not.toHaveBeenCalled();
    expect(copyBack).not.toHaveBeenCalled();
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(line).toContain("could not be put back: memory/, memory/logs/, memory/logs/x.md");
    expect(line).not.toContain("put back at their own paths");
  });

  it("G16 되돌리지 못한 파일은 changed·takeOut 에 나오지 않는다", () => {
    write("archive/a.md", "a\n");
    write("archive/b.md", "b\n");
    const point = newPoint();
    const failing = new Set(["memory/logs/x.md", "archive/a.md"]);
    const copyBack = point.copyBack.bind(point);
    vi.spyOn(point, "copyBack").mockImplementation((entry) => {
      if (failing.has(entry)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      copyBack(entry);
    });
    const check = guard({ point }).beforeCommand("r1");
    emptyAndRemove("memory/logs/x.md");
    fs.rmSync(at("archive/a.md"));
    fs.rmSync(at("archive/b.md"));
    const line = check.afterCommand();
    expect(line).toContain("could not be put back: archive/a.md, memory/logs/x.md");
    expect(line).not.toContain(CHANGED);
    expect(line).toContain(TAKE_OUT);
    expect(line).toContain("put back in archive/: archive/b.md (");

    failing.add("archive/b.md");
    const second = guard({ point }).beforeCommand("r1");
    fs.rmSync(at("archive/b.md"));
    expect(second.afterCommand()).not.toContain(TAKE_OUT);
  });
});

describe("createSkeletonGuard — 옮기기 알림의 등록과 해제 (T-1776)", () => {
  const at = (rel: string): string => path.join(home, rel);
  const fail = (code: string) => (): never => {
    throw Object.assign(new Error(code), { code });
  };

  it.each<[string, () => void]>([
    ["바뀐 것이 없을 때", () => {}],
    ["파일을 되돌릴 때", () => fs.rmSync(at("memory/logs/x.md"))],
  ])("AT-G1 %s 확인하는 동안만 등록돼 있다", (_name, change) => {
    const check = guard().beforeCommand();
    expect(declaredMoves.watching).toBe(1);
    change();
    check.afterCommand();
    expect(declaredMoves.watching).toBe(0);
    check.afterCommand();
    expect(declaredMoves.watching).toBe(0);
    expect(fs.existsSync(at("memory/logs/x.md"))).toBe(true);
  });

  it("AT-G2 held 를 못 읽으면 등록이 남지 않는다", () => {
    const check = guard({ held: fail("EIO") }).beforeCommand();
    expect(declaredMoves.watching).toBe(0);
    expect(check.afterCommand()).toBe("");
    expect(events("project.skeleton_guard.held_unreadable")).toHaveLength(1);
  });

  it("AT-G3 지점을 못 잡으면 등록이 남지 않는다", () => {
    const point = newPoint();
    vi.spyOn(point, "take").mockImplementation(fail("ENOSPC"));
    const check = guard({ point }).beforeCommand();
    expect(declaredMoves.watching).toBe(0);
    expect(check.afterCommand()).toBe("");
  });

  it("AT-G4 원본을 잡다가 예상 밖으로 던져도 등록이 남지 않는다", () => {
    const originals = { capture: vi.fn(fail("EIO")) };
    try {
      guard({ originals }).beforeCommand("r1").afterCommand();
    } catch (error) {
      expect(error).toMatchObject({ code: "EIO" });
    }
    expect(originals.capture).toHaveBeenCalledTimes(1);
    expect(declaredMoves.watching).toBe(0);
  });

  it.each(["restore", "copyBack"])("AT-G5 %s 가 던져도 확인은 던지지 않고 등록이 풀린다", (step) => {
    const point = newPoint();
    if (step === "copyBack") vi.spyOn(point, "copyBack").mockImplementation(fail("ENOSPC"));
    const check = guard({ point, ...(step === "restore" ? { restore: fail("ENOSPC") } : {}) }).beforeCommand();
    const target = step === "restore" ? "memory.md" : "memory/logs/x.md";
    fs.rmSync(at(target));
    expect(check.afterCommand()).toContain(`could not be put back: ${target}`);
    expect(events("project.skeleton.restore_failed")).toHaveLength(1);
    expect(declaredMoves.watching).toBe(0);
  });

  it("AT-G6 알림을 읽다가 던져도 확인은 던지지 않고 등록을 푼다", () => {
    const end = vi.fn();
    const check = guard({ declaredMoves: { begin: () => ({ moves: fail("EIO"), end }) } }).beforeCommand();
    expect(check.afterCommand()).toBe("");
    expect(end).toHaveBeenCalled();
    expect(events("project.skeleton_guard.check_failed")).toHaveLength(1);
  });

  it("AT-G7 되돌리는 동안에는 아직 등록돼 있다", () => {
    const during: number[] = [];
    const restore: RestoreManagedFile = (_projectId, file, content) => {
      during.push(declaredMoves.watching);
      fs.writeFileSync(at(file), content);
    };
    const check = guard({ restore }).beforeCommand();
    fs.rmSync(at("memory.md"));
    check.afterCommand();
    expect(during).toEqual([1]);
    expect(declaredMoves.watching).toBe(0);
  });

  it("AT-G8 지점을 잡은 직후의 옮기기도 놓치지 않는다 — 등록이 먼저다", () => {
    write("archive/a.md", "archived\n");
    const point = newPoint();
    const take = point.take.bind(point);
    vi.spyOn(point, "take").mockImplementation((scope) => {
      const entries = take(scope);
      fs.renameSync(at("archive/a.md"), at("a-moved"));
      declaredMoves.entryMoved("p", "archive/a.md", "a-moved", "file");
      return entries;
    });
    const check = guard({ point }).beforeCommand();
    expect(check.afterCommand()).toBe("");
    expect(fs.existsSync(at("archive/a.md"))).toBe(false);
  });

  it("AT-A4 declaredMoves 를 빼면 컴파일되지 않는다", () => {
    const missing = (options: Omit<Parameters<typeof createSkeletonGuard>[0], "declaredMoves">) =>
      // @ts-expect-error declaredMoves 는 필수다 — 빠지면 조용히 예전 동작으로 돌아간다
      createSkeletonGuard(options);
    expect(missing).toBeTypeOf("function");
  });
});
