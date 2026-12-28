/** 에이전트 셸의 전용 `TMPDIR` 폴더 (T-2345) — 소유자 전용으로 만들고, 링크나 남의 폴더는 쓰지도 지우지도 않는다. */
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentTempDir, type AgentTempDir } from "../../../src/platform/sandbox/agent-temp-dir.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const modeOf = (target: string): number => statSync(target).mode & 0o777;

describe("platform/sandbox/agent-temp-dir", () => {
  let root: string;
  let zone: string;
  let logger: MockLogger;
  const make = (extra: { dataDir?: string; uid?: number } = {}): AgentTempDir =>
    agentTempDir({ dataDir: "/data/a", hostTempDir: zone, logger, ...extra });
  /** 그 자리의 경로 — 한 번 만들었다 지워 이름만 얻는다. */
  const place = (): string => {
    const dir = make().ensure()!;
    rmSync(dir, { recursive: true });
    return dir;
  };

  beforeEach(() => {
    root = realpathSync.native(makeTempDir("sponge-atd-"));
    zone = path.join(root, "zone");
    mkdirSync(zone);
    logger = makeLogger();
  });
  afterEach(() => cleanupDir(root));

  it("A-1 umask 와 무관하게 0700 폴더를 구역 바로 아래에 만들고, 다시 물어도 같다", () => {
    const before = process.umask();
    try {
      for (const umask of [0, 0o022, 0o077, 0o777]) {
        process.umask(umask);
        const dir = make().ensure();
        expect(path.dirname(dir!)).toBe(zone);
        expect(modeOf(dir!)).toBe(0o700);
        expect(make().ensure()).toBe(dir);
        rmSync(dir!, { recursive: true });
      }
    } finally {
      process.umask(before);
    }
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("A-2 비정상 종료 뒤 남은 내 폴더는 이어 쓰고, 넓은 권한은 0700 으로 좁힌다", () => {
    const dir = place();
    for (const mode of [0o755, 0o777]) {
      mkdirSync(dir);
      chmodSync(dir, mode);
      writeFileSync(path.join(dir, "keep"), "x");
      expect(make().ensure()).toBe(dir);
      expect(modeOf(dir)).toBe(0o700);
      expect(readFileSync(path.join(dir, "keep"), "utf8")).toBe("x");
      rmSync(dir, { recursive: true });
    }
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("A-3 이름은 데이터 폴더마다 하나이고 그 경로를 드러내지 않는다", () => {
    const a = make({ dataDir: "/data/a" }).ensure()!;
    expect(make({ dataDir: "/data/a/" }).ensure()).toBe(a);
    expect(make({ dataDir: "/data/b" }).ensure()).not.toBe(a);
    expect(path.basename(a)).toMatch(/^sponge-agent-[0-9a-f]{8}$/);
  });

  it("A-4 A-6 그 자리가 링크·끊긴 링크·파일이면 쓰지도 지우지도 않고, 가리키던 폴더는 그대로다", async () => {
    const dir = place();
    const other = path.join(root, "other");
    mkdirSync(other, { mode: 0o755 });
    chmodSync(other, 0o755);
    writeFileSync(path.join(other, "keep"), "x");
    for (const put of [
      () => symlinkSync(other, dir),
      () => symlinkSync(path.join(root, "gone"), dir),
      () => writeFileSync(dir, "file"),
    ]) {
      put();
      logger.warn.mockClear();
      const temp = make();
      expect(temp.ensure()).toBeNull();
      expect(temp.ensure()).toBeNull();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]![0]).toBe("agent_temp_dir.unusable");
      await temp.remove();
      expect(readdirSync(zone)).toEqual([path.basename(dir)]);
      expect(modeOf(other)).toBe(0o755);
      expect(readdirSync(other)).toEqual(["keep"]);
      rmSync(dir);
    }
  });

  it("A-5 다른 사용자의 폴더는 쓰지도 지우지도 않고 권한도 바꾸지 않는다", async () => {
    const dir = place();
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    const stranger = make({ uid: (process.geteuid?.() ?? 0) + 1 });
    expect(stranger.ensure()).toBeNull();
    await stranger.remove();
    expect(modeOf(dir)).toBe(0o777);
    expect(logger.warn.mock.calls.map(([event]) => event)).toEqual(["agent_temp_dir.unusable", "agent_temp_dir.cleanup_failed"]);
  });

  it("A-7 지울 때 안의 링크를 따라가지 않는다", async () => {
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "keep"), "x");
    const temp = make();
    const dir = temp.ensure()!;
    symlinkSync(outside, path.join(dir, "link"));
    await temp.remove();
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(outside)).toEqual(["keep"]);
  });

  it("A-8 다 지우지 못하면 경고 하나, 이미 없으면 조용하다 — 어느 쪽도 던지지 않는다", async () => {
    const temp = make();
    const dir = temp.ensure()!;
    await temp.remove();
    await temp.remove();
    expect(logger.warn).not.toHaveBeenCalled();
    if (process.geteuid?.() === 0) return; // root 는 0000 폴더도 지운다.
    temp.ensure();
    const locked = path.join(dir, "locked");
    mkdirSync(path.join(locked, "in"), { recursive: true });
    chmodSync(locked, 0);
    await temp.remove();
    chmodSync(locked, 0o700);
    expect(logger.warn.mock.calls.map(([event]) => event)).toEqual(["agent_temp_dir.cleanup_failed"]);
  });

  it("A-9 흔한 macOS 사용자별 임시 폴더의 실경로에 붙여도 84자를 넘지 않는다 — tsx 의 소켓 한도", () => {
    const usual = `/private/var/folders/ab/${"x".repeat(30)}/T`;
    expect(usual).toHaveLength(56);
    expect(path.join(usual, path.basename(make().ensure()!)).length).toBeLessThanOrEqual(84);
  });
});
