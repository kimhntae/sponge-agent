/**
 * T-2337·T-2343 — Gateway 시작은 넓게 열린 sponge 폴더를 소유자 전용으로 좁힌다. 좁히지 못해도 시작하고, 그 폴더만 경고로 남는다.
 * 여섯 폴더 모두 `assembleFoundation` 한 곳이 좁힌다 — 그래서 여기서는 그 조립만 부른다.
 * 권한 변경 실패는 `chmod` 를 바꿔 만든다: 테스트는 자기 폴더의 소유자라 실제로는 실패하지 않는다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";

const denied = vi.hoisted(() => new Set<string>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const chmod: typeof actual.chmod = async (target, mode) => {
    if (!denied.has(String(target))) return actual.chmod(target, mode);
    throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${String(target)}'`), { code: "EPERM" });
  };
  return { ...actual, chmod, default: { ...actual, chmod } };
});

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { getDefaultDataLayout } from "../../../../src/platform/config/default-paths.js";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";

describe("assembleFoundation — sponge 폴더 좁히기 (T-2337·T-2343)", () => {
  let dir: string;
  let umask: number;

  beforeEach(async () => {
    umask = process.umask(0o022);
    dir = await makeTempDirAsync("sponge-state-narrow-");
    vi.stubEnv("SPONGE_DATA_DIR", path.join(dir, "data"));
    vi.stubEnv("SPONGE_WORKING_DIR", path.join(dir, "work"));
  });
  afterEach(async () => {
    process.umask(umask);
    denied.clear();
    vi.unstubAllEnvs();
    await cleanupDirAsync(dir);
  });

  /** Assembles only the foundation and returns the warnings about folders it could not narrow. */
  async function warningsOfStart() {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    return foundation.logs().filter((entry) => entry.event === "data.dir_not_narrowed");
  }

  it("SA-19 조립은 성공하고, 못 좁힌 폴더마다 경고 하나에 폴더와 이유가 있으며, 나머지는 좁혀진다", async () => {
    const layout = getDefaultDataLayout();
    const dirs = [layout.root, layout.configDir, layout.stateDir, layout.projectsDir, layout.sharedDir, layout.projectStatesDir];
    for (const wide of dirs) mkdirSync(wide, { recursive: true });
    const stuck = [layout.root, layout.projectsDir, layout.projectStatesDir];
    for (const target of stuck) denied.add(target);
    const warnings = await warningsOfStart();
    expect(warnings).toHaveLength(stuck.length);
    for (const target of stuck) {
      expect(warnings.filter((entry) => entry["path"] === target)).toEqual([
        expect.objectContaining({ level: "warn", error: expect.stringContaining("EPERM"), message: expect.stringMatching(/\S/) }),
      ]);
    }
    expect(dirs.map((d) => statSync(d).mode & 0o777)).toEqual(dirs.map((d) => (stuck.includes(d) ? 0o755 : 0o700)));
  });

  it("없는 폴더는 만들지 않고 경고도 없다 (T-2343)", async () => {
    const layout = getDefaultDataLayout();
    expect(await warningsOfStart()).toEqual([]);
    expect([layout.configDir, layout.projectsDir, layout.sharedDir, layout.projectStatesDir].map((d) => existsSync(d))).toEqual([false, false, false, false]);
  });

  it("state/projects 가 아닌 폴더 자리에 파일이 있으면 시작은 거절하지 않고 경고 하나를 남긴다 (T-2343)", async () => {
    const layout = getDefaultDataLayout();
    mkdirSync(layout.root, { recursive: true });
    writeFileSync(layout.sharedDir, "not a folder");
    expect(await warningsOfStart()).toEqual([
      expect.objectContaining({ level: "warn", path: layout.sharedDir, error: expect.stringContaining("ENOTDIR") }),
    ]);
    expect(readFileSync(layout.sharedDir, "utf8")).toBe("not a folder");
  });
});
