/**
 * 빌드 식별 읽기 (T-1734·T-1744·T-1747·T-1751·T-1754) — PB-1~31.
 *
 * PB-1~3 과 PB-19 ① 은 git·파일 읽기를 가짜로 주입하고, 나머지는 임시 git 저장소에서 실제 git 을 돌린다(런타임 경로 모양의 작은 트리).
 * 실제 git 은 `BIN.git`·`GIT_ENV`(사용자 설정과 격리) 로 띄운다 — 판정 대상은 git 출력을 어떻게 해시하느냐이지 PATH 탐색이 아니다.
 */
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RUNTIME_PATHS,
  readBuildIdentity,
  type GitRunner,
} from "../../../src/platform/identity/build-identity.js";
import { BIN, GIT_ENV } from "../../helpers/git-env.js";
import { makeLogger } from "../../helpers/logger.js";

const VERSION = "0.3.0";

const realGit: GitRunner = (args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(BIN.git, [...args], { cwd, env: GIT_ENV, encoding: "buffer" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  return execFileSync(BIN.git, args, { cwd: dir, env: GIT_ENV, encoding: "utf-8" });
}

function write(dir: string, file: string, content: string | Buffer): void {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/** A committed tree shaped like an install: runtime paths, out-of-scope folders and the package config files. */
function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-id-"));
  temps.push(dir);
  git(dir, "init", "-q");
  write(dir, "src/a.ts", "export const a = 1;\n");
  write(dir, "src/keep.ts", "export const keep = 1;\n");
  write(dir, "bin/sponge.js", "// bin\n");
  write(dir, "skills/logo.png", Buffer.from([0, 1, 2, 3, 255]));
  // Outside the runtime paths since T-2091 removed the web dashboard.
  write(dir, "web/logo.png", Buffer.from([0, 1, 2, 3, 255]));
  write(dir, "docs/ko/guide.md", "# guide\n");
  write(dir, "package.json", '{ "version": "0.3.0" }\n');
  write(dir, "tsconfig.json", "{}\n");
  write(dir, "tsconfig.build.json", "{}\n");
  write(dir, "pnpm-workspace.yaml", "packages: []\n");
  write(dir, ".npmrc", "x=1\n");
  write(dir, "dev/x.md", "dev\n");
  write(dir, "test/x.test.ts", "// test\n");
  write(dir, ".gitignore", "src/ignored.log\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

function read(dir: string): Promise<string | undefined> {
  return readBuildIdentity({ packageRoot: dir, version: VERSION, run: realGit });
}

function head(dir: string): string {
  return git(dir, "rev-parse", "HEAD").trim();
}

/** Stages `files` (including deletions) and commits them; returns the new commit. */
function commit(dir: string, ...files: string[]): string {
  git(dir, "add", "-A", "--", ...files);
  git(dir, "commit", "-q", "-m", files.join(" "));
  return head(dir);
}

/** The identity of a clean tree whose runtime files were last changed by `sha`. */
const cleanAt = (sha: string): string => `${VERSION}+${sha.slice(0, 12)}`;

describe("readBuildIdentity — 가짜 git", () => {
  it("PB-1 패키지 루트에 .git 이 없으면(배포판) 패키지 버전 그대로이고 git 을 부르지 않는다", async () => {
    const calls: string[][] = [];
    const run: GitRunner = async (args) => {
      calls.push([...args]);
      return Buffer.from("");
    };
    const value = await readBuildIdentity({ packageRoot: "/pkg", version: VERSION, run, exists: () => false });
    expect(value).toBe(VERSION);
    expect(calls).toEqual([]);
  });

  it("PB-2 .git 이 있는데 git 이 실패하면(종료 코드≠0 · 명령 없음) undefined 와 warn 1회, 예외 없음", async () => {
    for (const failure of [Object.assign(new Error("exit 128"), { code: 128 }), Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" })]) {
      const logger = makeLogger();
      const value = await readBuildIdentity({
        packageRoot: "/pkg",
        version: VERSION,
        exists: () => true,
        run: async () => {
          throw failure;
        },
        logger,
      });
      expect(value).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]?.[0]).toBe("build.identity_unreadable");
      expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({ step: "log", packageRoot: "/pkg" });
    }
  });

  it("PB-3 추적 안 된 파일을 못 읽으면 일부만 해시한 값을 내지 않고 undefined + warn", async () => {
    const logger = makeLogger();
    const run: GitRunner = async (args) => {
      if (args[0] === "log") return Buffer.from("0123456789abcdef\n");
      if (args[0] === "diff") return Buffer.from("");
      return Buffer.from("src/new.ts\0");
    };
    const value = await readBuildIdentity({
      packageRoot: "/pkg",
      version: VERSION,
      exists: () => true,
      run,
      lstat: async () => ({ kind: "file", executable: false }),
      readFile: async () => {
        throw new Error("EACCES");
      },
      logger,
    });
    expect(value).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({ step: "read-files" });
  });
});

describe("readBuildIdentity — 실제 git", () => {
  it("PB-4 깨끗한 트리는 버전+커밋 12자", async () => {
    const dir = repo();
    const head = git(dir, "rev-parse", "HEAD").trim();
    expect(await read(dir)).toBe(`${VERSION}+${head.slice(0, 12)}`);
  });

  it("PB-5 같은 상태를 두 번 읽으면 같은 값이다 (깨끗함·고친 채 각각)", async () => {
    const dir = repo();
    expect(await read(dir)).toBe(await read(dir));
    write(dir, "src/a.ts", "export const a = 2;\n");
    write(dir, "src/new.ts", "new\n");
    expect(await read(dir)).toBe(await read(dir));
  });

  it("PB-6 src 추적 파일을 고치면 버전+커밋.지문 12자 — 깨끗한 값과 다르다", async () => {
    const dir = repo();
    const clean = await read(dir);
    const head = git(dir, "rev-parse", "HEAD").trim().slice(0, 12);
    write(dir, "src/a.ts", "export const a = 2;\n");
    const dirty = await read(dir);
    expect(dirty).toMatch(new RegExp(`^${VERSION.replaceAll(".", "\\.")}\\+${head}\\.[0-9a-f]{12}$`));
    expect(dirty).not.toBe(clean);
  });

  it("PB-7 수정을 되돌리면 깨끗한 값으로 돌아온다", async () => {
    const dir = repo();
    const clean = await read(dir);
    write(dir, "src/a.ts", "export const a = 2;\n");
    write(dir, "src/a.ts", "export const a = 1;\n");
    expect(await read(dir)).toBe(clean);
  });

  it("PB-8 dev/·test/ 수정과 추적 안 된 dev/ 파일은 값을 바꾸지 않는다", async () => {
    const dir = repo();
    const clean = await read(dir);
    write(dir, "dev/x.md", "changed\n");
    write(dir, "test/x.test.ts", "// changed\n");
    write(dir, "dev/new.md", "new\n");
    expect(await read(dir)).toBe(clean);
  });

  it("PB-9 추적 안 된 src 파일은 값을 바꾸고, 그 내용만 바꿔도 또 바뀌며, 무시된 파일은 바꾸지 않는다", async () => {
    const dir = repo();
    const clean = await read(dir);
    write(dir, "src/ignored.log", "ignored\n");
    expect(await read(dir)).toBe(clean);
    write(dir, "src/new.ts", "one\n");
    const first = await read(dir);
    expect(first).not.toBe(clean);
    write(dir, "src/new.ts", "two\n");
    const second = await read(dir);
    expect(second).not.toBe(first);
    expect(second).not.toBe(clean);
  });

  it("PB-10 src 삭제·skills 바이너리·package.json·docs·tsconfig.json 변경은 각각 값을 바꾸고, web/ 변경은 바꾸지 않는다", async () => {
    const outside = repo();
    const before = await read(outside);
    write(outside, "web/logo.png", Buffer.from([0, 1, 2, 4, 255]));
    expect(await read(outside)).toBe(before);

    const changes: Array<(dir: string) => void> = [
      (dir) => fs.rmSync(path.join(dir, "src/keep.ts")),
      (dir) => write(dir, "skills/logo.png", Buffer.from([0, 1, 2, 4, 255])),
      (dir) => write(dir, "package.json", '{ "version": "0.3.0", "x": 1 }\n'),
      (dir) => write(dir, "docs/ko/guide.md", "# guide 2\n"),
      (dir) => write(dir, "tsconfig.json", '{ "compilerOptions": {} }\n'),
    ];
    for (const change of changes) {
      const dir = repo();
      const clean = await read(dir);
      change(dir);
      expect(await read(dir)).not.toBe(clean);
    }
  });

  it("PB-11 추적 안 된 파일을 다른 순서로 만들어도 지문이 같다 (경로순)", async () => {
    const first = repo();
    write(first, "src/a2.ts", "a\n");
    write(first, "src/b2.ts", "b\n");
    const second = repo();
    write(second, "src/b2.ts", "b\n");
    write(second, "src/a2.ts", "a\n");
    const fp = (value: string | undefined): string | undefined => value?.split(".").pop();
    expect(fp(await read(first))).toBe(fp(await read(second)));
  });

  it("PB-12 RUNTIME_PATHS 는 실행이 읽는 경로 그대로다", () => {
    expect(new Set(RUNTIME_PATHS)).toEqual(
      new Set(["bin", "src", "skills", "prompts", "docs", "package.json", "pnpm-lock.yaml", "tsconfig.json"]),
    );
  });

  it("PB-13 실행이 읽지 않는 패키지 설정(tsconfig.build.json·pnpm-workspace.yaml·.npmrc) 수정은 값을 바꾸지 않는다", async () => {
    const dir = repo();
    const clean = await read(dir);
    write(dir, "tsconfig.build.json", '{ "x": 1 }\n');
    write(dir, "pnpm-workspace.yaml", "packages: [a]\n");
    write(dir, ".npmrc", "x=2\n");
    expect(await read(dir)).toBe(clean);
  });

  it("PB-14 실행 경로를 바꾼 커밋마다 값이 그 커밋으로 바뀐다", async () => {
    const dir = repo();
    // Each step edits the tree and returns the paths to commit.
    const changes: Array<() => string[]> = [
      () => {
        write(dir, "src/a.ts", "export const a = 2;\n");
        return ["src/a.ts"];
      },
      () => {
        fs.rmSync(path.join(dir, "src/keep.ts"));
        return ["src/keep.ts"];
      },
      () => {
        write(dir, "docs/ko/guide.md", "# guide 2\n");
        return ["docs/ko/guide.md"];
      },
      () => {
        write(dir, "package.json", '{ "version": "0.3.0", "x": 1 }\n');
        return ["package.json"];
      },
      () => {
        // A rename out of the runtime paths: git mv stages both sides, so only the destination needs adding.
        git(dir, "mv", "bin/sponge.js", "dev/sponge.js");
        return ["dev/sponge.js"];
      },
      () => {
        write(dir, "src/a.ts", "export const a = 3;\n");
        write(dir, "dev/x.md", "more\n");
        return ["src/a.ts", "dev/x.md"];
      },
    ];
    let previous = await read(dir);
    for (const change of changes) {
      const sha = commit(dir, ...change());
      const value = await read(dir);
      expect(value).toBe(cleanAt(sha));
      expect(value).not.toBe(previous);
      previous = value;
    }
  });

  it("PB-15 실행 경로를 바꾸지 않은 커밋(dev/·test/·범위 밖 설정·빈 커밋)은 값을 바꾸지 않는다 — 깨끗한 트리와 고친 트리", async () => {
    for (const dirty of [false, true]) {
      const dir = repo();
      const init = head(dir);
      if (dirty) {
        write(dir, "src/a.ts", "export const a = 2;\n");
        write(dir, "src/new.ts", "new\n");
      }
      const before = await read(dir);
      const commits: Array<() => void> = [
        () => {
          write(dir, "dev/x.md", "journal\n");
          commit(dir, "dev/x.md");
        },
        () => {
          write(dir, "test/x.test.ts", "// changed\n");
          commit(dir, "test/x.test.ts");
        },
        () => {
          write(dir, "tsconfig.build.json", '{ "x": 1 }\n');
          write(dir, ".npmrc", "x=2\n");
          commit(dir, "tsconfig.build.json", ".npmrc");
        },
        () => {
          git(dir, "commit", "-q", "--allow-empty", "-m", "empty");
        },
      ];
      for (const add of commits) {
        const previousHead = head(dir);
        add();
        expect(head(dir)).not.toBe(previousHead);
        expect(await read(dir)).toBe(before);
      }
      if (!dirty) {
        expect(before).toBe(cleanAt(init));
        expect(before).not.toBe(cleanAt(head(dir)));
      }
    }
  });

  it("PB-16 한쪽만 실행 경로를 바꾼 병합은 병합 커밋이 아니라 그 커밋이다 — 어느 가지에서 바꿨든", async () => {
    for (const runtimeSide of ["side", "main"] as const) {
      const dir = repo();
      const main = git(dir, "branch", "--show-current").trim();
      const changeRuntime = (): string => {
        write(dir, "src/a.ts", "export const a = 2;\n");
        return commit(dir, "src/a.ts");
      };
      const changeDev = (): string => {
        write(dir, "dev/x.md", "journal\n");
        return commit(dir, "dev/x.md");
      };
      git(dir, "checkout", "-q", "-b", "side");
      const sideCommit = runtimeSide === "side" ? changeRuntime() : changeDev();
      const onSide = await read(dir);
      git(dir, "checkout", "-q", main);
      const mainCommit = runtimeSide === "main" ? changeRuntime() : changeDev();
      git(dir, "merge", "-q", "--no-ff", "-m", "merge", "side");
      expect(await read(dir)).toBe(cleanAt(runtimeSide === "side" ? sideCommit : mainCommit));
      if (runtimeSide === "side") expect(await read(dir)).toBe(onSide);
    }
  });

  it("PB-17 양쪽이 실행 경로를 바꾼 병합은 병합 커밋이다 — 두 부모의 값 어느 것과도 다르다", async () => {
    const dir = repo();
    const main = git(dir, "branch", "--show-current").trim();
    git(dir, "checkout", "-q", "-b", "side");
    write(dir, "src/a.ts", "export const a = 2;\n");
    commit(dir, "src/a.ts");
    const onSide = await read(dir);
    git(dir, "checkout", "-q", main);
    write(dir, "src/keep.ts", "export const keep = 2;\n");
    commit(dir, "src/keep.ts");
    const onMain = await read(dir);
    git(dir, "merge", "-q", "--no-ff", "-m", "merge", "side");
    const merged = await read(dir);
    expect(merged).toBe(cleanAt(head(dir)));
    expect(merged).not.toBe(onSide);
    expect(merged).not.toBe(onMain);
  });

  it("PB-18 트리에 들어오지 않은 가지의 실행 경로 커밋은 값이 아니다 (merge -s ours)", async () => {
    const dir = repo();
    const main = git(dir, "branch", "--show-current").trim();
    git(dir, "checkout", "-q", "-b", "side");
    write(dir, "src/a.ts", "export const a = 2;\n");
    commit(dir, "src/a.ts");
    git(dir, "checkout", "-q", main);
    write(dir, "src/keep.ts", "export const keep = 2;\n");
    const kept = commit(dir, "src/keep.ts");
    git(dir, "merge", "-q", "-s", "ours", "--no-ff", "-m", "merge", "side");
    expect(await read(dir)).toBe(cleanAt(kept));
  });

  it("PB-19 실행 경로를 바꾼 커밋이 이력에 없으면 HEAD 로 메우지 않고 undefined + warn", async () => {
    const devOnly = fs.mkdtempSync(path.join(os.tmpdir(), "build-id-"));
    temps.push(devOnly);
    git(devOnly, "init", "-q");
    write(devOnly, "dev/x.md", "dev\n");
    commit(devOnly, "dev/x.md");
    write(devOnly, "src/new.ts", "new\n");
    const fake =
      (stdout: string): GitRunner =>
      async (args) =>
        Buffer.from(args[0] === "log" ? stdout : "");
    const cases = [
      { packageRoot: "/pkg", run: fake(""), exists: () => true },
      { packageRoot: "/pkg", run: fake("\n"), exists: () => true },
      { packageRoot: devOnly, run: realGit },
    ];
    for (const options of cases) {
      const logger = makeLogger();
      expect(await readBuildIdentity({ ...options, version: VERSION, logger })).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]?.[0]).toBe("build.identity_unreadable");
      expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({ step: "log" });
    }
  });

  it("PB-20 log.showSignature 설정과 서명 커밋이 있어도 서명 검증 문구가 값에 섞이지 않는다", async () => {
    const dir = repo();
    const tools = fs.mkdtempSync(path.join(os.tmpdir(), "build-id-gpg-"));
    temps.push(tools);
    // A stand-in for gpg: signs with a fixed block, and on verify prints the line git echoes into `log` output.
    const gpg = path.join(tools, "gpg.sh");
    fs.writeFileSync(
      gpg,
      [
        "#!/bin/sh",
        'case " $* " in',
        '  *" --verify "*) echo "[GNUPG:] GOODSIG 0 t"; echo "gpg: Good signature (stand-in)" >&2; exit 0 ;;',
        "esac",
        "cat >/dev/null",
        'echo "[GNUPG:] SIG_CREATED " >&2',
        "printf -- '-----BEGIN PGP SIGNATURE-----\\n\\nstandin\\n-----END PGP SIGNATURE-----\\n'",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    git(dir, "config", "gpg.program", gpg);
    write(dir, "src/a.ts", "export const a = 2;\n");
    git(dir, "add", "-A", "--", "src/a.ts");
    git(dir, "commit", "-q", "-S", "-m", "signed");
    const signed = head(dir);
    const unset = await read(dir);
    git(dir, "config", "log.showSignature", "true");
    // Control: without the flag, the same command's output is no longer just the commit.
    expect(git(dir, "log", "-1", "--format=%H", "HEAD", "--", "src").trim()).not.toBe(signed);
    const value = await read(dir);
    expect(value).toBe(cleanAt(signed));
    expect(await read(dir)).toBe(value);
    expect(value).toBe(unset);
  });

  it("PB-21 core.abbrev(blob 축약 길이)가 달라도 고친 트리의 지문은 같다", async () => {
    const dir = repo();
    const sha = head(dir).slice(0, 12);
    // Text files only: `--binary` already writes full object names on a binary file's `index` line.
    write(dir, "src/a.ts", "export const a = 2;\n");
    fs.rmSync(path.join(dir, "src/keep.ts"));
    const readAt = async (abbrev: string): Promise<{ plain: string; value: string | undefined }> => {
      git(dir, "config", "core.abbrev", abbrev);
      return { plain: git(dir, "diff", "HEAD", "--", "src"), value: await read(dir) };
    };
    const short = await readAt("4");
    const long = await readAt("40");
    // Control: without the flag, the setting does change what git prints.
    expect(short.plain).not.toBe(long.plain);
    expect(short.value).toMatch(new RegExp(`^${VERSION.replaceAll(".", "\\.")}\\+${sha}\\.[0-9a-f]{12}$`));
    expect(long.value).toBe(short.value);
  });

  it("PB-22 diff.noprefix·diff.mnemonicPrefix 를 켜고 꺼도 고친 트리의 지문은 같다", async () => {
    const dir = repo();
    const sha = head(dir).slice(0, 12);
    write(dir, "src/a.ts", "export const a = 2;\n");
    fs.rmSync(path.join(dir, "src/keep.ts"));
    const observe = async (): Promise<{ plain: string; value: string | undefined }> => ({
      plain: git(dir, "diff", "HEAD", "--", "src"),
      value: await read(dir),
    });
    const unset = await observe();
    git(dir, "config", "diff.noprefix", "true");
    const noPrefix = await observe();
    // `noprefix` wins over `mnemonicPrefix`, so it has to be gone for the latter to be checked on its own.
    git(dir, "config", "--unset", "diff.noprefix");
    git(dir, "config", "diff.mnemonicPrefix", "true");
    const mnemonic = await observe();
    git(dir, "config", "diff.noprefix", "true");
    const both = await observe();
    expect(unset.value).toMatch(new RegExp(`^${VERSION.replaceAll(".", "\\.")}\\+${sha}\\.[0-9a-f]{12}$`));
    for (const set of [noPrefix, mnemonic, both]) {
      // Control: without the flags, the setting does change what git prints.
      expect(set.plain).not.toBe(unset.plain);
      expect(set.value).toBe(unset.value);
    }
  });

  it("PB-23 바뀐 경로 목록은 이름만 묻는 diff 호출이고, 본문 diff 를 부르지 않는다", async () => {
    const dir = repo();
    write(dir, "src/a.ts", "export const a = 2;\n");
    fs.rmSync(path.join(dir, "src/keep.ts"));
    const calls: string[][] = [];
    await readBuildIdentity({
      packageRoot: dir,
      version: VERSION,
      run: (args, cwd) => {
        calls.push([...args]);
        return realGit(args, cwd);
      },
    });
    const diffs = calls.filter((args) => args[0] === "diff");
    expect(diffs).toHaveLength(1);
    const args = diffs[0] ?? [];
    for (const flag of ["HEAD", "--name-only", "-z", "--no-renames", "--no-ext-diff"]) {
      expect(args).toContain(flag);
      expect(args.indexOf(flag)).toBeLessThan(args.indexOf("--"));
    }
    for (const flag of ["--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/"]) {
      expect(args).not.toContain(flag);
    }
  });

  it("PB-24 diff.algorithm·diff.context·diff.renames·diff.noprefix·core.quotePath 등 git 출력 설정을 바꿔도 고친 트리의 지문은 같다", async () => {
    const dir = repo();
    const lines = Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i};`);
    write(dir, "src/long.ts", `${lines.join("\n")}\n`);
    write(dir, "src/한글.ts", "export const k = 1;\n");
    commit(dir, "src/long.ts", "src/한글.ts");
    write(dir, "src/long.ts", `${lines.map((line, i) => (i % 7 === 0 ? `${line} // x` : line)).join("\n")}\n`);
    write(dir, "src/한글.ts", "export const k = 2;\n");
    write(dir, "src/a.ts", "export const a = 2;\n");
    fs.rmSync(path.join(dir, "src/keep.ts"));
    const base = await read(dir);
    expect(base).toMatch(/\.[0-9a-f]{12}$/);
    const settings: Array<[string, string]> = [
      ["diff.algorithm", "histogram"],
      ["diff.algorithm", "patience"],
      ["diff.context", "10"],
      ["diff.context", "0"],
      ["diff.interHunkContext", "20"],
      ["diff.indentHeuristic", "false"],
      ["diff.renames", "false"],
      ["diff.renames", "copies"],
      ["diff.noprefix", "true"],
      ["diff.mnemonicPrefix", "true"],
      ["diff.wsErrorHighlight", "all"],
      ["core.quotePath", "false"],
      ["core.abbrev", "4"],
    ];
    for (const [key, value] of settings) {
      git(dir, "config", key, value);
      expect(await read(dir), `${key}=${value}`).toBe(base);
      git(dir, "config", "--unset", key);
    }
  });

  it("PB-25 이름만 바꿔도 diff.renames 와 무관하게 같은 지문이고, 바꾸기 전과는 다르다", async () => {
    const dir = repo();
    const clean = await read(dir);
    git(dir, "mv", "src/a.ts", "src/a2.ts");
    git(dir, "config", "diff.renames", "true");
    const renamed = await read(dir);
    git(dir, "config", "diff.renames", "false");
    expect(await read(dir)).toBe(renamed);
    expect(renamed).not.toBe(clean);
  });

  it("PB-26 실행 권한·심링크 여부·심링크 대상·삭제는 각각 지문을 바꾼다", async () => {
    const fingerprints = async (prepare: (dir: string) => void): Promise<string | undefined> => {
      const dir = repo();
      prepare(dir);
      // Each repository has its own commit, so only the fingerprint part is comparable across them.
      return (await read(dir))?.split(".").pop();
    };
    const content = "export const a = 2;\n";
    const plain = await fingerprints((dir) => write(dir, "src/a.ts", content));
    const executable = await fingerprints((dir) => {
      write(dir, "src/a.ts", content);
      fs.chmodSync(path.join(dir, "src/a.ts"), 0o755);
    });
    const modeOnly = await fingerprints((dir) => fs.chmodSync(path.join(dir, "src/a.ts"), 0o755));
    const asFile = await fingerprints((dir) => write(dir, "src/link.ts", "target.ts"));
    const asLink = await fingerprints((dir) => fs.symlinkSync("target.ts", path.join(dir, "src/link.ts")));
    const otherLink = await fingerprints((dir) => fs.symlinkSync("other.ts", path.join(dir, "src/link.ts")));
    const deleted = await fingerprints((dir) => fs.rmSync(path.join(dir, "src/a.ts")));
    const all = [plain, executable, modeOnly, asFile, asLink, otherLink, deleted];
    expect(new Set(all).size).toBe(all.length);
    expect(await fingerprints((dir) => fs.symlinkSync("target.ts", path.join(dir, "src/link.ts")))).toBe(asLink);
  });

  it("PB-27 추적 안 된 새 파일은 추가·내용·경로가 바뀔 때마다 지문이 다르다", async () => {
    const dir = repo();
    const seen = new Set<string | undefined>([await read(dir)]);
    write(dir, "src/new.ts", "one\n");
    seen.add(await read(dir));
    write(dir, "src/new.ts", "two\n");
    seen.add(await read(dir));
    fs.renameSync(path.join(dir, "src/new.ts"), path.join(dir, "src/new2.ts"));
    seen.add(await read(dir));
    expect(seen.size).toBe(4);
  });

  it("PB-28 RUNTIME_PATHS 밖의 파일만 고치면 깨끗한 값 그대로다 (심링크·실행 권한 포함)", async () => {
    const dir = repo();
    const clean = await read(dir);
    fs.chmodSync(path.join(dir, "dev/x.md"), 0o755);
    fs.symlinkSync("x.md", path.join(dir, "dev/link.md"));
    write(dir, "test/new.test.ts", "// new\n");
    expect(await read(dir)).toBe(clean);
  });

  it("PB-29 고쳤다가 되돌리거나 실행 권한만 되돌려도 깨끗한 값이다 (지문 없음)", async () => {
    const dir = repo();
    const clean = await read(dir);
    fs.chmodSync(path.join(dir, "src/a.ts"), 0o755);
    expect(await read(dir)).not.toBe(clean);
    fs.chmodSync(path.join(dir, "src/a.ts"), 0o644);
    expect(await read(dir)).toBe(clean);
    expect(clean).toBe(cleanAt(head(dir)));
  });

  it("PB-30 같은 상태를 두 번 읽으면 같은 값이고 형식은 버전+커밋.지문 12자다", async () => {
    const dir = repo();
    const sha = head(dir).slice(0, 12);
    fs.symlinkSync("a.ts", path.join(dir, "src/link.ts"));
    write(dir, "src/a.ts", "export const a = 2;\n");
    const first = await read(dir);
    expect(first).toMatch(new RegExp(`^${VERSION.replaceAll(".", "\\.")}\\+${sha}\\.[0-9a-f]{12}$`));
    expect(await read(dir)).toBe(first);
  });

  it("PB-31 심링크 대상을 못 읽으면 일부만 해시한 값을 내지 않고 undefined + warn", async () => {
    const dir = repo();
    fs.symlinkSync("a.ts", path.join(dir, "src/link.ts"));
    const logger = makeLogger();
    const value = await readBuildIdentity({
      packageRoot: dir,
      version: VERSION,
      run: realGit,
      readlink: async () => {
        throw new Error("EACCES");
      },
      logger,
    });
    expect(value).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toBe("build.identity_unreadable");
    expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({ step: "read-files" });
  });
});
