import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MovedFileLeftBehindError,
  moveFileWithoutOverwrite,
  type MoveFileOps,
} from "../../../src/platform/fs/move-file.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

/** 덮지 않는 파일 옮기기 (T-1771 MV) — 실제 파일로 하고, 일부러 낼 수 없는 실패만 주입한다. */
let root: string;
let from: string;
let to: string;

const failing = (code: string) => async (): Promise<never> => {
  throw Object.assign(new Error(code), { code });
};
const read = (target: string): string => fs.readFileSync(target, "utf8");

beforeEach(() => {
  root = makeTempDir("sponge-move-file-");
  from = path.join(root, "from.md");
  to = path.join(root, "to.md");
  fs.writeFileSync(from, "content\n");
});
afterEach(() => cleanupDir(root));

describe("moveFileWithoutOverwrite", () => {
  it("MV-1 같은 디스크에서는 같은 inode 로 옮겨지고 원본 이름이 없어진다", async () => {
    const { ino } = fs.statSync(from);
    await moveFileWithoutOverwrite(from, to);
    expect(fs.existsSync(from)).toBe(false);
    expect(read(to)).toBe("content\n");
    expect(fs.statSync(to).ino).toBe(ino);
  });

  it.each<[string, () => void, () => void]>([
    ["파일", () => fs.writeFileSync(to, "theirs"), () => expect(read(to)).toBe("theirs")],
    ["폴더", () => fs.mkdirSync(to), () => expect(fs.readdirSync(to)).toEqual([])],
    [
      "심링크",
      () => {
        fs.writeFileSync(path.join(root, "target"), "t");
        fs.symlinkSync("target", to);
      },
      () => {
        expect(fs.readlinkSync(to)).toBe("target");
        expect(read(path.join(root, "target"))).toBe("t");
      },
    ],
    [
      "끊긴 심링크",
      () => fs.symlinkSync("nowhere", to),
      () => {
        expect(fs.readlinkSync(to)).toBe("nowhere");
        expect(fs.existsSync(path.join(root, "nowhere"))).toBe(false);
      },
    ],
  ])("MV-2 목적지에 %s 이(가) 있으면 덮지 않고 실패한다 — 사본으로 넘어가지 않는다", async (_name, place, unchanged) => {
    place();
    const createExclusive = vi.fn<MoveFileOps["createExclusive"]>();
    await expect(moveFileWithoutOverwrite(from, to, { createExclusive })).rejects.toMatchObject({ code: "EEXIST" });
    expect(createExclusive).not.toHaveBeenCalled();
    expect(read(from)).toBe("content\n");
    unchanged();
  });

  it("MV-2 from 과 to 가 같으면 실패하고 파일은 그대로다", async () => {
    await expect(moveFileWithoutOverwrite(from, from)).rejects.toMatchObject({ code: "EEXIST" });
    expect(read(from)).toBe("content\n");
  });

  it.each(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "EMLINK"])(
    "MV-3 링크가 %s 로 안 되면 사본으로 옮기고 시각과 권한을 지킨다",
    async (code) => {
      const when = new Date("2026-01-02T03:04:05.000Z");
      fs.utimesSync(from, when, when);
      fs.chmodSync(from, 0o640);
      await moveFileWithoutOverwrite(from, to, { link: failing(code) });
      expect(fs.existsSync(from)).toBe(false);
      expect(read(to)).toBe("content\n");
      const moved = fs.statSync(to);
      expect(Math.round(moved.mtimeMs)).toBe(when.getTime());
      expect(moved.mode & 0o777).toBe(0o640);
    },
  );

  it.each(["EACCES", "ENOSPC", "EIO"])("MV-4 링크가 %s 로 실패하면 사본을 시도하지 않는다", async (code) => {
    const createExclusive = vi.fn<MoveFileOps["createExclusive"]>();
    await expect(
      moveFileWithoutOverwrite(from, to, { link: failing(code), createExclusive }),
    ).rejects.toMatchObject({ code });
    expect(createExclusive).not.toHaveBeenCalled();
    expect(read(from)).toBe("content\n");
    expect(fs.existsSync(to)).toBe(false);
  });

  it("MV-5 링크가 안 되는 사이에 목적지가 생겼으면 그 파일을 덮지도 걷지도 않는다", async () => {
    const link = async (): Promise<void> => {
      fs.writeFileSync(to, "theirs");
      await failing("EXDEV")();
    };
    await expect(moveFileWithoutOverwrite(from, to, { link })).rejects.toMatchObject({ code: "EEXIST" });
    expect(read(to)).toBe("theirs");
    expect(read(from)).toBe("content\n");
  });

  it("MV-6 사본을 쓰다 실패하면 반쯤 쓴 목적지를 걷고 원본은 온전하다", async () => {
    const copy = async (_from: string, target: string): Promise<void> => {
      fs.writeFileSync(target, "con");
      await failing("ENOSPC")();
    };
    await expect(
      moveFileWithoutOverwrite(from, to, { link: failing("EXDEV"), copy }),
    ).rejects.toMatchObject({ code: "ENOSPC" });
    expect(read(from)).toBe("content\n");
    expect(fs.existsSync(to)).toBe(false);
  });

  /** The source's name cannot be removed; anything else can. */
  const keepsSource: MoveFileOps["unlink"] = async (target) => {
    if (target === from) await failing("EACCES")();
    await fs.promises.unlink(target);
  };

  it.each<[string, Partial<MoveFileOps>]>([
    ["링크", {}],
    ["사본", { link: failing("EXDEV") }],
  ])("MV-7 %s 길에서 원본을 못 지우면 만든 목적지를 걷고 실패한다", async (_name, ops) => {
    await expect(moveFileWithoutOverwrite(from, to, { ...ops, unlink: keepsSource })).rejects.toMatchObject({
      code: "EACCES",
    });
    expect(read(from)).toBe("content\n");
    expect(fs.existsSync(to)).toBe(false);
  });

  it.each<[string, Partial<MoveFileOps>]>([
    ["링크", {}],
    ["사본", { link: failing("EXDEV") }],
  ])("MV-8 %s 길에서 목적지도 못 걷으면 두 자리에 있다고 알린다", async (_name, ops) => {
    const failure = moveFileWithoutOverwrite(from, to, { ...ops, unlink: failing("EACCES") });
    await expect(failure).rejects.toBeInstanceOf(MovedFileLeftBehindError);
    await expect(failure).rejects.toMatchObject({ code: "EACCES" });
    expect(read(from)).toBe("content\n");
    expect(read(to)).toBe("content\n");
  });

  it("MV-9 시각 보존에 실패하면 원본만 온전히 남는다", async () => {
    await expect(
      moveFileWithoutOverwrite(from, to, { link: failing("EXDEV"), keepAttributes: failing("EPERM") }),
    ).rejects.toMatchObject({ code: "EPERM" });
    expect(read(from)).toBe("content\n");
    expect(fs.existsSync(to)).toBe(false);
  });

  it("원본 이름이 그 사이 없어졌으면 새 파일을 남긴다 — 걷으면 내용을 잃는다", async () => {
    const unlink: MoveFileOps["unlink"] = async (target) => {
      fs.unlinkSync(target);
      await failing("ENOENT")();
    };
    await moveFileWithoutOverwrite(from, to, { unlink });
    expect(read(to)).toBe("content\n");
  });

  it.each<[string, Buffer, number]>([
    ["1바이트", Buffer.from("x"), 0o600],
    ["0바이트", Buffer.alloc(0), 0o755],
    ["버퍼보다 큰 이진 파일", Buffer.from(Array.from({ length: 3_000_000 }, (_, i) => (i * 7) % 256)), 0o755],
  ])("MV-L1 T-2423 기본 사본 길이 내용·모드·시각을 지킨다 — %s", async (_name, bytes, mode) => {
    fs.writeFileSync(from, bytes);
    fs.chmodSync(from, mode);
    fs.utimesSync(from, new Date("2026-01-02T03:04:05Z"), new Date("2026-02-03T04:05:06Z"));
    await moveFileWithoutOverwrite(from, to, { link: failing("EXDEV") });
    const made = fs.statSync(to);
    expect(fs.readFileSync(to).equals(bytes)).toBe(true);
    expect([made.mode & 0o777, made.mtime.toISOString()]).toEqual([mode, "2026-02-03T04:05:06.000Z"]);
    expect(fs.existsSync(from)).toBe(false);
  });

  it.each(["원본", "목적지"])("PM-06 MV-L2 T-2423 사본 길에서 %s 이름이 링크로 바뀌면 실패하고 가리키는 파일은 그대로다", async (which) => {
    const secret = path.join(root, "secret");
    fs.writeFileSync(secret, "secret", { mode: 0o640 });
    const before = fs.statSync(secret);
    const swapped = (name: string): void => {
      fs.rmSync(name, { force: true });
      fs.symlinkSync(secret, name);
    };
    const link: MoveFileOps["link"] = async () => {
      if (which === "원본") swapped(from);
      await failing("EXDEV")();
    };
    const createExclusive: MoveFileOps["createExclusive"] = async (target) => {
      fs.writeFileSync(target, "");
      if (which === "목적지") swapped(to);
    };
    await expect(moveFileWithoutOverwrite(from, to, { link, createExclusive })).rejects.toMatchObject({ code: "ELOOP" });
    const after = fs.statSync(secret);
    expect(read(secret)).toBe("secret");
    expect([after.mode, after.mtimeMs]).toEqual([before.mode, before.mtimeMs]);
    expect(fs.existsSync(to)).toBe(false);
  });
});
