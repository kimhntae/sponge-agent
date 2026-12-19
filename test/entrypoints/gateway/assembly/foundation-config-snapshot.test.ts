/**
 * T-1238 — foundation 은 설정을 한 번 읽고, 손상이면 기동을 거부한다.
 * 거부는 stderr `[error]` 한 줄 + `config.corrupt_refused`(error) + `ConfigCorruptStartupError`. 프로세스 종료는 start.ts 몫.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { RecordingLogSink } from "../../../helpers/log-sink.js";
import { assembleFoundation, ConfigCorruptStartupError } from "../../../../src/entrypoints/gateway/assembly/foundation.js";
import { describeCorruptConfigStart, readConfigSnapshot } from "../../../../src/platform/config/config-file.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import type { OsLocaleDeps } from "../../../../src/platform/locale/os-locale.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";

const HANGUL = /[가-힣]/;
const osTag = (tag: string): OsLocaleDeps => ({ env: { LANG: tag }, platform: "linux" });

describe("assembleFoundation — 설정 스냅샷과 손상 거부 (T-1238)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-foundation-snapshot-");
    vi.stubEnv("SPONGE_DATA_DIR", path.join(dir, "data"));
    vi.stubEnv("SPONGE_WORKING_DIR", path.join(dir, "work"));
    for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "TELEGRAM_BOT_TOKEN", "CLAUDE_CODE_PROVIDER", "PORT"]) {
      vi.stubEnv(name, undefined);
    }
    await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupDirAsync(dir);
  });

  async function assemble(configText: string | undefined, osLocale: OsLocaleDeps) {
    if (configText !== undefined) await writeFile(getDefaultConfigPath(), configText);
    const sink = new RecordingLogSink();
    const stderr: string[] = [];
    const result = await assembleFoundation({ exit: () => undefined, stderr: (text) => void stderr.push(text), osLocale, logSink: sink }).then(
      (foundation) => ({ foundation, error: undefined }),
      (error: unknown) => ({ foundation: undefined, error }),
    );
    return { ...result, stderr, logs: sink.entries() };
  }

  it("CS-15 손상이면 ConfigCorruptStartupError — stderr [error] 한 줄, corrupt_refused 1건, env 로그·corrupt_read 0건", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-env");
    const { error, stderr, logs } = await assemble("{", osTag("en_US"));
    expect(error).toBeInstanceOf(ConfigCorruptStartupError);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(/^\[error\] /);
    expect(stderr[0]).toContain(getDefaultConfigPath());
    const refused = logs.filter((entry) => entry.event === "config.corrupt_refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ level: "error" });
    expect(HANGUL.test(JSON.stringify(refused[0]))).toBe(false);
    expect(logs.filter((entry) => entry.event === "locale.resolved")).toEqual([
      expect.objectContaining({ source: "os" }),
    ]);
    expect(logs.filter((entry) => entry.event.startsWith("env."))).toHaveLength(0);
    expect(logs.filter((entry) => entry.event === "config.corrupt_read")).toHaveLength(0);
  });

  it.skipIf(process.getuid?.() === 0)("T-1958 SR-8 읽기가 거부된 설정도 시작을 거부하고, 그 한 줄은 봉인 문장이다", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-env");
    await writeFile(getDefaultConfigPath(), JSON.stringify({ providers: { anthropic: { enabled: false } } }));
    await chmod(getDefaultConfigPath(), 0o000);
    try {
      const { error, stderr } = await assemble(undefined, osTag("ko_KR"));
      expect(error).toBeInstanceOf(ConfigCorruptStartupError);
      expect(stderr).toEqual([
        `[error] ${describeCorruptConfigStart(getDefaultConfigPath(), { kind: "refused", code: "EACCES" }, "ko")}\n`,
      ]);
      expect(stderr[0]).toContain("봉인");
      expect(stderr[0]).not.toMatch(/손상|깨져|고치|지우/);
    } finally {
      await chmod(getDefaultConfigPath(), 0o600);
    }
  });

  it("CS-16 설정 파일이 없으면 조립이 끝나고 거부는 없다", async () => {
    const { foundation, error, stderr, logs } = await assemble(undefined, osTag("en_US"));
    expect(error).toBeUndefined();
    expect(foundation).toBeDefined();
    expect(stderr).toHaveLength(0);
    expect(logs.filter((entry) => entry.event === "config.corrupt_refused")).toHaveLength(0);
  });

  it("CS-17 정상 설정: locale.resolved 가 env 로그보다 먼저이고 provider_disabled_by_config 는 1건", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-env");
    const { foundation, logs } = await assemble(JSON.stringify({ providers: { anthropic: { enabled: false } } }), osTag("en_US"));
    expect(foundation?.env.providers["anthropic"]).toBeUndefined();
    const events = logs.map((entry) => entry.event);
    const firstEnv = events.findIndex((event) => event.startsWith("env."));
    expect(firstEnv).toBeGreaterThan(events.indexOf("locale.resolved"));
    expect(logs.filter((entry) => entry.event === "env.provider_disabled_by_config")).toEqual([
      expect.objectContaining({ providers: ["anthropic"] }),
    ]);
  });

  it.each([
    ["ko_KR", "ko", true],
    ["en_US", "en", false],
  ] as const)("CS-18 거부 문장의 언어는 OS(%s)를 따르고 status 와 같은 한 문장이다", async (tag, locale, hangul) => {
    const { stderr } = await assemble("{", osTag(tag));
    expect(HANGUL.test(stderr[0] ?? "")).toBe(hangul);
    const snapshot = await readConfigSnapshot(getDefaultConfigPath());
    if (snapshot.status !== "corrupt") throw new Error("expected a corrupt snapshot");
    expect(stderr[0]).toContain(describeCorruptConfigStart(getDefaultConfigPath(), snapshot.reason, locale));
  });

  it("CS-19 spongeConfig 는 파일 내용 그대로다", async () => {
    const config = { spongeKey: 1, language: "ko" };
    const { foundation } = await assemble(JSON.stringify(config), osTag("en_US"));
    expect(foundation?.spongeConfig).toEqual(config);
  });

  it("T-1615 FD1 configPath 는 읽은 설정 파일 경로이고, 더 새 판 설정도 거부 없이 내용 그대로 조립된다", async () => {
    const config = { version: 2, futureSection: { a: 1 } };
    const { foundation, error, stderr } = await assemble(JSON.stringify(config), osTag("en_US"));
    expect(error).toBeUndefined();
    expect(stderr).toHaveLength(0);
    expect(foundation?.configPath).toBe(getDefaultConfigPath());
    expect(foundation?.spongeConfig).toEqual(config);
  });
});
