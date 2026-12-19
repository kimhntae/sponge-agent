/**
 * T-1238 — `loadEnv(config)` 는 넘겨받은 설정을 쓰고 파일을 다시 읽지 않는다(Gateway 기동의 스냅샷).
 * 인자를 생략한 CLI 경로는 지금처럼 파일을 읽고, 손상이면 던지지 않고 `{}` 로 이어 간다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../../../src/platform/config/env.js";
import { getDefaultConfigPath } from "../../../src/platform/config/default-paths.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

describe("loadEnv — 넘겨받은 설정", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTempDir("sponge-env-config-");
    vi.stubEnv("SPONGE_DATA_DIR", path.join(dir, "data"));
    for (const name of ["OPENAI_API_KEY", "GOOGLE_API_KEY", "CLAUDE_CODE_PROVIDER", "PORT"]) vi.stubEnv(name, undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-env");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "123:env-token");
    fs.mkdirSync(path.dirname(getDefaultConfigPath()), { recursive: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    cleanupDir(dir);
  });

  it("CS-06 인자의 enabled:false 가 env 키·토큰을 막는다 — 디스크의 {} 는 보지 않는다", async () => {
    fs.writeFileSync(getDefaultConfigPath(), "{}", "utf-8");
    const env = await loadEnv({ providers: { anthropic: { enabled: false } }, channels: { telegram: { enabled: false } } });
    expect(env.providers["anthropic"]).toBeUndefined();
    expect(env.telegramBotToken).toBeNull();
  });

  it("CS-07 인자 없이(CLI) 손상 파일이면 던지지 않고 env 를 돌려준다", async () => {
    fs.writeFileSync(getDefaultConfigPath(), "{", "utf-8");
    const env = await loadEnv();
    expect(env.port).toBeGreaterThan(0);
  });
});
