import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMoveFileTool } from "../../../src/adapters/tools/fs/move-file-tool.js";
import { DeclaredMoves } from "../../../src/app/projects/declared-moves.js";
import { StructureReviewService } from "../../../src/app/projects/structure-review-service.js";
import { createSkeletonGuard } from "../../../src/app/projects/skeleton-guard.js";
import { CommandOriginals } from "../../../src/app/projects/command-originals.js";
import { MANAGED_FILE_NAMES } from "../../../src/core/projects/file-contracts.js";
import type { RestoreManagedFile } from "../../../src/app/projects/managed-file-restore.js";
import { createRetentionJob } from "../../../src/app/system-jobs/jobs/retention.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { HomeMover } from "../../../src/platform/projects/home-mover.js";
import { StructureReviewStore } from "../../../src/platform/projects/structure-review-store.js";
import { SkeletonRestorePoint, skeletonPointFolderName } from "../../../src/platform/projects/skeleton-restore-point.js";
import { createRetentionFiles } from "../../../src/platform/system-jobs/retention-files.js";
import type { SkeletonGuard } from "../../../src/contracts/projects/skeleton-guard.js";
import { writeFileAtomic } from "../../../src/platform/fs/atomic.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";
import { toolRegistryForTest } from "../../helpers/test-tool-registry.js";
import { BIN, resolveBin } from "../../helpers/git-env.js";

/**
 * 명령 뒤 뼈대 확인이 **명령 모양과 무관하게** 같은 결과를 내는지(T-1741). 실제 `bash -c` 로 돌리고 guard 에는 명령 글을
 * 넘기지 않는다. 커널 격리는 없다 — 확인은 sponge 프로세스에서 돌아 커널과 무관하다(커널 안 실행은 TC-HARN-04).
 */
const HAS_PYTHON = spawnSync(resolveBin("python3"), ["-c", "pass"]).status === 0;
const HAS_GIT = spawnSync(BIN.git, ["--version"]).status === 0;

let root: string;
let home: string;
let guard: SkeletonGuard;
/** 확인·도구·구조 점검이 함께 받는 객체(T-1776). 프로젝트 이름이 곧 폴더 이름이다. */
let declaredMoves: DeclaredMoves;

const SHELL_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: os.tmpdir(),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function write(rel: string, content: string): void {
  const target = path.join(home, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

const read = (rel: string): string => fs.readFileSync(path.join(home, rel), "utf8");
const exists = (rel: string): boolean => fs.existsSync(path.join(home, rel));

/** One bash command with the guard around it, as the bash tool runs it. */
function run(command: string): string {
  const check = guard.beforeCommand("r1");
  spawnSync(BIN.bash, ["-c", command], { cwd: home, env: SHELL_ENV, stdio: "ignore" });
  return check.afterCommand();
}

const restore: RestoreManagedFile = (_projectId, file, content) => writeFileAtomic(path.join(home, file), content);

beforeEach(() => {
  root = makeTempDir("sponge-skel-shell-");
  home = path.join(root, "projects", "p");
  write("PROJECT.md", "# p\n");
  write("memory.md", "facts\n");
  write("todo.md", "todo\n");
  write("memory/logs/2026-11-01.md", "log1\n");
  write("memory/logs/2026-11-02.md", "log2\n");
  write("memory/summary/2026-11-01.md", "sum\n");
  write("archive/a.md", "archived\n");
  write("skills/s/SKILL.md", "skill\n");
  fs.mkdirSync(path.join(home, "work"));
  fs.mkdirSync(path.join(home, "docs"));
  const logger = makeLogger();
  declaredMoves = new DeclaredMoves({ homeOf: (id) => path.join(root, "projects", id), logger });
  guard = createSkeletonGuard({
    projectId: "p",
    point: new SkeletonRestorePoint({ home, pointDir: path.join(root, "state", "pt"), logger }),
    heldNames: () => [],
    restore,
    originals: new CommandOriginals({
      store: {
        readProjectFile: (_projectId, file) => (exists(file) ? read(file) : undefined),
      },
      logger,
    }),
    declaredMoves,
    logger,
  });
});
afterEach(() => cleanupDir(root));

describe("명령 뒤 뼈대 확인 — 실제 셸 모양", () => {
  it.skipIf(!HAS_PYTHON)("S1 WM-03 python 으로 지워도 memory.md 가 같은 내용으로 제자리", () => {
    const line = run(`python3 -c "import os; os.unlink('memory.md')"`);
    expect(read("memory.md")).toBe("facts\n");
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toContain("memory.md");
  });

  it("S2 WM-03 find -delete 뒤 memory/ 아래 모든 파일이 제자리", () => {
    run("find memory -name '*.md' -delete");
    expect(read("memory/logs/2026-11-01.md")).toBe("log1\n");
    expect(read("memory/logs/2026-11-02.md")).toBe("log2\n");
    expect(read("memory/summary/2026-11-01.md")).toBe("sum\n");
  });

  it("S3 WM-03 cd 뒤 상대 경로로 지워도 일일 로그가 제자리", () => {
    const line = run("cd memory/logs && rm *.md");
    expect(read("memory/logs/2026-11-01.md")).toBe("log1\n");
    expect(read("memory/logs/2026-11-02.md")).toBe("log2\n");
    expect(line).not.toBe("");
  });

  it.skipIf(!HAS_GIT)("S4 WM-03 git rm·변수 뒤 rm·mv 로 옮겨도 제자리 — 옮겨 간 것은 남고 별개 파일", () => {
    run("git init -q && git add -A && git rm -q todo.md");
    expect(read("todo.md")).toBe("todo\n");
    run('f=todo.md; rm "$f"');
    expect(read("todo.md")).toBe("todo\n");
    const line = run("mv memory.md work/");
    expect(read("memory.md")).toBe("facts\n");
    expect(read("work/memory.md")).toBe("facts\n");
    expect(fs.statSync(path.join(home, "memory.md")).ino).not.toBe(fs.statSync(path.join(home, "work/memory.md")).ino);
    fs.appendFileSync(path.join(home, "work/memory.md"), "more\n");
    expect(read("memory.md")).toBe("facts\n");
    expect(line).toContain("memory.md");
  });

  it("S5 archive 에서 mv 로 꺼내면 되돌리고 옮겨 간 파일도 남는다 — 알림이 move_file 을 말한다 (D61)", () => {
    const line = run("mv archive/a.md docs/");
    expect(read("archive/a.md")).toBe("archived\n");
    expect(read("docs/a.md")).toBe("archived\n");
    expect(fs.statSync(path.join(home, "archive/a.md")).ino).not.toBe(fs.statSync(path.join(home, "docs/a.md")).ino);
    expect(line).toContain("archive/a.md");
    expect(line).toContain("move_file");
    fs.appendFileSync(path.join(home, "docs/a.md"), "more\n");
    expect(read("archive/a.md")).toBe("archived\n");
  });

  it("S6 archive 안을 지우면 되돌린다 — 파일 하나도, 폴더째도", () => {
    run("rm archive/a.md");
    expect(read("archive/a.md")).toBe("archived\n");
    run("rm -rf archive");
    expect(read("archive/a.md")).toBe("archived\n");
  });

  it("S7 명령 사이에 sponge 가 이름 바꿔 저장한 뒤 지우면 바뀐 뒤 내용이 돌아온다", () => {
    run("true");
    writeFileAtomic(path.join(home, "memory.md"), "distilled\n");
    run("rm memory.md");
    expect(read("memory.md")).toBe("distilled\n");
  });

  it.skipIf(!HAS_PYTHON)("S8 WM-03 내용 고치기는 되돌리지 않는다 — sed -i·os.replace", () => {
    expect(run("sed -i.bak 's/facts/edited/' memory.md && rm memory.md.bak")).toBe("");
    expect(read("memory.md")).toBe("edited\n");
    expect(run(`python3 -c "import os; open('t','w').write('x'); os.replace('t','memory.md')"`)).toBe("");
    expect(read("memory.md")).toBe("x");
  });

  it("S9 memory 폴더를 옮기면 폴더와 그 아래가 제자리, 옮겨 간 것도 남는다", () => {
    run("mv memory old-memory");
    expect(read("memory/logs/2026-11-01.md")).toBe("log1\n");
    expect(read("memory/summary/2026-11-01.md")).toBe("sum\n");
    expect(read("old-memory/logs/2026-11-01.md")).toBe("log1\n");
  });

  it("S10 archive 폴더째 옮기면 안 파일까지 돌아오고 옮겨 간 것도 남는다 (D61)", () => {
    const line = run("mv archive x");
    expect(read("archive/a.md")).toBe("archived\n");
    expect(read("x/a.md")).toBe("archived\n");
    expect(line).toContain("archive/a.md");
  });

  it("S11 skills 를 지우면 폴더만 다시 생기고 스킬 파일은 되살리지 않는다", () => {
    run("rm -rf skills");
    expect(fs.statSync(path.join(home, "skills")).isDirectory()).toBe(true);
    expect(exists("skills/s/SKILL.md")).toBe(false);
  });

  it("S12 WM-03 펼침 상한을 넘은 갈래 안의 memory 를 지워도 그 아래 파일이 제자리 (한계 L9 의 받침)", () => {
    const line = run(`rm -rf p${"{a,b}".repeat(9)} {x,memory}`);
    expect(read("memory/logs/2026-11-01.md")).toBe("log1\n");
    expect(read("memory/logs/2026-11-02.md")).toBe("log2\n");
    expect(read("memory/summary/2026-11-01.md")).toBe("sum\n");
    expect(line).toContain("memory/");
  });

  const CHANGED = "content changed during the command";
  const isFile = (rel: string): boolean => fs.lstatSync(path.join(home, rel)).isFile();
  const isFolder = (rel: string): boolean => fs.lstatSync(path.join(home, rel)).isDirectory();

  it("S13 WM-03 T-1769 폴더를 옮기고 링크를 두면 진짜 폴더가 같은 내용으로 돌아오고 링크 대상은 그대로다", () => {
    const moved = path.join(root, "projects", "moved");
    run("mv memory ../moved && ln -s ../moved memory");
    expect(isFolder("memory")).toBe(true);
    expect(read("memory/logs/2026-11-01.md")).toBe("log1\n");
    expect(read("memory/logs/2026-11-02.md")).toBe("log2\n");
    expect(read("memory/summary/2026-11-01.md")).toBe("sum\n");
    expect(fs.readdirSync(moved).sort()).toEqual(["logs", "summary"]);
    expect(fs.readdirSync(path.join(moved, "logs")).sort()).toEqual(["2026-11-01.md", "2026-11-02.md"]);
    expect(fs.readFileSync(path.join(moved, "logs/2026-11-01.md"), "utf8")).toBe("log1\n");

    const movedLogs = path.join(root, "projects", "moved-logs");
    run("mv memory/logs ../moved-logs && ln -s ../../moved-logs memory/logs");
    expect(isFolder("memory/logs")).toBe(true);
    expect(read("memory/logs/2026-11-02.md")).toBe("log2\n");
    expect(fs.readdirSync(movedLogs).sort()).toEqual(["2026-11-01.md", "2026-11-02.md"]);
    expect(fs.readFileSync(path.join(movedLogs, "2026-11-02.md"), "utf8")).toBe("log2\n");
  });

  it.each([
    ["memory.md", "docs/x.md", "facts\n"],
    ["memory/logs/2026-11-01.md", "../../docs/x.md", "log1\n"],
    ["memory.md", "nowhere", "facts\n"],
  ])("S14 WM-03 T-1769 %s 자리에 둔 링크(%s)를 걷고 파일이 돌아온다", (rel, target, content) => {
    write("docs/x.md", "other\n");
    run(`rm ${rel} && ln -s ${target} ${rel}`);
    expect(isFile(rel)).toBe(true);
    expect(read(rel)).toBe(content);
    expect(read("docs/x.md")).toBe("other\n");
    expect(exists("nowhere")).toBe(false);
  });

  it("S15 T-1769 파일↔폴더로 바뀐 자리는 덮지 않고 되돌리지 못했다고 알린다", () => {
    const asFolder = run("rm memory.md && mkdir memory.md && echo n > memory.md/n");
    expect(read("memory.md/n")).toBe("n\n");
    expect(asFolder).toContain("could not be put back: memory.md (");
    const asFile = run("rm -r memory && echo n > memory");
    expect(read("memory")).toBe("n\n");
    expect(asFile).toContain("could not be put back: memory (");
    expect(asFile).not.toContain("2026-11-01.md");
  });

  it("S16 T-1769 archive 에서 꺼낸 자리에 둔 링크는 걷고 파일이 돌아온다 (D61)", () => {
    const line = run("mv archive/a.md docs/a.md && ln -s ../docs/a.md archive/a.md");
    expect(isFile("archive/a.md")).toBe(true);
    expect(read("archive/a.md")).toBe("archived\n");
    expect(read("docs/a.md")).toBe("archived\n");
    expect(line).toContain("archive/a.md");
  });

  it("S16 T-1769 archive 에서 꺼낸 자리에 새로 둔 파일은 그대로다", () => {
    expect(run("mv archive/a.md docs/a.md && echo new > archive/a.md")).toBe("");
    expect(read("docs/a.md")).toBe("archived\n");
    expect(read("archive/a.md")).toBe("new\n");
  });

  it("S17 WM-03 T-1769 복사한 뒤 지운 archive 파일은 돌아오고 알림이 사본을 말한다", () => {
    const line = run("cp archive/a.md docs/a.md && rm archive/a.md");
    expect(read("archive/a.md")).toBe("archived\n");
    expect(read("docs/a.md")).toBe("archived\n");
    expect(line).toContain("the copy you made is still where you put it");
  });

  it.each([...MANAGED_FILE_NAMES])("S18 WM-03 T-1769 비운 뒤 지운 %s 는 명령 전 내용으로 돌아온다", (file) => {
    write(file, `before ${file}\n`);
    const line = run(`: > ${file}; rm ${file}`);
    expect(read(file)).toBe(`before ${file}\n`);
    expect(line).toContain(file);
    expect(line).not.toContain(CHANGED);
  });

  it("S18 WM-03 T-1769 비운 뒤 지운 일일 로그는 0바이트로 돌아오고 알림이 바뀌었다고 말한다", () => {
    const line = run(": > memory/logs/2026-11-01.md; rm memory/logs/2026-11-01.md");
    expect(read("memory/logs/2026-11-01.md")).toBe("");
    expect(line).toContain(CHANGED);
    expect(line.slice(line.indexOf(CHANGED))).toContain("memory/logs/2026-11-01.md");
  });

  it("S19 WM-03 T-1769 내용을 고치기만 하면 그대로 두고 알리지 않는다", () => {
    expect(run("echo more >> memory.md; echo more >> memory/logs/2026-11-01.md")).toBe("");
    expect(read("memory.md")).toBe("facts\nmore\n");
    expect(read("memory/logs/2026-11-01.md")).toBe("log1\nmore\n");
  });

  it("execFileSync 대조 — 확인 없이는 실제로 지워진다(셸이 진짜 지우는지)", () => {
    execFileSync(BIN.bash, ["-c", "rm memory.md"], { cwd: home });
    expect(exists("memory.md")).toBe(false);
  });
});

describe("archive 에서 꺼내기 — 도구만 (T-1771, D61)", () => {
  /** The real tool, outside any command. */
  const moveFile = async (from: string, to: string): Promise<unknown> =>
    toolRegistryForTest([createMoveFileTool(home, undefined, declaredMoves)]).executeTool("move_file", { from, to });

  const guardWith = (options: {
    readonly link?: (from: string, to: string) => void;
    readonly held?: readonly string[];
    readonly logger?: ReturnType<typeof makeLogger>;
    readonly failCopyBack?: boolean;
  }): SkeletonGuard => {
    const logger = options.logger ?? makeLogger();
    const point = new SkeletonRestorePoint({
      home,
      pointDir: path.join(root, "state", "pt2"),
      logger,
      ...(options.link === undefined ? {} : { link: options.link }),
    });
    if (options.failCopyBack === true) {
      point.copyBack = () => {
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      };
    }
    return createSkeletonGuard({
      projectId: "p",
      point,
      heldNames: () => options.held ?? [],
      restore,
      originals: new CommandOriginals({
        store: { readProjectFile: (_projectId, file) => (exists(file) ? read(file) : undefined) },
        logger,
      }),
      declaredMoves,
      logger,
    });
  };

  it("MF-1 빈 폴더를 지우거나 옮겨도 하위 폴더까지 돌아온다", () => {
    fs.mkdirSync(path.join(home, "archive/empty/sub"), { recursive: true });
    run("rm -r archive/empty");
    expect(fs.statSync(path.join(home, "archive/empty/sub")).isDirectory()).toBe(true);
    run("mv archive/empty work/");
    expect(fs.statSync(path.join(home, "archive/empty/sub")).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(home, "work/empty/sub")).isDirectory()).toBe(true);
  });

  it.each([
    { name: "mv", command: "mv archive/d/b.md work/b.md", moved: "work/b.md", copied: false },
    { name: "cp 뒤 rm", command: "cp archive/d/b.md work/b.md && rm archive/d/b.md", moved: "work/b.md", copied: false },
    { name: "사본 지점에서 mv", command: "mv archive/d/b.md work/b.md", moved: "work/b.md", copied: true },
    { name: "폴더째 mv", command: "mv archive/d work/d", moved: "work/d/b.md", copied: false },
  ])("MF-2 $name 로 꺼내도 결과가 같다", ({ command, moved, copied }) => {
    write("archive/d/b.md", "kept\n");
    if (copied) {
      guard = guardWith({
        link: () => {
          throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
        },
      });
    }
    const line = run(command);
    expect(read("archive/d/b.md")).toBe("kept\n");
    expect(read(moved)).toBe("kept\n");
    expect(line).toContain("archive/d/b.md");
    expect(line).toContain("move_file");
  });

  it("MF-3 명령 밖에서 move_file 로 꺼낸 파일은 다음 명령들이 되돌리지 않는다", async () => {
    run("true");
    await moveFile("archive/a.md", "docs/a.md");
    expect(run("true")).toBe("");
    expect(run("true")).toBe("");
    expect(exists("archive/a.md")).toBe(false);
    expect(read("docs/a.md")).toBe("archived\n");
  });

  it("MF-4 명령이 도는 동안 move_file 로 꺼내면 archive 에 다시 생기지 않고 알림도 없다 (T-1776)", async () => {
    const logger = makeLogger();
    guard = guardWith({ logger });
    const check = guard.beforeCommand("r1");
    await moveFile("archive/a.md", "docs/a.md");
    expect(check.afterCommand()).toBe("");
    expect(logger.warn.mock.calls.map(([event]) => event)).not.toContain("project.skeleton.restored");
    expect(exists("archive/a.md")).toBe(false);
    expect(read("docs/a.md")).toBe("archived\n");
  });

  it("MF-5 사용자가 든 archive 에서 mv 로 꺼내면 되돌리지 않는다", () => {
    guard = guardWith({ held: ["archive"] });
    expect(run("mv archive/a.md docs/a.md")).toBe("");
    expect(exists("archive/a.md")).toBe(false);
  });

  it("MF-6 되돌리지 못한 archive 파일은 알림과 로그에 드러나고 꺼내는 법 안내에는 없다", () => {
    const logger = makeLogger();
    guard = guardWith({ logger, failCopyBack: true });
    const line = run("mv archive/a.md docs/a.md");
    expect(line).toContain("could not be put back: archive/a.md");
    expect(line).not.toContain("move_file");
    expect(logger.error.mock.calls.map(([event]) => event)).toContain("project.skeleton.restore_failed");
  });
});

describe("명령 도중의 보존 정리 (T-1749)", () => {
  it("WM-03 SKP-15 명령 앞뒤 사이에 보존 정리가 돌아도 지운 memory.md 가 제자리 — 끝난 세션의 지점만 사라진다", async () => {
    const layout = dataLayout(root);
    const points = layout.projectState("p").skeletonRestoreDir;
    const key = "project:p:cli";
    const logger = makeLogger();
    const live = createSkeletonGuard({
      projectId: "p",
      point: new SkeletonRestorePoint({ home, pointDir: path.join(points, skeletonPointFolderName(key)), logger }),
      heldNames: () => [],
      restore,
      originals: new CommandOriginals({
        store: { readProjectFile: (_projectId, file) => (exists(file) ? read(file) : undefined) },
        logger,
      }),
      declaredMoves,
      logger,
    });
    const ended = path.join(points, skeletonPointFolderName("project:p:cli:ended"));
    fs.mkdirSync(ended, { recursive: true });
    const job = createRetentionJob({
      layout,
      files: createRetentionFiles(),
      history: { prune: () => 0 },
      listProjects: () => ["p"],
      liveSessionKeys: () => [key],
    });
    const ctx = {
      projectId: undefined,
      llm: () => {
        throw new Error("retention must not call the model");
      },
    };

    const check = live.beforeCommand("r1");
    const result = await job.run(ctx, new AbortController().signal);
    spawnSync(BIN.bash, ["-c", "rm memory.md && rm memory/logs/2026-11-01.md"], { cwd: home, env: SHELL_ENV, stdio: "ignore" });
    expect(exists("memory.md")).toBe(false);
    const line = check.afterCommand();

    expect(read("memory.md")).toBe("facts\n");
    expect(read("memory/logs/2026-11-01.md")).toBe("log1\n");
    expect(line).toContain("memory.md");
    expect(result.summary).toContain("1 restore points");
    expect(fs.existsSync(ended)).toBe(false);
  });
});

describe("명령이 도는 동안 sponge 가 꺼낸 것 (T-1776, D76)", () => {
  type Session = { readonly check: ReturnType<SkeletonGuard["beforeCommand"]>; readonly logger: MockLogger };

  /** 프로젝트의 세션 하나가 명령을 시작한다 — 지점은 세션마다 따로, 알림 객체는 하나. */
  const start = (session = "s1", projectId = "p"): Session => {
    const logger = makeLogger();
    const projectHome = path.join(root, "projects", projectId);
    const readIn = (file: string): string | undefined => {
      const target = path.join(projectHome, file);
      return fs.existsSync(target) ? fs.readFileSync(target, "utf8") : undefined;
    };
    const check = createSkeletonGuard({
      projectId,
      point: new SkeletonRestorePoint({
        home: projectHome,
        pointDir: path.join(root, "state", projectId, session),
        logger,
      }),
      heldNames: () => [],
      restore: (_id, file, content) => writeFileAtomic(path.join(projectHome, file), content),
      originals: new CommandOriginals({ store: { readProjectFile: (_id, file) => readIn(file) }, logger }),
      declaredMoves,
      logger,
    }).beforeCommand("r1");
    return { check, logger };
  };
  const shell = (command: string): void => {
    expect(spawnSync(BIN.bash, ["-c", command], { cwd: home, env: SHELL_ENV }).status, command).toBe(0);
  };
  const moveFile = async (from: string, to: string, fileMoved = declaredMoves): Promise<unknown> =>
    toolRegistryForTest([createMoveFileTool(home, undefined, fileMoved)]).executeTool("move_file", { from, to });
  const restoredLogs = (logger: MockLogger): unknown[] =>
    logger.warn.mock.calls.filter(([event]) => event === "project.skeleton.restored").map(([, fields]) => fields);

  afterEach(() => expect(declaredMoves.watching).toBe(0));

  it("AT-S1 같은 프로젝트의 다른 세션이 꺼낸 것도 되돌리지 않는다", async () => {
    const sessions = [start("s1"), start("s2")];
    await moveFile("archive/a.md", "docs/a.md");
    for (const { check, logger } of sessions) {
      expect(check.afterCommand()).toBe("");
      expect(restoredLogs(logger)).toEqual([]);
    }
    expect(exists("archive/a.md")).toBe(false);
    expect(read("docs/a.md")).toBe("archived\n");
  });

  it("AT-S2 한 확인이 끝난 뒤의 옮기기도 아직 도는 확인이 안다", async () => {
    write("archive/b.md", "b\n");
    const first = start("s1");
    const second = start("s2");
    await moveFile("archive/a.md", "docs/a.md");
    expect(first.check.afterCommand()).toBe("");
    await moveFile("archive/b.md", "docs/b.md");
    expect(second.check.afterCommand()).toBe("");
    expect(exists("archive/a.md") || exists("archive/b.md")).toBe(false);
  });

  it("WM-03 AT-S3 셸이 함께 지운 것만 되돌리고 알린다", async () => {
    write("archive/b.md", "b\n");
    const { check, logger } = start();
    await moveFile("archive/a.md", "docs/a.md");
    shell("rm archive/b.md memory.md memory/logs/2026-11-01.md");
    const line = check.afterCommand();
    expect(read("archive/b.md")).toBe("b\n");
    expect(read("memory.md")).toBe("facts\n");
    expect(read("memory/logs/2026-11-01.md")).toBe("log1\n");
    expect(exists("archive/a.md")).toBe(false);
    for (const name of ["archive/b.md", "memory.md", "memory/logs/2026-11-01.md"]) expect(line).toContain(name);
    expect(line).not.toContain("archive/a.md");
    expect(restoredLogs(logger)).toHaveLength(1);
    expect(JSON.stringify(restoredLogs(logger))).not.toContain("archive/a.md");
  });

  it("AT-S4 꺼낸 뒤 셸이 archive 를 통째로 지우면 꺼낸 파일만 빼고 돌아온다", async () => {
    write("archive/D/a.md", "a\n");
    write("archive/D/b.md", "b\n");
    const { check } = start();
    await moveFile("archive/D/a.md", "docs/Da.md");
    shell("rm -rf archive");
    check.afterCommand();
    expect(read("archive/D/b.md")).toBe("b\n");
    expect(read("archive/a.md")).toBe("archived\n");
    expect(exists("archive/D/a.md")).toBe(false);
  });

  it("AT-S5 꺼냈다가 다시 넣은 뒤 셸이 지우면 되돌린다", async () => {
    const { check } = start();
    await moveFile("archive/a.md", "docs/a.md");
    await moveFile("docs/a.md", "archive/a.md");
    shell("rm archive/a.md");
    expect(check.afterCommand()).toContain("archive/a.md");
    expect(read("archive/a.md")).toBe("archived\n");
  });

  it("AT-S6 폴더째 나간 뒤 다시 넣은 파일만 되돌린다 — 부모 폴더도 다시 생긴다", async () => {
    write("archive/D/x.md", "x\n");
    write("archive/D/y.md", "y\n");
    const { check } = start();
    expect(new HomeMover(home).move("archive/D", "work/D").ok).toBe(true);
    declaredMoves.entryMoved("p", "archive/D", "work/D", "dir");
    await moveFile("work/D/x.md", "archive/D/x.md");
    shell("rm -rf archive/D");
    const line = check.afterCommand();
    expect(read("archive/D/x.md")).toBe("x\n");
    expect(exists("archive/D/y.md")).toBe(false);
    expect(read("work/D/y.md")).toBe("y\n");
    expect(line).not.toContain("could not be put back");
  });

  it("AT-S7 move_file 이 실패했으면 셸이 지운 원본을 되돌린다", async () => {
    write("docs/a.md", "theirs\n");
    const { check } = start();
    await expect(moveFile("archive/a.md", "docs/a.md")).rejects.toThrow("already exists");
    shell("rm archive/a.md");
    expect(check.afterCommand()).toContain("archive/a.md");
    expect(read("archive/a.md")).toBe("archived\n");
    expect(read("docs/a.md")).toBe("theirs\n");
  });

  it("AT-S8 다른 프로젝트에서 꺼낸 것은 이 프로젝트의 확인에 영향이 없다", async () => {
    const q = path.join(root, "projects", "q");
    fs.mkdirSync(path.join(q, "archive"), { recursive: true });
    fs.writeFileSync(path.join(q, "archive/a.md"), "q\n");
    const inP = start("s1", "p");
    const inQ = start("s1", "q");
    await moveFile(path.join(q, "archive/a.md"), path.join(q, "a-out.md"));
    shell("rm archive/a.md");
    expect(inP.check.afterCommand()).toContain("archive/a.md");
    expect(inQ.check.afterCommand()).toBe("");
    expect(read("archive/a.md")).toBe("archived\n");
    expect(fs.existsSync(path.join(q, "archive/a.md"))).toBe(false);
  });

  it("AT-S12 옮긴 뒤 알리기 전에 확인이 돌면 지금처럼 되돌린다 — 사본이 남고 잃는 것은 없다", async () => {
    const { check } = start();
    let line = "";
    const late = new DeclaredMoves({ homeOf: () => home, logger: makeLogger() });
    late.fileMoved = (from, to) => {
      line = check.afterCommand();
      declaredMoves.fileMoved(from, to);
    };
    await moveFile("archive/a.md", "docs/a.md", late);
    expect(line).toContain("archive/a.md");
    expect(read("archive/a.md")).toBe("archived\n");
    expect(read("docs/a.md")).toBe("archived\n");
  });

  describe("구조 점검 되돌리기", () => {
    let store: StructureReviewStore;
    let service: StructureReviewService;

    beforeEach(() => {
      const logger = makeLogger();
      store = new StructureReviewStore({ layoutOf: (id) => dataLayout(root).projectStructureReview(id), logger });
      service = new StructureReviewService({
        store,
        moverFor: () => new HomeMover(home),
        readStructure: () => undefined,
        writeStructure: () => {},
        declaredMoves,
        now: () => new Date(2026, 10, 30, 12),
        locale: "ko",
        logger,
      });
    });

    /** 각 파일·폴더를 보관하는 제안을 저장하고 적용한다. 보관된 경로를 돌려준다. */
    const archiveAll = (...paths: string[]): string[] => {
      const mover = new HomeMover(home);
      store.writeProposal("p", {
        version: 1,
        createdAt: "2026-11-30T00:00:00.000Z",
        shownAt: "2026-11-30T00:00:00.000Z",
        ops: paths.map((target) => ({
          kind: "archive" as const,
          path: target,
          reason: "old",
          source: mover.fingerprint(target)!,
          dependsOn: [],
        })),
      });
      service.apply("p");
      const ops = store.readApplied("p")!.ops;
      expect(ops.map((entry) => entry.status)).toEqual(paths.map(() => "done"));
      return paths.map((target) => ops.find((entry) => entry.op.kind === "archive" && entry.op.path === target)!.dest!);
    };
    const createdFolders = (): string[] => store.readApplied("p")!.ops.flatMap((entry) => entry.createdDirs ?? []);

    it("WM-04 AT-S9 폴더째 되돌린 것도, 치운 빈 폴더도 다시 생기지 않는다", () => {
      write("old/sub/x.md", "x\n");
      const [dest] = archiveAll("old");
      const created = createdFolders();
      expect(created.length).toBeGreaterThan(0);
      const { check, logger } = start();
      service.undo("p");
      expect(created.some(exists)).toBe(false);
      expect(check.afterCommand()).toBe("");
      expect(restoredLogs(logger)).toEqual([]);
      expect(read("old/sub/x.md")).toBe("x\n");
      expect(exists(dest!)).toBe(false);
      expect(created.some(exists)).toBe(false);
      expect(read("archive/a.md")).toBe("archived\n");
    });

    /** `b` 를 셸이 지우고 되돌리기가 `a` 를 꺼내 빈 보관 폴더까지 치운 상태. */
    const undoAfterShellRemoved = () => {
      write("old/a.md", "a\n");
      write("old/b.md", "b\n");
      const [a, b] = archiveAll("old/a.md", "old/b.md");
      const folder = path.posix.dirname(b!);
      const session = start();
      shell(`rm '${b!}'`);
      service.undo("p");
      expect(exists(folder), "빈 보관 폴더를 치웠다").toBe(false);
      return { ...session, a: a!, b: b!, folder };
    };

    it("WM-04 AT-S10 셸이 지운 파일은 치운 빈 폴더 안이어도 돌아온다", () => {
      const { check, a, b } = undoAfterShellRemoved();
      expect(check.afterCommand()).toContain(b);
      expect(read(b)).toBe("b\n");
      expect(exists(a)).toBe(false);
      expect(read("old/a.md")).toBe("a\n");
      expect(exists("old/b.md")).toBe(false);
    });

    it("AT-S13 치운 폴더 자리에 둔 링크를 따라가지 않고 진짜 폴더로 되돌린다", () => {
      const { check, b, folder } = undoAfterShellRemoved();
      const outside = path.join(root, "outside");
      fs.mkdirSync(outside);
      shell(`mkdir -p '${path.posix.dirname(folder)}' && ln -s '${outside}' '${folder}'`);
      check.afterCommand();
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(fs.lstatSync(path.join(home, folder)).isDirectory()).toBe(true);
      expect(read(b)).toBe("b\n");
    });

    it("WM-04 AT-S11 되돌린 것을 다시 보관한 뒤 셸이 지우면 되돌린다", () => {
      write("old/a.md", "a\n");
      const [first] = archiveAll("old/a.md");
      const { check } = start();
      service.undo("p");
      expect(exists(first!)).toBe(false);
      const [second] = archiveAll("old/a.md");
      expect(second).toBe(first);
      shell(`rm '${second!}'`);
      expect(check.afterCommand()).toContain(second!);
      expect(read(second!)).toBe("a\n");
    });
  });
});
