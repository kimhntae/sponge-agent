/** T-2409 WN — 아무것도 없는 자리에만 쓴다. */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeNewFile } from "../../../src/platform/fs/write-new-file.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let root: string;
const at = (name: string): string => path.join(root, name);
const BYTES = Buffer.from([0, 1, 2, 255]);

beforeEach(() => {
  root = makeTempDir("sponge-write-new-");
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(root);
});

describe("writeNewFile (T-2409)", () => {
  it("WN1 없는 경로에 그 바이트로, 0600 으로 만든다", async () => {
    expect(await writeNewFile(at("a"), BYTES)).toBe(true);
    expect(fs.readFileSync(at("a")).equals(BYTES)).toBe(true);
    expect(fs.statSync(at("a")).mode & 0o777).toBe(0o600);
  });

  it("WN2·WN3 파일이나 폴더가 있으면 그대로 두고 쓰지 않는다", async () => {
    fs.writeFileSync(at("a"), "먼저");
    fs.mkdirSync(at("d"));
    fs.writeFileSync(at("d/in"), "안");
    expect([await writeNewFile(at("a"), BYTES), await writeNewFile(at("d"), BYTES)]).toEqual([false, false]);
    expect(fs.readFileSync(at("a"), "utf8")).toBe("먼저");
    expect(fs.readFileSync(at("d/in"), "utf8")).toBe("안");
  });

  it("WN4 링크를 따라가지 않는다 — 대상이 있든 없든", async () => {
    fs.writeFileSync(at("target"), "대상");
    fs.symlinkSync(at("target"), at("live"));
    fs.symlinkSync(at("missing"), at("dangling"));
    expect([await writeNewFile(at("live"), BYTES), await writeNewFile(at("dangling"), BYTES)]).toEqual([false, false]);
    expect(fs.readFileSync(at("target"), "utf8")).toBe("대상");
    expect(fs.existsSync(at("missing"))).toBe(false);
    expect(fs.readlinkSync(at("dangling"))).toBe(at("missing"));
  });

  it("WN5 쓰다 실패하면 반쪽 파일을 치우고, 열지 못했으면 아무것도 지우지 않는다", async () => {
    const open = fsp.open;
    vi.spyOn(fsp, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, "writeFile").mockImplementation(async () => {
        await handle.write("반쪽");
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      });
      return handle;
    });
    await expect(writeNewFile(at("a"), BYTES)).rejects.toMatchObject({ code: "ENOSPC" });
    expect(fs.readdirSync(root)).toEqual([]);

    fs.writeFileSync(at("a"), "먼저");
    const rm = vi.spyOn(fsp, "rm");
    expect(await writeNewFile(at("a"), BYTES)).toBe(false);
    expect(rm).not.toHaveBeenCalled();
  });
});
