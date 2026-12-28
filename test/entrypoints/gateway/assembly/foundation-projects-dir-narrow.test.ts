/**
 * T-2330 WG-53 — `state/projects` 를 좁히지 못해도 Gateway 는 시작하고, 그 사실이 경고로 남는다.
 * 권한 변경 실패는 `chmod` 를 바꿔 만든다: 테스트는 자기 폴더의 소유자라 실제로는 실패하지 않는다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";

const denied = vi.hoisted(() => ({ path: undefined as string | undefined, calls: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const chmod: typeof actual.chmod = async (target, mode) => {
    if (target !== denied.path) return actual.chmod(target, mode);
    denied.calls += 1;
    throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${String(target)}'`), { code: "EPERM" });
  };
  return { ...actual, chmod, default: { ...actual, chmod } };
});

import { mkdir, stat } from "node:fs/promises";
import { getDefaultDataLayout } from "../../../../src/platform/config/default-paths.js";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";

describe("assembleFoundation — 프로젝트 상태 폴더를 좁히지 못할 때 (T-2330)", () => {
  let dir: string;
  let umask: number;

  beforeEach(async () => {
    umask = process.umask(0o022);
    dir = await makeTempDirAsync("sponge-foundation-narrow-");
    vi.stubEnv("SPONGE_DATA_DIR", path.join(dir, "data"));
    vi.stubEnv("SPONGE_WORKING_DIR", path.join(dir, "work"));
  });
  afterEach(async () => {
    process.umask(umask);
    denied.path = undefined;
    denied.calls = 0;
    vi.unstubAllEnvs();
    await cleanupDirAsync(dir);
  });

  it("WG-53 조립은 성공하고 경고 하나에 폴더와 이유가 있다", async () => {
    const statesDir = getDefaultDataLayout().projectStatesDir;
    await mkdir(statesDir, { recursive: true });
    denied.path = statesDir;
    const foundation = await assembleFoundationRecorded({
      exit: () => undefined,
      stderr: () => undefined,
      osLocale: { env: {}, platform: "linux" },
    });
    expect(denied.calls).toBe(1);
    const warnings = foundation.logs().filter((entry) => entry.event === "data.dir_not_narrowed");
    expect(warnings).toEqual([
      expect.objectContaining({
        level: "warn",
        path: statesDir,
        error: expect.stringContaining("EPERM"),
        message: expect.stringMatching(/\S/),
      }),
    ]);
    expect((await stat(statesDir)).mode & 0o777).toBe(0o755);
  });
});
