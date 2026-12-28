import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { narrowToOwner } from "../../../src/platform/fs/owner-only-dir.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../helpers/temp-dir.js";

describe("narrowToOwner (T-2330)", () => {
  let root: string;
  let dir: string;

  beforeEach(async () => {
    root = await makeTempDirAsync("sponge-owner-only-");
    dir = path.join(root, "d");
  });
  afterEach(async () => {
    await cleanupDirAsync(root);
  });

  it.each([
    [0o755, 0o700],
    [0o777, 0o700],
    [0o750, 0o700],
    [0o701, 0o700],
    [0o700, 0o700],
    [0o500, 0o500],
    [0o555, 0o500],
  ])("WG-30 %o → %o — 그룹·기타 비트만 지운다", async (before, after) => {
    await fs.mkdir(dir);
    await fs.chmod(dir, before);
    try {
      await narrowToOwner(dir);
      expect((await fs.stat(dir)).mode & 0o777).toBe(after);
    } finally {
      await fs.chmod(dir, 0o700);
    }
  });

  it("WG-31 없는 폴더면 던지고 만들지 않는다", async () => {
    await expect(narrowToOwner(dir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("WG-32 일반 파일이면 ENOTDIR 로 던지고 권한을 바꾸지 않는다", async () => {
    await fs.writeFile(dir, "not a folder");
    await fs.chmod(dir, 0o644);
    await expect(narrowToOwner(dir)).rejects.toMatchObject({ code: "ENOTDIR" });
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o644);
    expect(await fs.readFile(dir, "utf8")).toBe("not a folder");
  });
});
