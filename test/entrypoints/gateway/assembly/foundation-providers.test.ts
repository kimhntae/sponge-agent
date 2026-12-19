import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";
import { createProfileFetcher } from "../../../../src/app/bootstrap/model-selection.js";

/**
 * T-130 C-32 — the startup log about provider entries in sponge.config.json: unknown ids are named
 * (ids only, never their entries) and config-disabled providers keep their existing event.
 */
describe("assembleFoundation — provider 설정 경고 (C-32)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-foundation-providers-");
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

  async function assemble(config: Record<string, unknown>) {
    await writeFile(getDefaultConfigPath(), JSON.stringify(config));
    const foundation = await assembleFoundationRecorded({
      exit: () => undefined, stderr: () => undefined,
      osLocale: { env: {}, platform: "linux" },
    });
    const entries = foundation.logs();
    return { entries, of: (event: string) => entries.filter((e) => e.event === event) };
  }

  it("C-32 모르는 id foo → env.provider_unknown_ignored 1건, 필드에 foo, 로그 전체에 키 값 없음", async () => {
    const { entries, of } = await assemble({ providers: { foo: { apiKey: "SECRET-x" } } });
    const events = of("env.provider_unknown_ignored");
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).toContain("foo");
    expect(JSON.stringify(entries)).not.toContain("SECRET-x");
  });

  it("C-32 모르는 id 가 없으면 0건", async () => {
    const { of } = await assemble({ providers: { anthropic: { apiKey: "sk-ant-aaaa" } } });
    expect(of("env.provider_unknown_ignored")).toHaveLength(0);
  });

  it("C17 T-549 틀린 PORT 는 env.port_invalid 경고 1건(원문·쓰는 포트), 기동은 계속된다", async () => {
    vi.stubEnv("PORT", "80x");
    const bad = await assemble({});
    expect(bad.of("env.port_invalid")).toHaveLength(1);
    expect(bad.of("env.port_invalid")[0]).toMatchObject({ value: "80x", port: 3000 });
    vi.stubEnv("PORT", "8080");
    expect((await assemble({})).of("env.port_invalid")).toHaveLength(0);
  });

  it("C-32 enabled:false 는 기존 env.provider_disabled_by_config 이벤트 그대로", async () => {
    const { of } = await assemble({ providers: { openai: { enabled: false } } });
    const events = of("env.provider_disabled_by_config");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ providers: ["openai"] });
    expect(of("env.provider_unknown_ignored")).toHaveLength(0);
  });

  it("T-1523 G1 형이 틀린 openai·telegram — 기동은 계속되고 env.config_entry_invalid 2건(section·id·field)", async () => {
    const { of } = await assemble({
      providers: { openai: { apiKey: 12345 }, anthropic: { apiKey: "sk-ant-aaaa" } },
      channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: 123 } },
    });
    const events = of("env.config_entry_invalid");
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ section: "providers", id: "openai", field: "apiKey", path: "providers.openai.apiKey" });
    expect(events[1]).toMatchObject({ section: "channels", id: "telegram", field: "botToken" });
  });

  it("T-1523 G2 깨끗한 설정이면 0건", async () => {
    const { of } = await assemble({ providers: { anthropic: { apiKey: "sk-ant-aaaa" } } });
    expect(of("env.config_entry_invalid")).toHaveLength(0);
  });

  it("T-1523 G4 틀린 값 안의 비밀 문자열은 로그 어디에도 없다", async () => {
    const { entries, of } = await assemble({ providers: { openai: { apiKey: ["sk-SECRET-1523"] } } });
    expect(of("env.config_entry_invalid")).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain("sk-SECRET-1523");
  });
});

/**
 * T-137 M10·M10b — a `providers.<id>.models` entry that names no model once the provider's own prefix is
 * dropped is warned about once per start and per entry; the model list holds only the usable names.
 */
describe("assembleFoundation — 버려진 models 항목 경고 (T-137 M10)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;
  const KEY = "SECRET-or-key-1234567890";

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-foundation-models-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
    await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
    await writeFile(
      getDefaultConfigPath(),
      JSON.stringify({
        providers: {
          openrouter: { apiKey: KEY, models: ["openrouter:", "x-ai/grok-4"] },
          deepseek: { apiKey: "SECRET-ds-key-1234567890", models: ["deepseek:"] },
        },
      }),
    );
  });
  afterEach(async () => {
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  const start = () => assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
  const ignoredOf = (foundation: Awaited<ReturnType<typeof start>>) =>
    foundation.logs().filter((e) => e.event === "env.provider_model_ignored");

  it("M10 경고가 정확히 2건, 필드는 {provider, entry}, 로그 어디에도 키 값이 없고 목록에는 x-ai/grok-4 만 더해진다", async () => {
    const foundation = await start();
    const events = ignoredOf(foundation);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ provider: "openrouter", entry: "openrouter:" });
    expect(events[1]).toMatchObject({ provider: "deepseek", entry: "deepseek:" });
    expect(events.every((e) => e.level === "warn")).toBe(true);
    expect(JSON.stringify(foundation.logs())).not.toContain("SECRET-");

    const profiles = await createProfileFetcher({
      env: foundation.env,
      configPath: getDefaultConfigPath(),
      logger: foundation.logger,
    })();
    const added = profiles.filter((p) => p.provider === "openrouter" && p.model === "x-ai/grok-4");
    expect(added.map((p) => p.profileId)).toEqual(["openrouter:x-ai/grok-4"]);
    expect(profiles.some((p) => p.profileId === "openrouter:" || p.profileId === "deepseek:")).toBe(false);
    expect(profiles.some((p) => p.model === "")).toBe(false);
  });

  it("M10b 같은 시작에서 목록을 다시 만들어도 경고는 늘지 않고, 새 시작에서는 다시 2건이 난다", async () => {
    const foundation = await start();
    const fetchProfiles = createProfileFetcher({
      env: foundation.env,
      configPath: getDefaultConfigPath(),
      logger: foundation.logger,
    });
    await fetchProfiles();
    await fetchProfiles();
    expect(ignoredOf(foundation)).toHaveLength(2);

    const second = await start();
    expect(ignoredOf(second)).toHaveLength(2);
  });

  it("M10c 버려질 항목이 없으면 경고가 없다", async () => {
    await writeFile(getDefaultConfigPath(), JSON.stringify({ providers: { openrouter: { apiKey: "k", models: ["x-ai/grok-4"] } } }));
    expect(ignoredOf(await start())).toHaveLength(0);
  });
});

/**
 * T-138 L10 — a `providers.<id>.baseUrl`/`contextWindow` that is not usable is warned about once per start and per
 * dropped value (event `env.provider_setting_ignored`); a usable value gives no warning.
 */
describe("assembleFoundation — 버려진 로컬 서버 설정 경고 (T-138 L10)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;
  const SECRET_URL = "ftp://user:SECRET-pw@h";

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-foundation-settings-");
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

  const start = async (providers: Record<string, unknown>) => {
    await writeFile(getDefaultConfigPath(), JSON.stringify({ providers }));
    return assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
  };
  const ignoredOf = (foundation: Awaited<ReturnType<typeof start>>) =>
    foundation.logs().filter((e) => e.event === "env.provider_setting_ignored");

  it("T-138 L10 무시한 칸 하나당 경고 1건 — provider 와 칸 이름이 있고 값은 로그에 없다", async () => {
    const foundation = await start({
      ollama: { enabled: true, baseUrl: SECRET_URL },
      vllm: { enabled: true, contextWindow: 0 },
    });
    const events = ignoredOf(foundation);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ provider: "ollama", field: "baseUrl" });
    expect(events[1]).toMatchObject({ provider: "vllm", field: "contextWindow" });
    expect(events.every((e) => e.level === "warn")).toBe(true);
    expect(JSON.stringify(foundation.logs())).not.toContain("SECRET-pw");
  });

  it("T-138 L10 기동당 1회 — 목록을 다시 만들어도 경고가 늘지 않고, 새 기동에서는 다시 난다", async () => {
    const foundation = await start({ ollama: { enabled: true, baseUrl: "192.168.0.5:11434" } });
    const fetchProfiles = createProfileFetcher({
      env: foundation.env,
      configPath: getDefaultConfigPath(),
      logger: foundation.logger,
    });
    await fetchProfiles();
    await fetchProfiles();
    expect(ignoredOf(foundation)).toHaveLength(1);
    expect(ignoredOf(await start({ ollama: { enabled: true, baseUrl: "192.168.0.5:11434" } }))).toHaveLength(1);
  });

  it("T-138 L10 정상 값이면 경고 0건", async () => {
    const foundation = await start({ ollama: { enabled: true, baseUrl: "http://10.0.0.9:11434/v1", contextWindow: 32768 } });
    expect(ignoredOf(foundation)).toHaveLength(0);
  });
});
