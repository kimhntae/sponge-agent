import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { loadLocale, readOsLocaleTag, type CommandRunner } from "../../../src/platform/locale/os-locale.js";
import { makeLogger } from "../../helpers/logger.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../helpers/temp-dir.js";

// 환경변수·플랫폼·명령 실행기·로거는 전부 주입한다 — process.env 를 건드리지 않는다.
const runner = (output: string) => vi.fn<CommandRunner>(async () => output);
const failing = (error: Error) =>
  vi.fn<CommandRunner>(async () => {
    throw error;
  });

describe("readOsLocaleTag — 환경변수 → macOS 시스템 언어", () => {
  it("O-01 LC_ALL 이 가장 앞이고 실행기를 부르지 않는다", async () => {
    const run = runner("en_US");
    const logger = makeLogger();
    const tag = await readOsLocaleTag({
      env: { LC_ALL: "ko_KR.UTF-8", LC_MESSAGES: "en_US", LANG: "en_US" },
      platform: "darwin",
      run,
      logger,
    });
    expect(tag).toBe("ko_KR.UTF-8");
    expect(run).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("O-02 LC_ALL 이 없으면 LC_MESSAGES 가 LANG 보다 앞이다", async () => {
    expect(await readOsLocaleTag({ env: { LC_MESSAGES: "ko_KR", LANG: "en_US" }, platform: "linux" })).toBe("ko_KR");
  });

  it.each(["", "C", "POSIX"])("O-03 LC_ALL 이 %j 면 건너뛴다", async (neutral) => {
    expect(await readOsLocaleTag({ env: { LC_ALL: neutral, LANG: "ko_KR.UTF-8" }, platform: "linux" })).toBe(
      "ko_KR.UTF-8",
    );
  });

  it("O-04 환경변수가 없는 macOS(launchd 조건)는 시스템 언어를 읽는다", async () => {
    const run = runner("ko_KR\n");
    expect(await readOsLocaleTag({ env: {}, platform: "darwin", run })).toBe("ko_KR");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.slice(0, 2)).toEqual(["defaults", ["read", "-g", "AppleLocale"]]);
  });

  it("O-05 Linux 는 환경변수만 본다", async () => {
    const run = runner("ko_KR");
    const logger = makeLogger();
    expect(await readOsLocaleTag({ env: {}, platform: "linux", run, logger })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("O-06 시스템 언어 읽기가 실패하면 undefined 이고 사유를 한 번 기록한다", async () => {
    const logger = makeLogger();
    const tag = await readOsLocaleTag({
      env: {},
      platform: "darwin",
      run: failing(new Error("Command failed: defaults read -g AppleLocale")),
      logger,
    });
    expect(tag).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "locale.os_read_failed",
      expect.objectContaining({ error: expect.stringContaining("Command failed") }),
    );
  });

  it("O-07 시간 초과도 같은 처리이고 실행기에 1초 제한이 전달된다", async () => {
    const logger = makeLogger();
    const run = failing(new Error("timed out"));
    expect(await readOsLocaleTag({ env: {}, platform: "darwin", run, logger })).toBeUndefined();
    expect(run.mock.calls[0]?.[2]).toEqual({ timeoutMs: 1000 });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith("locale.os_read_failed", { error: "timed out" });
  });

  it("O-08 빈 출력을 태그로 돌려주지 않는다", async () => {
    expect(await readOsLocaleTag({ env: {}, platform: "darwin", run: runner("") })).toBeUndefined();
  });
});

describe("loadLocale — 설정 → 없으면 OS", () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-locale-");
    configPath = path.join(dir, "sponge.config.json");
  });
  afterEach(async () => {
    await cleanupDirAsync(dir);
  });

  it("O-09 설정의 language 가 OS 를 이기고 OS 를 묻지 않는다", async () => {
    await writeFile(configPath, JSON.stringify({ language: "en" }));
    const run = runner("ko_KR");
    expect(await loadLocale(configPath, { env: { LANG: "ko_KR.UTF-8" }, platform: "darwin", run })).toEqual({
      locale: "en",
      source: "config",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("O-10 language 가 없고 환경변수도 없는 macOS(launchd 조건)는 시스템 언어로 ko", async () => {
    await writeFile(configPath, JSON.stringify({ version: 1 }));
    expect(await loadLocale(configPath, { env: {}, platform: "darwin", run: runner("ko_KR") })).toEqual({
      locale: "ko",
      source: "os",
    });
  });

  it("O-11 설정 파일이 깨져 있어도 예외 없이 OS 로 정한다", async () => {
    await writeFile(configPath, "{");
    expect(await loadLocale(configPath, { env: { LANG: "ko_KR.UTF-8" }, platform: "linux" })).toEqual({
      locale: "ko",
      source: "os",
    });
  });

  it("O-12 설정 파일도 OS 태그도 없으면 en", async () => {
    expect(await loadLocale(configPath, { env: {}, platform: "linux" })).toEqual({ locale: "en", source: "os" });
  });

  it("O-13 틀린 language 는 없는 것으로 보고 OS 로 떨어진다", async () => {
    await writeFile(configPath, JSON.stringify({ language: "fr" }));
    expect(await loadLocale(configPath, { env: { LANG: "ko_KR.UTF-8" }, platform: "linux" })).toEqual({
      locale: "ko",
      source: "os",
    });
  });
});
