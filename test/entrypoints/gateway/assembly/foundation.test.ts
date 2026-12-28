import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, lstat, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { assembleFoundationRecorded, RecordingLogSink } from "../../../helpers/log-sink.js";
import { assembleFoundation } from "../../../../src/entrypoints/gateway/assembly/foundation.js";
import {
  getDefaultConfigPath,
  getDefaultDataLayout,
  getDefaultGatewayLogPath,
  getDefaultGatewayPidPath,
} from "../../../../src/platform/config/default-paths.js";
import { getDefaultToolPolicyConfigPath } from "../../../../src/platform/config/security-config-paths.js";
import { P_EXT, UNREADABLE_PATTERN_MARK } from "../../../helpers/unreadable-tool-patterns.js";
import type { OsLocaleDeps } from "../../../../src/platform/locale/os-locale.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";

/**
 * Gateway 조립의 언어 판정. OS 쪽은 전부 `host.osLocale` 로 주입한다 — 주입하지 않으면
 * 이 기계의 로캘에 좌우된다.
 */
describe("assembleFoundation — 언어를 한 번 정해 내놓고 기록한다", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-foundation-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
    await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
  });
  afterEach(async () => {
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  const osTag = (tag: string | undefined): OsLocaleDeps => ({
    env: tag === undefined ? {} : { LANG: tag },
    platform: "linux",
  });

  async function assemble(configText: string | undefined, osLocale: OsLocaleDeps) {
    if (configText !== undefined) await writeFile(getDefaultConfigPath(), configText);
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale });
    const resolved = foundation.logs().filter((entry) => entry.event === "locale.resolved");
    return { foundation, resolved };
  }

  it("G-01·G-04 설정의 language 가 OS 를 이긴다 — 출처는 config", async () => {
    const { foundation, resolved } = await assemble(JSON.stringify({ language: "ko" }), osTag("en_US"));
    expect(foundation.locale).toBe("ko");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ locale: "ko", source: "config" });
  });

  it("G-02·G-04 language 가 없으면 OS 태그로 정한다 — 출처는 os", async () => {
    const { foundation, resolved } = await assemble(JSON.stringify({ version: 1 }), osTag("ko_KR"));
    expect(foundation.locale).toBe("ko");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ locale: "ko", source: "os" });
  });

  it.each([
    ["틀린 language", JSON.stringify({ language: "fr" })],
  ])("G-03·G-05 %s + OS 태그 없음 — 조립이 끝나고 en 이다", async (_name, configText) => {
    const { foundation, resolved } = await assemble(configText, osTag(undefined));
    expect(foundation.locale).toBe("en");
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ locale: "en", source: "os" });
  });

  it("G-05 시스템 언어 읽기가 실패하면 사유 기록이 따로 한 건 남는다", async () => {
    const { foundation, resolved } = await assemble(undefined, {
      env: {},
      platform: "darwin",
      run: async () => {
        throw new Error("defaults: not found");
      },
    });
    expect(foundation.locale).toBe("en");
    expect(resolved).toHaveLength(1);
    const failures = foundation.logs().filter((entry) => entry.event === "locale.os_read_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ error: "defaults: not found" });
  });
});

// T-495 — 조립 로거는 기록을 보관하지 않고 sink 로만 보낸다. 운영(호스트에 logSink 없음)은 gateway.log 로 간다.
describe("assembleFoundation — 조립 로거의 기록이 가는 곳 (T-495)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;
  const osLocale: OsLocaleDeps = { env: {}, platform: "linux" };

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-foundation-sink-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
    await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
  });
  afterEach(async () => {
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  it("T-495 logSink 를 주지 않으면 조립된 로거가 gateway.log 에 쓴다", async () => {
    const foundation = await assembleFoundation({ exit: () => undefined, stderr: () => undefined, osLocale });
    foundation.logger.info("t495.probe", { marker: "gateway-log" });

    const lines = (await readFile(getDefaultGatewayLogPath(), "utf8")).trim().split("\n");
    const probe = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((entry) => entry["event"] === "t495.probe");
    expect(probe).toHaveLength(1);
    expect(probe[0]).toMatchObject({ level: "info", marker: "gateway-log" });
  });

  it("T-495 logSink 를 주면 그 sink 가 debug 까지 모든 기록을 받는다", async () => {
    const sink = new RecordingLogSink();
    const foundation = await assembleFoundation({ exit: () => undefined, stderr: () => undefined, osLocale, logSink: sink });
    foundation.logger.debug("t495.debug");
    foundation.logger.info("t495.info");

    const events = sink.entries().map((entry) => entry.event);
    expect(events).toContain("t495.debug");
    expect(events).toContain("t495.info");
  });

  it("LW-30 logSink 를 주면 getLogWriteErrors 는 없다 — 셀 수 없는 sink 에 0 을 답하지 않는다", async () => {
    const foundation = await assembleFoundation({ exit: () => undefined, stderr: () => undefined, osLocale, logSink: new RecordingLogSink() });
    expect(foundation.getLogWriteErrors).toBeUndefined();
  });

  it("LW-31 logSink 를 주지 않으면 getLogWriteErrors 는 함수이고 정상 기록 뒤에도 0", async () => {
    const foundation = await assembleFoundation({ exit: () => undefined, stderr: () => undefined, osLocale });
    foundation.logger.info("lw31.probe");
    foundation.logger.info("lw31.probe");
    expect(typeof foundation.getLogWriteErrors).toBe("function");
    expect(foundation.getLogWriteErrors!()).toBe(0);
  });

  it("LW-32 gateway.log 를 쓸 수 없게 되면 기록은 던지지 않고 셈이 는다", async () => {
    const foundation = await assembleFoundation({ exit: () => undefined, stderr: () => undefined, osLocale });
    const logPath = getDefaultGatewayLogPath();
    await rm(logPath, { force: true });
    await mkdir(logPath);

    expect(() => foundation.logger.info("lw32.probe")).not.toThrow();
    expect(foundation.getLogWriteErrors!()).toBeGreaterThanOrEqual(1);
  });
});

// T-1718 — the foundation builds the tool policy before the project records exist; its managed-names check reads
// them through `skeletonNamesCell`, which `start.ts` fills after `assembleState`. An empty cell is a refusal.
describe("assembleFoundation — managed-names 칸 (T-1718)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;
  const osLocale: OsLocaleDeps = { env: {}, platform: "linux" };

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-foundation-held-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
    await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
  });
  afterEach(async () => {
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  it("C11 칸이 비어 있는 동안 관리 파일 쓰기는 거부되고, 칸을 채우면 통과한다", async () => {
    const foundation = await assembleFoundation({ exit: () => undefined, stderr: () => undefined, osLocale, logSink: new RecordingLogSink() });
    const write = {
      toolName: "bash",
      channelId: "project:daily:cli",
      channelType: "cli",
      isOwner: true,
      sessionTrust: { reach: "owner-only", trust: "live-owner" },
      command: "echo x >> ~/.sponge/projects/daily/PROJECT.md",
    } as const;

    expect(foundation.toolPolicy.decide(write)).toMatchObject({ verdict: "deny", layer: "managed-names" });
    foundation.skeletonNamesCell.set({ held: () => [] });
    expect(foundation.toolPolicy.decide(write)).toEqual({ verdict: "allow" });
  });
});

// T-1757 — the foundation locates the data folder once; the config, log and pid paths come from that layout.
// T-1817 — an invalid tool policy ends through the boot host's exit and stderr, the corrupt config's path.
describe("assembleFoundation — 경로는 레이아웃 한 벌, 도구 정책 종료는 host 로 (T-1757·T-1817)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;
  const osLocale: OsLocaleDeps = { env: {}, platform: "linux" };

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-foundation-layout-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
    await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
  });
  afterEach(async () => {
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  it("T-1757 FD1 설정·pid 경로가 레이아웃 칸과 같고, 헬퍼가 내던 값과도 같다", async () => {
    const foundation = await assembleFoundation({ exit: () => undefined, stderr: () => undefined, osLocale });
    foundation.logger.info("fd1.probe");

    const layout = getDefaultDataLayout();
    expect(foundation.dataLayoutPaths.root).toBe(layout.root);
    expect(foundation.dataLayoutPaths.configFile).toBe(layout.configFile);
    expect(foundation.configPath).toBe(foundation.dataLayoutPaths.configFile);
    expect(foundation.configPath).toBe(getDefaultConfigPath());
    expect(foundation.gatewayPidPath).toBe(foundation.dataLayoutPaths.gatewayPidFile);
    expect(foundation.gatewayPidPath).toBe(getDefaultGatewayPidPath());
    expect(foundation.dataLayoutPaths.gatewayLogFile).toBe(getDefaultGatewayLogPath());
    expect(await readFile(getDefaultGatewayLogPath(), "utf8")).toContain("fd1.probe");
  });

  it("T-1817 FD2 못 읽는 도구 정책이면 host.stderr 에 한 줄·host.exit(78) — process 는 건드리지 않는다", async () => {
    const policyPath = getDefaultToolPolicyConfigPath();
    await mkdir(path.dirname(policyPath), { recursive: true });
    await writeFile(policyPath, `rules: ${JSON.stringify([{ effect: "deny", tools: [P_EXT] }])}\n`, "utf-8");
    const processExit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const processStderr = vi.spyOn(process.stderr, "write");
    try {
      const exits: number[] = [];
      const written: string[] = [];
      const failure = await assembleFoundation({
        exit: (code) => void exits.push(code),
        stderr: (text) => void written.push(text),
        osLocale,
        logSink: new RecordingLogSink(),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(Error);
      expect(exits).toEqual([78]);
      expect(written).toHaveLength(1);
      expect(written[0]).toMatch(/^\[error\] /);
      expect(written[0]).toContain(policyPath);
      expect(written[0]).not.toContain(UNREADABLE_PATTERN_MARK);
      expect(processExit).not.toHaveBeenCalled();
      expect(processStderr).not.toHaveBeenCalled();
    } finally {
      processExit.mockRestore();
      processStderr.mockRestore();
    }
  });
});

/**
 * T-1884 — 데이터 폴더 안의 CLI 고정 작업 폴더 둘(단발 호출·웹 검색)은 조립이 시작마다 만든다. 소유자만 읽고 쓸 수 있고,
 * 이미 있으면 그대로 둔다(지우지 않는다). 만들지 못하면 시작이 실패한다.
 */
describe("assembleFoundation — CLI 고정 작업 폴더 (T-1884)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  const quiet: OsLocaleDeps = { env: {}, platform: "linux" };
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-foundation-cliwork-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
  });
  afterEach(async () => {
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  const assemble = () => assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: quiet });
  const isDir = async (p: string) => (await stat(p)).isDirectory();

  it("OW-20 조립 뒤 두 폴더가 디렉터리로 있다", async () => {
    await assemble();
    const layout = getDefaultDataLayout();
    expect(await isDir(layout.oneshotCliWorkDir)).toBe(true);
    expect(await isDir(layout.webSearchCliWorkDir)).toBe(true);
  });

  it("OW-21 이미 있고 파일이 들어 있어도 다시 조립이 성공하고 파일은 그대로다", async () => {
    await assemble();
    const layout = getDefaultDataLayout();
    await writeFile(path.join(layout.oneshotCliWorkDir, "stray"), "x");
    await assemble();
    expect(await readFile(path.join(layout.oneshotCliWorkDir, "stray"), "utf8")).toBe("x");
  });

  it("OW-21b state/cli-work 자리에 일반 파일이 있으면 조립이 거절한다", async () => {
    const layout = getDefaultDataLayout();
    const cliWork = path.dirname(layout.oneshotCliWorkDir);
    await mkdir(path.dirname(cliWork), { recursive: true });
    await writeFile(cliWork, "not a folder");
    await expect(assemble()).rejects.toThrow();
  });

  it("OW-22 state 가 없는 데이터 폴더에서 state·cli-work·두 폴더 모두 소유자 전용이다", async () => {
    // The process umask stays as the runner set it (typically 022); the folders must be owner-only regardless.
    await assemble();
    const layout = getDefaultDataLayout();
    const cliWork = path.dirname(layout.oneshotCliWorkDir);
    for (const p of [layout.stateDir, cliWork, layout.oneshotCliWorkDir, layout.webSearchCliWorkDir]) {
      expect((await stat(p)).mode & 0o077).toBe(0);
    }
  });
});

/**
 * T-2330 — 모든 프로젝트의 대화가 든 `state/projects` 는 소유자 전용이다. 옛 빌드가 755 로 만든 폴더는 시작할 때 좁힌다.
 * 좁히지 못하는 경우(WG-53)는 `foundation-projects-dir-narrow.test.ts` 가 본다.
 */
describe("assembleFoundation — 프로젝트 상태 폴더의 권한 (T-2330)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  const quiet: OsLocaleDeps = { env: {}, platform: "linux" };
  let dir: string;
  let umask: number;

  beforeEach(async () => {
    umask = process.umask(0o022);
    dir = await makeTempDirAsync("sponge-foundation-projects-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
  });
  afterEach(async () => {
    process.umask(umask);
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  const modeOf = async (p: string) => (await stat(p)).mode & 0o777;
  const statesDir = () => getDefaultDataLayout().projectStatesDir;

  /** Assembles once and returns how many times narrowing was reported as failed. */
  async function assembleAndCountWarnings(): Promise<number> {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: quiet });
    return foundation.logs().filter((entry) => entry.event === "data.dir_not_narrowed").length;
  }

  // 프로젝트가 만들어질 때 생긴다(WG-40). 시작이 만들면 새 데이터 폴더가 아닌 것처럼 보인다.
  it("WG-50 없으면 시작 때 만들지 않고 경고도 없다", async () => {
    expect(await assembleAndCountWarnings()).toBe(0);
    await expect(lstat(statesDir())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("WG-51·WG-52 755 면 그 폴더만 좁히고 속은 그대로 둔다 — 다시 시작해도 같다", async () => {
    const demo = path.join(statesDir(), "demo");
    const file = path.join(demo, "a.jsonl");
    await mkdir(demo, { recursive: true });
    await writeFile(file, "line\n");
    await chmod(file, 0o644);
    await chmod(demo, 0o755);
    await chmod(statesDir(), 0o755);
    for (let start = 0; start < 2; start += 1) {
      expect(await assembleAndCountWarnings()).toBe(0);
      expect(await modeOf(statesDir())).toBe(0o700);
      expect(await modeOf(demo)).toBe(0o755);
      expect(await modeOf(file)).toBe(0o644);
      expect(await readFile(file, "utf8")).toBe("line\n");
    }
  });

  it("WG-54 그 자리에 일반 파일이 있으면 조립이 거절하고 파일은 그대로다", async () => {
    await mkdir(path.dirname(statesDir()), { recursive: true });
    await writeFile(statesDir(), "not a folder");
    await chmod(statesDir(), 0o644);
    await expect(assembleAndCountWarnings()).rejects.toThrow();
    expect(await modeOf(statesDir())).toBe(0o644);
    expect(await readFile(statesDir(), "utf8")).toBe("not a folder");
  });

  it("WG-55 데이터 폴더 밖을 가리키는 심볼릭 링크면 대상의 권한을 바꾸지 않는다", async () => {
    const outside = path.join(dir, "outside");
    await mkdir(outside);
    await chmod(outside, 0o755);
    await writeFile(path.join(outside, "keep"), "x");
    await mkdir(path.dirname(statesDir()), { recursive: true });
    await symlink(outside, statesDir());
    expect(await assembleAndCountWarnings()).toBe(0);
    expect((await lstat(statesDir())).isSymbolicLink()).toBe(true);
    expect(await modeOf(outside)).toBe(0o755);
    expect(await readFile(path.join(outside, "keep"), "utf8")).toBe("x");
  });
});
