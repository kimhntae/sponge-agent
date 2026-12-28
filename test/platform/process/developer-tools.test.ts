/**
 * macOS 개발 도구 캐시와 실제 `git` 폴더 읽기 (T-2331), sponge 자신이 띄울 `git` 찾기 (T-2315). 명세 PM-23·PM-35. 값만 읽는다 — 캐시 파일을 열거나 쓰지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDeveloperTools, resolveOwnGit, type DeveloperToolsDeps } from "../../../src/platform/process/developer-tools.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const GIT_DIR = "/dev-tools/usr/libexec/git-core";

function read(over: Partial<DeveloperToolsDeps> = {}) {
  const logger = new InMemoryStructuredLogger();
  const result = readDeveloperTools({
    platform: "darwin",
    readTempDir: async () => "/os/temp/T/\n",
    readDeveloperDir: async () => "/dev-tools\n",
    tmpdir: () => "/custom/tmp",
    isExecutable: () => true,
    logger,
    ...over,
  });
  return { result, warnings: () => logger.snapshot().filter((entry) => entry.level === "warn") };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("readDeveloperTools", () => {
  it("PM-23 DT-1 캐시는 $TMPDIR 이 아니라 OS 가 답한 폴더 아래다", async () => {
    const { result, warnings } = read();
    expect((await result).cacheFile).toBe("/os/temp/T/xcrun_db");
    expect(warnings()).toEqual([]);
  });

  for (const [name, readTempDir] of [
    ["DT-2 명령이 실패하면", () => Promise.reject(new Error("no answer"))],
    ["DT-3 답이 빈 줄이면", async () => "\n"],
    ["DT-3 답이 상대 경로면", async () => "temp/T"],
  ] as const) {
    it(`PM-23 ${name} $TMPDIR 아래로 정하고 이유를 담은 경고 하나를 남긴다`, async () => {
      const { result, warnings } = read({ readTempDir });
      expect((await result).cacheFile).toBe("/custom/tmp/xcrun_db");
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatchObject({ event: "developer_tools.temp_dir_unreadable", error: expect.any(String) });
    });
  }

  it("DT-4 macOS 가 아니면 값이 없고 아무것도 띄우지 않는다", async () => {
    const readTempDir = vi.fn(async () => "/x");
    const readDeveloperDir = vi.fn(async () => "/x");
    const { result, warnings } = read({ platform: "linux", readTempDir, readDeveloperDir });
    expect(await result).toEqual({ cacheFile: null, gitDir: null });
    expect(readTempDir).not.toHaveBeenCalled();
    expect(readDeveloperDir).not.toHaveBeenCalled();
    expect(warnings()).toEqual([]);
  });

  it("DT-5 git 폴더는 거기 git 이 있을 때만 있다 — 개발 도구가 없거나 답이 이상해도 던지지 않는다", async () => {
    expect((await read().result).gitDir).toBe(GIT_DIR);
    expect((await read({ isExecutable: () => false }).result).gitDir).toBeNull();
    const { result, warnings } = read({ readDeveloperDir: () => Promise.reject(new Error("none")) });
    expect(await result).toEqual({ cacheFile: "/os/temp/T/xcrun_db", gitDir: null });
    expect(warnings()).toEqual([]);
    expect((await read({ readDeveloperDir: async () => "" }).result).gitDir).toBeNull();
  });

  it("DT-5 이 기계의 git 폴더에는 git 만 있고 컴파일러 같은 다른 도구가 없다", async (ctx) => {
    const { gitDir } = await readDeveloperTools();
    if (gitDir === null) return ctx.skip();
    const names = fs.readdirSync(gitDir);
    expect(names).toContain("git");
    for (const other of ["clang", "clang++", "cc", "make", "python3"]) expect(names).not.toContain(other);
  });

  it.runIf(process.platform === "darwin")("PM-35 DT-6 PATH 맨 앞의 같은 이름은 실행되지 않는다", async () => {
    const bin = makeTempDir("developer-tools-");
    try {
      for (const name of ["getconf", "xcode-select"]) {
        fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n: > '${path.join(bin, "ran")}'\necho /fake\n`, { mode: 0o755 });
      }
      vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
      const { cacheFile } = await readDeveloperTools();
      expect(cacheFile).not.toContain("/fake");
      expect(fs.existsSync(path.join(bin, "ran"))).toBe(false);
    } finally {
      cleanupDir(bin);
    }
  });
});

describe("resolveOwnGit (T-2315)", () => {
  const STAND_IN = "/usr/bin/git";
  const REAL = `${GIT_DIR}/git`;
  let root: string;
  beforeEach(() => {
    root = makeTempDir("own-git-");
  });
  afterEach(() => cleanupDir(root));

  function folder(name: string): string {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    return dir;
  }
  function withGit(name: string): string {
    const dir = folder(name);
    fs.writeFileSync(path.join(dir, "git"), "#!/bin/sh\n", { mode: 0o755 });
    return dir;
  }
  function withLink(name: string, target: string): string {
    const dir = folder(name);
    fs.symlinkSync(target, path.join(dir, "git"));
    return dir;
  }
  const tools = (over: Partial<DeveloperToolsDeps> = {}) => {
    const readDeveloperDir = vi.fn(async () => "/dev-tools\n");
    return { readDeveloperDir, deps: { platform: "darwin", readDeveloperDir, isExecutable: () => true, ...over } as DeveloperToolsDeps };
  };

  // 중계 명령의 경로만 본다 — 실행하지 않는다.
  describe.skipIf(!fs.existsSync(STAND_IN))("PATH 가 중계 명령에 닿을 때", () => {
    it("PM-35 R-1 실제 git 을 준다", async () => {
      expect(await resolveOwnGit("/usr/bin", tools().deps)).toBe(REAL);
    });

    it("PM-35 R-2·R-3 중계 명령을 가리키는 링크도, 그 링크의 링크도 같다", async () => {
      const once = withLink("once", STAND_IN);
      const twice = withLink("twice", path.join(once, "git"));
      expect(await resolveOwnGit(once, tools().deps)).toBe(REAL);
      expect(await resolveOwnGit(twice, tools().deps)).toBe(REAL);
    });

    it("R-5 macOS 가 아니면 PATH 에서 찾은 그대로고 개발 도구를 묻지 않는다", async () => {
      const { deps, readDeveloperDir } = tools({ platform: "linux" });
      const link = withLink("link", STAND_IN);
      expect(await resolveOwnGit("/usr/bin", deps)).toBe(STAND_IN);
      expect(await resolveOwnGit(link, deps)).toBe(path.join(link, "git"));
      expect(readDeveloperDir).not.toHaveBeenCalled();
    });

    it.each<[string, Partial<DeveloperToolsDeps>, RegExp]>([
      ["폴더를 읽지 못하면", { readDeveloperDir: () => Promise.reject(new Error("none installed")) }, /none installed/],
      ["답이 비면", { readDeveloperDir: async () => "\n" }, /not an absolute path/],
      ["답이 상대 경로면", { readDeveloperDir: async () => "dev-tools" }, /not an absolute path/],
      ["거기 git 을 실행할 수 없으면", { isExecutable: () => false }, /no runnable git/],
    ])("PM-35 R-6 %s 중계 명령으로 물러나지 않고 이유를 담아 거부한다", async (_name, over, reason) => {
      await expect(resolveOwnGit("/usr/bin", tools(over).deps)).rejects.toThrow(reason);
    });
  });

  it("R-4 사용자가 앞에 둔 git 은 그대로 이기고 개발 도구를 묻지 않는다", async () => {
    const { deps, readDeveloperDir } = tools();
    const own = withGit("own");
    expect(await resolveOwnGit(`${own}:/usr/bin`, deps)).toBe(path.join(own, "git"));
    expect(readDeveloperDir).not.toHaveBeenCalled();
  });

  it("PM-35 R-7 PATH 의 상대 항목에서는 찾지 않는다", async () => {
    const planted = withGit("planted");
    const own = withGit("own");
    const { deps } = tools();
    expect(await resolveOwnGit(`${path.relative(process.cwd(), planted)}:${own}`, deps)).toBe(path.join(own, "git"));
  });
});
