import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";

/** 옮기기 함수 자체가 실패하면 알리지 않는다(T-1776). 그 함수를 대역으로 바꾸므로 파일을 따로 둔다. */
const move = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("../../../../src/platform/fs/move-file.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/platform/fs/move-file.js")>()),
  moveFileWithoutOverwrite: move,
}));

const { createMoveFileTool } = await import("../../../../src/adapters/tools/fs/move-file-tool.js");
const { MovedFileLeftBehindError } = await import("../../../../src/platform/fs/move-file.js");

let root: string;
beforeEach(() => {
  root = fs.realpathSync.native(makeTempDir("sponge-move-declared-"));
  fs.writeFileSync(path.join(root, "a.md"), "a\n");
});
afterEach(() => cleanupDir(root));

describe("move_file 의 실패한 옮기기 (T-1776)", () => {
  it.each<[string, () => Error]>([
    ["사본을 치우지 못한 실패", () => new MovedFileLeftBehindError(Object.assign(new Error("EIO"), { code: "EIO" }))],
    ["일반 실패", () => Object.assign(new Error("EACCES"), { code: "EACCES" })],
  ])("AT-M3 %s 는 알리지 않는다", async (_name, failure) => {
    move.mockRejectedValueOnce(failure());
    const fileMoved = vi.fn();
    const registry = toolRegistryForTest([createMoveFileTool(root, undefined, { fileMoved })]);
    await expect(registry.executeTool("move_file", { from: "a.md", to: "b.md" })).rejects.toThrow();
    expect(move).toHaveBeenCalled();
    expect(fileMoved).not.toHaveBeenCalled();
  });
});
