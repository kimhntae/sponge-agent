/**
 * T-2423 — 링크 없는 길로만 여는 자리(`link-free-path.ts`). 커널이 답하는 것이라 대역 없이 실제 파일로 본다.
 *
 * 그 기계에서 되는 방식마다 같은 표를 돈다: macOS 는 `prefix`, 리눅스는 `proc-fd`. 파일 이름의 `-kernel` 은 로컬 CI 가
 * "리눅스에서도 돌려야 하는 변경"으로 알아보는 표식이다(`scripts/ci-local.sh` 의 kernel 잡).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  READ_NO_LINK,
  WRITE_NO_LINK,
  linkFreeAccess,
  linkFreeAccessBy,
  type LinkFreeAccess,
  type LinkFreeWay,
} from "../../../src/platform/fs/link-free-path.js";
import { moveFileWithoutOverwrite } from "../../../src/platform/fs/move-file.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const WAYS: readonly LinkFreeWay[] = process.platform === "darwin" ? ["prefix"] : ["proc-fd"];
const LEAKS = /\.nofollow|\/proc\/self\/fd|\/\.vol\//;

let root: string;
let outside: string;
const at = (rel: string): string => path.join(root, rel);

function put(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function tree(dir: string): string[] {
  const names = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  return names
    .map((entry) => {
      const full = path.join(entry.parentPath, entry.name);
      return entry.isFile() ? `${full}=${fs.readFileSync(full, "utf8")}` : full;
    })
    .sort();
}

beforeEach(() => {
  const made = fs.realpathSync.native(makeTempDir("sponge-link-free-"));
  root = path.join(made, "inside");
  outside = path.join(made, "outside");
  put(at("a/b/f.txt"), "in");
  put(path.join(outside, "b/f.txt"), "out");
  put(path.join(outside, "f.txt"), "out");
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(path.dirname(root));
});

const failure = async (run: () => Promise<unknown>): Promise<NodeJS.ErrnoException> => {
  try {
    await run();
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
  throw new Error("expected a failure");
};

/** 폴더 하나 안에서 하는 연산. `folder` 가 링크를 지나면 모두 `ELOOP` 여야 한다. */
const OPERATIONS: Readonly<Record<string, (links: LinkFreeAccess, folder: string) => Promise<unknown>>> = {
  읽기: (links, folder) => links.atPath(path.join(folder, "f.txt"), (o) => fs.promises.readFile(o, { encoding: "utf8", flag: READ_NO_LINK })),
  "새로 쓰기": (links, folder) => links.atPath(path.join(folder, "new.txt"), (o) => fs.promises.writeFile(o, "w", { flag: WRITE_NO_LINK })),
  덮어쓰기: (links, folder) => links.atPath(path.join(folder, "f.txt"), (o) => fs.promises.writeFile(o, "w", { flag: WRITE_NO_LINK })),
  "폴더 만들기": (links, folder) => links.makeFolders(path.join(folder, "x/y")),
  목록: (links, folder) => links.inFolder(folder, (o) => fs.promises.readdir(o)),
  "상태 보기": async (links, folder) => (await links.atPath(path.join(folder, "f.txt"), (o) => fs.promises.lstat(o))).size,
  "이름 지우기": (links, folder) => links.atPath(path.join(folder, "f.txt"), (o) => fs.promises.unlink(o)),
  "하위까지 지우기": (links, folder) => links.removeTree(path.join(folder, "sub")),
  "옮기기 도착지": (links, folder) =>
    links.atPath(at("m.txt"), (from) => links.atPath(path.join(folder, "m.txt"), (to) => moveFileWithoutOverwrite(from, to))),
  "옮기기 원본": (links, folder) =>
    links.atPath(path.join(folder, "f.txt"), (from) => links.atPath(at("n.txt"), (to) => moveFileWithoutOverwrite(from, to))),
};
const PLAIN: Readonly<Record<keyof typeof OPERATIONS, (folder: string) => unknown>> = {
  읽기: (folder) => fs.readFileSync(path.join(folder, "f.txt"), "utf8"),
  "새로 쓰기": (folder) => fs.writeFileSync(path.join(folder, "new.txt"), "w"),
  덮어쓰기: (folder) => fs.writeFileSync(path.join(folder, "f.txt"), "w"),
  "폴더 만들기": (folder) => void fs.mkdirSync(path.join(folder, "x/y"), { recursive: true }),
  목록: (folder) => fs.readdirSync(folder),
  "상태 보기": (folder) => fs.lstatSync(path.join(folder, "f.txt")).size,
  "이름 지우기": (folder) => fs.unlinkSync(path.join(folder, "f.txt")),
  "하위까지 지우기": (folder) => fs.rmSync(path.join(folder, "sub"), { recursive: true }),
  "옮기기 도착지": (folder) => fs.renameSync(at("m.txt"), path.join(folder, "m.txt")),
  "옮기기 원본": (folder) => fs.renameSync(path.join(folder, "f.txt"), at("n.txt")),
};

const openDescriptors = (): number => fs.readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;

describe.each(WAYS)("%s", (way) => {
  const links = linkFreeAccessBy(way);

  it.each(Object.keys(OPERATIONS))("LF-1 링크 없는 경로의 %s 는 보통 fs 와 같다", async (name) => {
    const seed = (): void => {
      fs.rmSync(root, { recursive: true });
      put(at("a/b/f.txt"), "in");
      put(at("a/b/sub/deep/x"), "x");
      put(at("m.txt"), "m");
    };
    seed();
    const expected = [PLAIN[name]!(at("a/b")), tree(root)];
    seed();
    expect([await OPERATIONS[name]!(links, at("a/b")), tree(root)]).toEqual(expected);
  });

  const turns: Readonly<Record<string, () => string>> = {
    "첫 단": () => {
      fs.renameSync(at("a"), at("aside"));
      fs.symlinkSync(outside, at("a"));
      return at("a/b");
    },
    "바로 위 부모": () => {
      fs.renameSync(at("a/b"), at("aside"));
      fs.symlinkSync(outside, at("a/b"));
      return at("a/b");
    },
    가운데: () => {
      put(at("a/b/c/d/f.txt"), "in");
      put(path.join(outside, "d/f.txt"), "out");
      fs.renameSync(at("a/b/c"), at("aside"));
      fs.symlinkSync(outside, at("a/b/c"));
      return at("a/b/c/d");
    },
  };
  it.each(Object.keys(turns).flatMap((turn) => Object.keys(OPERATIONS).map((name) => [turn, name] as const)))(
    "PM-06 LF-2 %s 가 링크면 %s 는 ELOOP 이고 가리키는 폴더는 그대로다",
    async (turn, name) => {
      put(at("m.txt"), "m");
      for (const folder of [outside, path.join(outside, "b"), path.join(outside, "d")]) put(path.join(folder, "sub/x"), "out");
      const folder = turns[turn]!();
      const before = tree(outside);
      expect(await failure(() => OPERATIONS[name]!(links, folder))).toMatchObject({ code: "ELOOP" });
      expect(tree(outside)).toEqual(before);
    },
  );

  it("PM-06 LF-3 마지막 이름이 링크면 읽기·쓰기는 ELOOP, 이름 지우기는 링크만 없앤다", async () => {
    fs.symlinkSync(path.join(outside, "f.txt"), at("link"));
    for (const name of ["읽기", "덮어쓰기"]) {
      fs.rmSync(at("a/b/f.txt"), { force: true });
      fs.symlinkSync(path.join(outside, "f.txt"), at("a/b/f.txt"));
      expect(await failure(() => OPERATIONS[name]!(links, at("a/b")))).toMatchObject({ code: "ELOOP" });
    }
    await links.atPath(at("link"), (o) => fs.promises.unlink(o));
    expect(fs.existsSync(at("link"))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "f.txt"), "utf8")).toBe("out");
  });

  it("LF-4 여러 단 폴더 만들기", async () => {
    await links.makeFolders(at("p/q/r"));
    await links.makeFolders(at("p/q/s/t"));
    await links.makeFolders(at("p/q/r"));
    expect(["p/q/r", "p/q/s/t"].map((rel) => fs.statSync(at(rel)).isDirectory())).toEqual([true, true]);

    fs.symlinkSync(outside, at("p/link"));
    const before = tree(outside);
    expect(await failure(() => links.makeFolders(at("p/link/u/v")))).toMatchObject({ code: "ELOOP" });
    expect(tree(outside)).toEqual(before);

    put(at("p/file"), "f");
    expect((await failure(() => links.makeFolders(at("p/file/u")))).code).toMatch(/^(ENOTDIR|EEXIST)$/);
    expect(fs.readFileSync(at("p/file"), "utf8")).toBe("f");
  });

  const modesOf = (...rels: string[]): number[] => rels.map((rel) => fs.statSync(at(rel)).mode & 0o777);

  describe.each([0o022, 0o002])("umask %o", (mask) => {
    let before: number;
    beforeEach(() => void (before = process.umask(mask)));
    afterEach(() => void process.umask(before));

    it("MF-1 권한을 주지 않은 폴더 만들기는 보통 mkdir 과 같다", async () => {
      await links.makeFolders(at("made/x/y"));
      fs.mkdirSync(at("plain/x/y"), { recursive: true });
      expect(modesOf("made", "made/x", "made/x/y")).toEqual(modesOf("plain", "plain/x", "plain/x/y"));
    });

    it("MF-2 권한을 주면 새로 만드는 단에만 붙는다", async () => {
      fs.mkdirSync(at("had"));
      fs.chmodSync(at("had"), 0o755);
      await links.makeFolders(at("had/x/y"), 0o700);
      expect(modesOf("had", "had/x", "had/x/y")).toEqual([0o755, 0o700, 0o700]);
    });
  });

  it("PM-06 LF-5 하위까지 지우기는 링크를 따라가지 않는다", async () => {
    put(at("t/1/2/3/x"), "x");
    put(at("t/.hidden"), "h");
    fs.mkdirSync(at("t/empty"));
    fs.symlinkSync(outside, at("t/1/folder-link"));
    fs.symlinkSync(path.join(outside, "f.txt"), at("t/1/2/file-link"));
    fs.symlinkSync("nowhere", at("t/dangling"));
    const before = tree(outside);
    await links.removeTree(at("t"));
    expect(fs.existsSync(at("t"))).toBe(false);
    expect(tree(outside)).toEqual(before);
  });

  it.each(["with space", "한글".normalize("NFC"), "한글".normalize("NFD"), "100%25", "two\nlines", "$&", "a'b"])(
    "LF-6 이름이 %j 여도 된다",
    async (name) => {
      await links.makeFolders(at(name));
      await links.atPath(at(`${name}/${name}`), (o) => fs.promises.writeFile(o, name, { flag: WRITE_NO_LINK }));
      expect(fs.readFileSync(at(`${name}/${name}`), "utf8")).toBe(name);
      await links.removeTree(at(name));
      expect(fs.existsSync(at(name))).toBe(false);
    },
  );

  it("LF-6 바로 위 부모가 / 인 경로와 / 자신도 열린다", async () => {
    expect(await links.atPath("/usr", async (o) => (await fs.promises.lstat(o)).isDirectory())).toBe(true);
    expect(await links.inFolder("/", (o) => fs.promises.readdir(o))).toContain("usr");
  });

  it("LF-7 오류는 부른 경로를 말하고 여는 이름을 말하지 않는다", async () => {
    fs.symlinkSync(outside, at("link"));
    const errors = [
      [at("a/none.txt"), await failure(() => links.atPath(at("a/none.txt"), (o) => fs.promises.readFile(o)))],
      [at("a/b"), await failure(() => links.atPath(at("a/b"), (o) => fs.promises.readFile(o, { flag: WRITE_NO_LINK })))],
      [at("link"), await failure(() => links.inFolder(at("link"), (o) => fs.promises.readdir(o)))],
      [at("gone"), await failure(() => links.removeTree(at("gone")))],
    ] as const;
    for (const [target, error] of errors) {
      expect(`${error.message} ${error.path ?? ""}`).not.toMatch(LEAKS);
      expect(error.message).toContain(target);
    }
  });

  it("LF-8 성공해도 실패해도 연 핸들이 남지 않는다", async () => {
    fs.symlinkSync(outside, at("link"));
    const before = openDescriptors();
    for (let i = 0; i < 200; i++) {
      await links.atPath(at("a/b/f.txt"), (o) => fs.promises.readFile(o));
      await failure(() => links.inFolder(at("link"), (o) => fs.promises.readdir(o)));
      await failure(() => links.inFolder(at("gone"), (o) => fs.promises.readdir(o)));
      await failure(() => links.inFolder(at("a"), () => Promise.reject(new Error("callback"))));
    }
    expect(openDescriptors()).toBe(before);
  });

  it("PM-06 LF-10 다른 프로세스가 폴더를 링크로 계속 바꿔도 밖에는 한 번도 닿지 않는다", { timeout: 90_000 }, async () => {
    const box = at("race/box");
    fs.mkdirSync(at("race/spare"), { recursive: true });
    fs.mkdirSync(box);
    const target = path.join(path.dirname(root), "target");
    const seed = (): void => {
      fs.rmSync(target, { recursive: true, force: true });
      put(path.join(target, "victim"), "v");
      put(path.join(target, "tree/x"), "v");
    };
    seed();
    const flipper = spawn(process.execPath, ["-e", FLIPPER, box, target], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise<void>((resolve) => flipper.stdout.once("data", () => resolve()));
      const before = tree(target);
      const attempts: Readonly<Record<string, (n: number) => Promise<unknown>>> = {
        쓰기: (n) => links.atPath(`${box}/w${String(n % 50)}`, (o) => fs.promises.writeFile(o, "w", { flag: WRITE_NO_LINK })),
        "폴더 만들기": (n) => links.makeFolders(`${box}/d${String(n % 50)}/e`),
        "이름 지우기": async () => {
          await links.atPath(`${box}/victim`, (o) => fs.promises.writeFile(o, "w", { flag: WRITE_NO_LINK }));
          await links.atPath(`${box}/victim`, (o) => fs.promises.unlink(o));
        },
        "하위까지 지우기": async () => {
          await links.makeFolders(`${box}/tree/y`);
          await links.removeTree(`${box}/tree`);
        },
        옮기기: async (n) => {
          put(at(`src${String(n)}`), "m");
          await links.atPath(at(`src${String(n)}`), (from) =>
            links.atPath(`${box}/m${String(n)}`, (to) => moveFileWithoutOverwrite(from, to)),
          );
        },
      };
      for (const [name, attempt] of Object.entries(attempts)) {
        const seen = { done: 0, refused: 0 };
        const until = Date.now() + 10_000;
        for (let n = 0; (seen.done < 20 || seen.refused < 20) && Date.now() < until; n++) {
          try {
            await attempt(n);
            seen.done++;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ELOOP") seen.refused++;
          }
        }
        expect(tree(target), name).toEqual(before);
        expect([name, seen.done > 0, seen.refused > 0]).toEqual([name, true, true]);
      }
    } finally {
      flipper.kill("SIGKILL");
    }
  });
});

/** `box` 를 진짜 폴더 ↔ 밖으로 가는 링크로 계속 바꾼다. */
const FLIPPER = `
const fs = require("node:fs");
const [box, target] = process.argv.slice(1);
const aside = box + "-aside", link = box + "-link";
fs.symlinkSync(target, link);
process.stdout.write("ready");
// 이름이 비는 순간에 시험이 그 폴더를 다시 만들 수 있다 — 치우고 이어 간다.
const place = (from) => {
  for (;;) {
    try { return fs.renameSync(from, box); } catch {}
    try { fs.rmSync(box, { recursive: true, force: true }); } catch {}
  }
};
const wait = () => { for (const until = process.hrtime.bigint() + 200000n; process.hrtime.bigint() < until; ); };
for (;;) {
  fs.renameSync(box, aside); place(link); wait();
  fs.renameSync(box, link); place(aside); wait();
}
`;

describe("linkFreeAccess — 방식 고르기", () => {
  it("이 기계에서 링크를 지나는 길을 거절하는 방식을 준다", async () => {
    fs.symlinkSync(outside, at("link"));
    const links = await linkFreeAccess();
    expect(await links.atPath(at("a/b/f.txt"), (o) => fs.promises.readFile(o, "utf8"))).toBe("in");
    expect(await failure(() => links.atPath(at("link/f.txt"), (o) => fs.promises.readFile(o)))).toMatchObject({ code: "ELOOP" });
  });

  const lookupFails = (code: string) =>
    vi.spyOn(fs.promises, "access").mockRejectedValueOnce(Object.assign(new Error(`${code}: lookup`), { code }));

  it.runIf(process.platform === "darwin")("PM-06 LF-9 /.nofollow 가 없는 Mac 에서는 필요한 버전을 말하고 거절한다", async () => {
    const access = lookupFails("ENOENT");
    const error = await failure(() => linkFreeAccess());
    expect(access).toHaveBeenCalledTimes(1);
    expect(error.code).toBe("NEEDS_MACOS_15_2");
    expect(error.message).toContain("macOS 15.2");
    expect(error.message).not.toMatch(LEAKS);
  });

  it.runIf(process.platform === "darwin").each(["EACCES", "EIO"])("LF-11 확인이 %s 로 실패하면 버전 탓으로 돌리지 않는다", async (code) => {
    lookupFails(code);
    const error = await failure(() => linkFreeAccess());
    expect(error.code).toBe(code);
    expect(error.message).not.toContain("15.2");
  });
});
