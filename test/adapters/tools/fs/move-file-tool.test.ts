import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMoveFileTool } from "../../../../src/adapters/tools/fs/move-file-tool.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { makeLogger } from "../../../helpers/logger.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";
import { resolveBin } from "../../../helpers/git-env.js";

/** `move_file` 본문 (T-1771 ME-10). 경로 판정과 승인은 `tool-executor-move-file.test.ts` 가 본다. */
const COPY = MODEL_COPY.results.fsErrors;

let root: string;
const at = (rel: string): string => path.join(root, rel);
const move = (from: string, to: string, logger = makeLogger()): Promise<unknown> =>
  toolRegistryForTest([createMoveFileTool(root, logger)]).executeTool("move_file", { from, to });

beforeEach(() => {
  root = fs.realpathSync.native(makeTempDir("sponge-move-tool-"));
  fs.writeFileSync(at("a.md"), "a\n");
});
afterEach(() => cleanupDir(root));

describe("move_file", () => {
  it("없는 부모 폴더를 만들어 옮기고, 로그에 경로를 남기지 않는다", async () => {
    const logger = makeLogger();
    expect(await move("a.md", "docs/new/b.md", logger)).toBe(`Moved ${at("a.md")} to ${at("docs/new/b.md")}`);
    expect(fs.existsSync(at("a.md"))).toBe(false);
    expect(fs.readFileSync(at("docs/new/b.md"), "utf8")).toBe("a\n");
    expect(logger.info).toHaveBeenCalledWith("tool.move_file.completed", { bytes: 2 });
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(root);
  });

  it.each<[string, () => void]>([
    ["폴더", () => fs.mkdirSync(at("src"))],
    ["파일을 가리키는 심링크", () => fs.symlinkSync("a.md", at("src"))],
    [
      "폴더를 가리키는 심링크",
      () => {
        fs.mkdirSync(at("dir"));
        fs.symlinkSync("dir", at("src"));
      },
    ],
    ["끊긴 심링크", () => fs.symlinkSync("nowhere", at("src"))],
    ["FIFO", () => void execFileSync(resolveBin("mkfifo"), [at("src")])],
  ])("ME-10 원본이 %s 면 옮기지 않고 목적지 폴더도 만들지 않는다", async (_name, place) => {
    place();
    const before = fs.lstatSync(at("src"));
    await expect(move("src", "out/b")).rejects.toThrow(COPY.moveNotAFile);
    const after = fs.lstatSync(at("src"));
    expect([after.ino, after.mode]).toEqual([before.ino, before.mode]);
    expect(fs.readFileSync(at("a.md"), "utf8")).toBe("a\n");
    expect(fs.existsSync(at("out"))).toBe(false);
  });

  it("ME-10 원본이 없으면 실패하고 목적지 폴더를 만들지 않는다", async () => {
    await expect(move("none.md", "out/b.md")).rejects.toThrow("the source does not exist");
    expect(fs.existsSync(at("out"))).toBe(false);
  });

  it("ME-10 목적지에 파일이나 폴더가 있으면 덮지 않는다", async () => {
    fs.writeFileSync(at("taken.md"), "theirs");
    fs.mkdirSync(at("folder"));
    for (const to of ["taken.md", "folder", "a.md"]) {
      await expect(move("a.md", to), to).rejects.toThrow(COPY.moveExists);
    }
    expect(fs.readFileSync(at("taken.md"), "utf8")).toBe("theirs");
    expect(fs.readdirSync(at("folder"))).toEqual([]);
    expect(fs.readFileSync(at("a.md"), "utf8")).toBe("a\n");
  });

  it("ME-10 부모 자리에 파일이 있으면 그대로 두고 실패한다", async () => {
    fs.writeFileSync(at("file"), "f");
    for (const to of ["file/b.md", "file/sub/b.md"]) {
      await expect(move("a.md", to), to).rejects.toThrow("cannot make the destination folder");
    }
    expect(fs.readFileSync(at("file"), "utf8")).toBe("f");
    expect(fs.readFileSync(at("a.md"), "utf8")).toBe("a\n");
  });
});

describe("move_file 이 옮긴 것을 알린다 (T-1776)", () => {
  const moveTelling = (from: string, to: string, fileMoved?: (from: string, to: string) => void): Promise<unknown> =>
    toolRegistryForTest([
      createMoveFileTool(root, undefined, fileMoved === undefined ? undefined : { fileMoved }),
    ]).executeTool("move_file", { from, to });

  it("AT-M1 링크를 푼 절대경로 둘로 한 번 알리고, 받는 쪽이 없어도 옮긴다", async () => {
    fs.mkdirSync(at("real"));
    fs.symlinkSync("real", at("link"));
    fs.writeFileSync(at("real/x.md"), "x\n");
    const fileMoved = vi.fn();
    await moveTelling("link/x.md", "link/y.md", fileMoved);
    expect(fileMoved.mock.calls).toEqual([[at("real/x.md"), at("real/y.md")]]);
    await moveTelling("a.md", "b.md");
    expect(fs.readFileSync(at("b.md"), "utf8")).toBe("a\n");
  });

  it.each<[string, string, string, string]>([
    ["원본이 없음", "none.md", "out.md", "the source does not exist"],
    ["목적지가 있음", "a.md", "taken.md", COPY.moveExists],
    ["목적지의 부모가 파일", "a.md", "taken.md/b.md", "cannot make the destination folder"],
    ["원본이 폴더", "folder", "out", COPY.moveNotAFile],
  ])("AT-M2 %s — 실패하면 알리지 않는다", async (_name, from, to, message) => {
    fs.writeFileSync(at("taken.md"), "theirs");
    fs.mkdirSync(at("folder"));
    const fileMoved = vi.fn();
    await expect(moveTelling(from, to, fileMoved)).rejects.toThrow(message);
    expect(fileMoved).not.toHaveBeenCalled();
  });

  it("AT-M4 알리는 순간 원본은 없고 목적지에 내용이 있다", async () => {
    const seen: [boolean, string][] = [];
    await moveTelling("a.md", "b.md", (from, to) => seen.push([fs.existsSync(from), fs.readFileSync(to, "utf8")]));
    expect(seen).toEqual([[false, "a\n"]]);
  });
});
