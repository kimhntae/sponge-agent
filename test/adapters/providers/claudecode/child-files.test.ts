/** T-2366 — claude 가 시작할 때 읽는 파일의 폴더: 소유자 전용, 시작 때 비우기, 링크를 따라가지 않기 (실제 fs). */
import fs from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareChildFilesDir, writeChildFile } from "../../../../src/adapters/providers/claudecode/child-files.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { failFsCalls } from "../../../helpers/fs-failure.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

let root: string;
let dir: string;
let outside: string;
let logger: InMemoryStructuredLogger;
let umask: number;

const modeOf = (p: string): number => fs.statSync(p).mode & 0o777;
const events = (): string[] => logger.snapshot().map((e) => e.event);
const prepare = (over: { create?: boolean; otherGatewayAlive?: boolean } = {}): void =>
  prepareChildFilesDir({ dir, create: true, otherGatewayAlive: false, logger, ...over });

beforeEach(() => {
  umask = process.umask(0o022);
  root = makeTempDir("sponge-child-files-");
  dir = join(root, "state", "cli-files");
  outside = join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, "keep"), "user");
  logger = new InMemoryStructuredLogger();
});
afterEach(() => {
  process.umask(umask);
  cleanupDir(root);
});

describe("prepareChildFilesDir", () => {
  it("F1 없는 폴더는 소유자 전용으로 만든다", () => {
    prepare();
    expect(modeOf(dir)).toBe(0o700);
    expect(events()).toEqual([]);
  });

  it("F2 이미 넓은 권한이면 좁힌다", () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o755);
    prepare();
    expect(modeOf(dir)).toBe(0o700);
  });

  const leave = (): void => {
    fs.mkdirSync(join(dir, "sub"), { recursive: true });
    for (const name of ["sponge-mcp-a.json", "sponge-sp-b.txt", join("sub", "c")]) fs.writeFileSync(join(dir, name), "x");
  };

  it("F5 남은 것을 모두 지우고 폴더는 남긴다", () => {
    leave();
    prepare();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(logger.snapshot()).toMatchObject([{ level: "info", event: "claudecode.child_files.leftovers_removed", removed: 3 }]);
  });

  it("F6 다른 Gateway 가 살아 있으면 지우지 않고 알린다", () => {
    leave();
    fs.chmodSync(dir, 0o755);
    prepare({ otherGatewayAlive: true });
    expect(fs.readdirSync(dir)).toHaveLength(3);
    expect(modeOf(dir)).toBe(0o700);
    expect(logger.snapshot()).toMatchObject([
      { level: "info", event: "claudecode.child_files.cleanup_skipped", reason: "another-gateway" },
    ]);
  });

  it("F7 꺼져 있고 폴더가 없으면 아무 일도 하지 않는다", () => {
    prepare({ create: false });
    expect(fs.existsSync(dir)).toBe(false);
    expect(events()).toEqual([]);
  });

  it("F8 안의 링크는 링크만 지운다", () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(join(outside, "keep"), join(dir, "file-link"));
    fs.symlinkSync(outside, join(dir, "dir-link"));
    prepare();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.readFileSync(join(outside, "keep"), "utf8")).toBe("user");
  });

  it("F9 폴더 자리가 링크거나 파일이면 켜진 때는 거절하고, 꺼진 때도 대상을 건드리지 않는다", () => {
    fs.chmodSync(outside, 0o755);
    fs.mkdirSync(join(root, "state"));
    fs.symlinkSync(outside, dir);
    expect(() => prepare()).toThrow();
    expect(() => prepare({ create: false })).not.toThrow();
    expect(events()).toEqual(["claudecode.child_files.cleanup_failed"]);
    expect(modeOf(outside)).toBe(0o755);
    expect(fs.readFileSync(join(outside, "keep"), "utf8")).toBe("user");

    fs.unlinkSync(dir);
    fs.writeFileSync(dir, "not a folder");
    expect(() => prepare()).toThrow();
    expect(fs.readFileSync(dir, "utf8")).toBe("not a folder");
  });

  it("F10 지우지 못한 것은 경고로 남기고 나머지는 지운다", () => {
    leave();
    const stuck = join(dir, "sponge-mcp-a.json");
    const failure = failFsCalls(fs, "rmSync", (p) => p === stuck);
    try {
      prepare();
    } finally {
      failure.restore();
    }
    expect(fs.readdirSync(dir)).toEqual(["sponge-mcp-a.json"]);
    expect(logger.snapshot()).toMatchObject([
      { level: "warn", event: "claudecode.child_files.cleanup_failed", path: stuck, error: expect.stringContaining("EACCES") },
      { event: "claudecode.child_files.leftovers_removed", removed: 2 },
    ]);
  });
});

describe("writeChildFile", () => {
  it("F3 소유자만 읽는 파일로 쓰고 경로를 돌려준다", async () => {
    prepare();
    const file = await writeChildFile(dir, "a.json", "내용");
    expect(file).toBe(join(dir, "a.json"));
    expect(fs.readFileSync(file, "utf8")).toBe("내용");
    expect(modeOf(file)).toBe(0o600);
  });

  it("F4 있는 파일·링크 위에 쓰지 않고, 없는 폴더를 만들지 않는다", async () => {
    await expect(writeChildFile(dir, "a", "new")).rejects.toMatchObject({ code: "ENOENT" });
    expect(fs.existsSync(dir)).toBe(false);
    prepare();
    fs.writeFileSync(join(dir, "a"), "old");
    fs.symlinkSync(join(outside, "keep"), join(dir, "b"));
    await expect(writeChildFile(dir, "a", "new")).rejects.toMatchObject({ code: "EEXIST" });
    await expect(writeChildFile(dir, "b", "new")).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.readFileSync(join(dir, "a"), "utf8")).toBe("old");
    expect(fs.readFileSync(join(outside, "keep"), "utf8")).toBe("user");
  });
});
