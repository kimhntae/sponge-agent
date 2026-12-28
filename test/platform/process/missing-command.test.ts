/**
 * 명령이 PATH 에 없는 기계에서 제품이 내는 결과 — 찾기를 먼저 하게 된 뒤에도 이름으로 띄우던 때와 같다(T-1965 W3).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultRunCommand } from "../../../src/platform/daemon/service-manager.js";
import { readProcessCommand } from "../../../src/platform/gateway/control.js";
import { readBuildIdentity } from "../../../src/platform/identity/build-identity.js";
import { readOsLocaleTag } from "../../../src/platform/locale/os-locale.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const root = makeTempDir("missing-command-");
afterAll(() => cleanupDir(root));
beforeEach(() => {
  vi.stubEnv("PATH", path.join(root, "empty"));
});
afterEach(() => {
  vi.unstubAllEnvs(); // 워커 프로세스를 다른 파일과 함께 쓴다
});

describe("명령이 PATH 에 없을 때 (T-1965)", () => {
  it("서비스 관리 명령은 ENOENT 로 거부한다", async () => {
    await expect(defaultRunCommand("launchctl", ["list"])).rejects.toMatchObject({ code: "ENOENT", path: "/nonexistent/launchctl" });
  });

  it.skipIf(process.platform === "linux")("ps 가 없으면 프로세스 명령줄은 알 수 없음이다", () => {
    const onUnreadable = vi.fn();
    expect(readProcessCommand(process.pid, onUnreadable)).toBeUndefined();
    expect(onUnreadable).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("ENOENT"));
  });

  it("git 이 없으면 빌드 식별은 알 수 없음이고 경고를 남긴다", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    const warn = vi.fn();
    const logger = { warn } as unknown as NonNullable<Parameters<typeof readBuildIdentity>[0]["logger"]>;
    expect(await readBuildIdentity({ packageRoot: root, version: "1.0.0", logger })).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls[0])).toContain("spawn /nonexistent/git ENOENT");
  });

  it("defaults 가 없으면 OS 로캘은 없음이고 경고를 남긴다", async () => {
    const warn = vi.fn();
    const logger = { warn } as unknown as NonNullable<Parameters<typeof readOsLocaleTag>[0]>["logger"];
    expect(await readOsLocaleTag({ env: {}, platform: "darwin", logger })).toBeUndefined();
    expect(JSON.stringify(warn.mock.calls[0])).toContain("spawn /nonexistent/defaults ENOENT");
  });
});
