/**
 * 빌드 식별을 읽는 git 을 제품이 스스로 고르고 띄우는 자리 (T-2315, 명세 PM-35) — 무엇이 뜨고, 그것이 어떤 환경과 폴더를 받는가.
 *
 * `run` 을 주입하지 않는다. git 출력을 어떻게 해시하는지는 `build-identity.test.ts` 가 본다. 임시 저장소의 런타임 파일은 `bin/` 에 둔다
 * (`RUNTIME_PATHS` 의 어느 이름이든 같다). 키 값은 전부 가짜다.
 */
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SPONGE_SECRET_ENV_NAMES } from "../../../src/platform/config/env.js";
import { readBuildIdentity, type GitRunner } from "../../../src/platform/identity/build-identity.js";
import { readDeveloperTools } from "../../../src/platform/process/developer-tools.js";
import { BIN, GIT_ENV } from "../../helpers/git-env.js";

const VERSION = "0.3.0";

const injectedGit: GitRunner = (args, cwd) =>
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

function write(dir: string, file: string, content: string): void {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const head = (dir: string): string => git(dir, "rev-parse", "HEAD").trim();

function commit(dir: string): string {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "change");
  return head(dir);
}

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-git-repo-"));
  temps.push(dir);
  git(dir, "init", "-q");
  write(dir, "bin/a.js", "export const a = 1;\n");
  commit(dir);
  return dir;
}

/** The identity of a clean tree whose runtime files were last changed by `sha`. */
const cleanAt = (sha: string): string => `${VERSION}+${sha.slice(0, 12)}`;

describe.skipIf(process.platform === "win32")("readBuildIdentity — 기본 실행기 (T-2315)", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  /** What a shell script finds in its environment without anyone having passed it. */
  const SHELL_OWN = new Set(["PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"]);
  let root: string;
  let home: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "own-git-run-")));
    temps.push(root);
    home = path.join(root, "home");
    fs.mkdirSync(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    // `pnpm exec` puts a relative entry first; the product skips it, and so does `BIN`.
    vi.stubEnv("PATH", `${path.dirname(BIN.git)}:/usr/bin:/bin`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const own = (dir: string): Promise<string | undefined> => readBuildIdentity({ packageRoot: dir, version: VERSION });

  /** A `git` in its own folder that appends what it was given, one file per kind, and answers like a clean tree. */
  function fakeGit(name: string, onRun = ""): { readonly dir: string; readonly calls: () => string[]; readonly read: (what: string) => string[] } {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const at = (what: string): string => path.join(root, `${name}.${what}`);
    const lines = [
      "#!/bin/sh",
      `/usr/bin/env >> '${at("env")}'`,
      `/bin/pwd >> '${at("cwd")}'`,
      `echo "$1" >> '${at("calls")}'`,
      onRun,
      `if [ "$1" = log ]; then echo ${SHA}; fi`,
    ];
    fs.writeFileSync(path.join(dir, "git"), `${lines.join("\n")}\n`, { mode: 0o755 });
    const read = (what: string): string[] => (fs.existsSync(at(what)) ? fs.readFileSync(at(what), "utf8").trimEnd().split("\n") : []);
    return { dir, read, calls: () => read("calls") };
  }
  function checkout(): string {
    const dir = path.join(root, "pkg");
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    return dir;
  }

  it("PM-35 B-1 세 호출 모두 HOME·XDG_CONFIG_HOME·PATH 만 받고, 읽을 저장소에서 뜬다", async () => {
    for (const name of [...SPONGE_SECRET_ENV_NAMES, "SPONGE_TEST_LEAK", "GIT_DIR", "GIT_CONFIG_GLOBAL"]) vi.stubEnv(name, "fake-sentinel");
    const xdg = path.join(root, "xdg");
    vi.stubEnv("XDG_CONFIG_HOME", xdg);
    const git = fakeGit("bin");
    const searchPath = `${git.dir}:/usr/bin:/bin`;
    vi.stubEnv("PATH", searchPath);
    const dir = checkout();
    expect(await own(dir)).toBe(`${VERSION}+${SHA.slice(0, 12)}`);
    expect(git.calls()).toEqual(["log", "diff", "ls-files"]);
    const given = git.read("env").filter((line) => !SHELL_OWN.has(line.slice(0, line.indexOf("="))));
    const expected = [`HOME=${home}`, `XDG_CONFIG_HOME=${xdg}`, `PATH=${searchPath}`];
    expect(given.sort()).toEqual([...expected, ...expected, ...expected].sort());
    expect(git.read("cwd")).toEqual([dir, dir, dir]);
  });

  it("PM-35 B-2 GIT_DIR 이 다른 저장소를 가리켜도 자기 저장소를 읽는다", async () => {
    const mine = repo();
    write(mine, "bin/a.js", "export const a = 2;\n");
    const sha = commit(mine);
    const other = repo();
    vi.stubEnv("GIT_DIR", path.join(other, ".git"));
    expect(await own(mine)).toBe(cleanAt(sha));
  });

  it("B-3 사용자의 전역 무시 목록을 읽는다 — XDG_CONFIG_HOME 에서도, HOME 에서도", async () => {
    const dir = repo();
    write(dir, "bin/local.txt", "mine\n");
    const clean = cleanAt(head(dir));
    expect(await own(dir)).toMatch(/\+[0-9a-f]{12}\.[0-9a-f]{12}$/);
    const xdg = path.join(root, "xdg");
    write(xdg, "git/ignore", "local.txt\n");
    vi.stubEnv("XDG_CONFIG_HOME", xdg);
    expect(await own(dir)).toBe(clean);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    write(home, ".config/git/ignore", "local.txt\n");
    expect(await own(dir)).toBe(clean);
  });

  it("PM-35 B-4 PATH 의 상대 항목에 놓인 git 은 실행되지 않는다", async () => {
    const planted = fakeGit("planted");
    const git = fakeGit("bin");
    const dir = checkout();
    // Counted from both folders a relative entry could mean: the child's and this process's.
    vi.stubEnv("PATH", `${path.relative(dir, planted.dir)}:${path.relative(process.cwd(), planted.dir)}:${git.dir}`);
    expect(await own(dir)).toBe(`${VERSION}+${SHA.slice(0, 12)}`);
    expect(git.calls()).toHaveLength(3);
    expect(planted.calls()).toEqual([]);
  });

  it("B-5 깨끗한 트리와 고친 트리의 값이 주입한 실제 git 의 값과 같다", async () => {
    const dir = repo();
    expect(await own(dir)).toBe(cleanAt(head(dir)));
    write(dir, "bin/a.js", "export const a = 2;\n");
    write(dir, "bin/new.js", "new\n");
    const value = await own(dir);
    expect(value).toMatch(/\.[0-9a-f]{12}$/);
    expect(value).toBe(await readBuildIdentity({ packageRoot: dir, version: VERSION, run: injectedGit }));
  });

  it("B-6 한 번 읽는 동안은 처음 찾은 git 하나로 읽고, 다음 읽기는 다시 찾는다", async () => {
    const first = fakeGit("a");
    const parked = path.join(root, "parked");
    fs.renameSync(path.join(first.dir, "git"), parked);
    const second = fakeGit("b", `if [ -f '${parked}' ]; then /bin/mv '${parked}' '${path.join(first.dir, "git")}'; fi`);
    vi.stubEnv("PATH", `${first.dir}:${second.dir}`);
    const dir = checkout();
    await own(dir);
    expect(second.calls()).toEqual(["log", "diff", "ls-files"]);
    expect(first.calls()).toEqual([]);
    await own(dir);
    expect(second.calls()).toHaveLength(3);
    expect(first.calls()).toEqual(["log", "diff", "ls-files"]);
  });

  it.runIf(process.platform === "darwin")("PM-35 I-1 PATH 가 중계 명령뿐이어도 뜨는 것은 개발 도구의 실제 git 이다", async (ctx) => {
    const { gitDir } = await readDeveloperTools();
    if (gitDir === null) return ctx.skip();
    vi.stubEnv("PATH", "/usr/bin:/bin");
    const dir = repo();
    const seen = path.join(root, "parents");
    const hook = path.join(root, "fsmonitor");
    // git runs this hook itself while it lists changes; the hook writes down who called it.
    fs.writeFileSync(hook, `#!/bin/sh\n/bin/ps -ww -o command= -p $PPID >> '${seen}'\nexit 1\n`, { mode: 0o755 });
    git(dir, "config", "core.fsmonitor", hook);
    fs.rmSync(seen, { force: true });
    expect(await own(dir)).toBe(cleanAt(head(dir)));
    const parents = fs.readFileSync(seen, "utf8").trimEnd().split("\n");
    expect(parents.filter((line) => !line.startsWith(`${path.join(gitDir, "git")} `))).toEqual([]);
  });
});
