// T-2433 N1·N2·N5·E2 — 시작할 때 설정 파일에만 있는 키를 이름으로만 말한다. 키체인은 부르지 않는다.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { providerKeyEnvNames } from "../../../../src/contracts/providers/descriptor.js";
import { assembleFoundation } from "../../../../src/entrypoints/gateway/assembly/foundation.js";
import { getDefaultDataLayout } from "../../../../src/platform/config/default-paths.js";
import { openStoredSecrets } from "../../../../src/platform/secrets/open-stored-secrets.js";
import { FakeSecurity } from "../../../helpers/fake-security.js";
import { RecordingLogSink } from "../../../helpers/log-sink.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const PLAIN = {
  providers: { anthropic: { apiKey: "FAKE-1" }, openai: { apiKey: "FAKE-2", enabled: false } },
  channels: { telegram: { enabled: false, botToken: "1:FAKE-3" } },
  tools: { web: { search: { brave: { apiKey: "FAKE-4" } } } },
};
let dir: string;
let security: FakeSecurity;
beforeEach(() => {
  dir = makeTempDir("plain-key-log-");
  security = new FakeSecurity();
  vi.stubEnv("SPONGE_DATA_DIR", path.join(dir, "data"));
  vi.stubEnv("SPONGE_WORKING_DIR", path.join(dir, "work"));
  for (const name of [...providerKeyEnvNames(), "TELEGRAM_BOT_TOKEN", "CLAUDE_CODE_PROVIDER", "PORT"]) vi.stubEnv(name, undefined);
  fs.mkdirSync(path.dirname(getDefaultDataLayout().configFile), { recursive: true });
  fs.mkdirSync(getDefaultDataLayout().stateDir, { recursive: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupDir(dir);
});

async function secretLogs(config: object) {
  fs.writeFileSync(getDefaultDataLayout().configFile, JSON.stringify(config));
  const sink = new RecordingLogSink();
  await assembleFoundation({ exit: () => undefined, stderr: () => undefined, logSink: sink, runSecurity: security.run });
  const all = sink.entries();
  expect(JSON.stringify(all)).not.toContain("FAKE-");
  return all.filter((entry) => entry.event.startsWith("secrets."));
}

describe("시작 로그의 평문 키 (T-2433)", () => {
  it("N1·E2 설정에만 있으면 꺼 둔 것까지 이름을 말하고, 키체인도 새 파일도 없다", async () => {
    const logs = await secretLogs(PLAIN);
    expect(logs.map((entry) => entry.event)).toEqual(["secrets.config_value_plain"]);
    for (const name of ["provider.anthropic", "provider.openai", "telegram.bot-token", "search.brave"]) {
      expect(JSON.stringify(logs[0])).toContain(name);
    }
    expect(security.calls).toEqual([]);
    expect(fs.existsSync(getDefaultDataLayout().secretListFile)).toBe(false);
  });

  it("N2 저장소에도 있으면 쓰이지 않는다고만 하고, 평문이 없으면 말이 없다", async () => {
    const stored = openStoredSecrets({ layout: getDefaultDataLayout(), runSecurity: security.run });
    await stored.save({ name: "provider.anthropic", alias: "default" }, "FAKE-S", "keychain");
    const both = await secretLogs({ providers: { anthropic: { apiKey: "FAKE-1" } } });
    expect(both.map((entry) => entry.event)).toEqual(["secrets.config_value_unused"]);
    expect(await secretLogs({ providers: { anthropic: {} } })).toEqual([]);
  });

  it("N5 목록을 못 읽으면 저장소에 없다고 단정하지 않고 끝까지 뜬다", async () => {
    fs.writeFileSync(getDefaultDataLayout().secretListFile, "{ broken");
    expect((await secretLogs(PLAIN)).map((entry) => entry.event)).not.toContain("secrets.config_value_plain");
  });
});
