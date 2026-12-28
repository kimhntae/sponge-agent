/** T-2367 — 자식이 시작할 때 읽는 파일의 폴더 준비를 두 쓰임이 함께 쓴다. 규칙 자체는 `claudecode/child-files.test.ts` F1~F10 이 본다. */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareChildFilesDir } from "../../../src/platform/fs/child-files-dir.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { failFsCalls } from "../../helpers/fs-failure.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

describe("prepareChildFilesDir — sandbox.launch_files", () => {
  let root: string;
  let dir: string;
  let logger: InMemoryStructuredLogger;
  const prepare = (otherGatewayAlive = false): void =>
    prepareChildFilesDir({ dir, create: true, otherGatewayAlive, logger, events: "sandbox.launch_files" });
  const leave = (): void => {
    for (const name of ["sponge-bwrap-a", "sponge-bwrap-b"]) {
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      fs.writeFileSync(path.join(dir, name, "seccomp.bpf"), "x");
    }
  };
  beforeEach(() => {
    root = makeTempDir("sponge-child-files-dir-");
    dir = path.join(root, "state", "sandbox-files");
    logger = new InMemoryStructuredLogger();
  });
  afterEach(() => cleanupDir(root));

  it("D1 하위 폴더째 비우고 폴더는 소유자 전용, 이벤트 이름은 받은 앞부분으로", () => {
    leave();
    prepare();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(logger.snapshot().map((e) => e.event)).toEqual(["sandbox.launch_files.leftovers_removed"]);
    expect(logger.snapshot()).toMatchObject([{ level: "info", removed: 2 }]);
  });

  it("D2 다른 Gateway 가 살아 있으면 남기고 알린다", () => {
    leave();
    prepare(true);
    expect(fs.readdirSync(dir)).toHaveLength(2);
    expect(logger.snapshot()).toMatchObject([{ level: "info", event: "sandbox.launch_files.cleanup_skipped", reason: "another-gateway" }]);
  });

  it("D2 지우지 못한 것은 경고로 남기고 나머지는 지운다", () => {
    leave();
    const stuck = path.join(dir, "sponge-bwrap-a");
    const failure = failFsCalls(fs, "rmSync", (p) => p === stuck);
    try {
      prepare();
    } finally {
      failure.restore();
    }
    expect(fs.readdirSync(dir)).toEqual(["sponge-bwrap-a"]);
    expect(logger.snapshot()).toMatchObject([
      { level: "warn", event: "sandbox.launch_files.cleanup_failed", path: stuck, error: expect.stringContaining("EACCES") },
      { event: "sandbox.launch_files.leftovers_removed", removed: 1 },
    ]);
  });

  it("D2 자리가 링크면 거절하고 대상은 그대로다", () => {
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep"), "user");
    fs.mkdirSync(path.dirname(dir));
    fs.symlinkSync(outside, dir);
    expect(() => prepare()).toThrow();
    expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("user");
  });
});
