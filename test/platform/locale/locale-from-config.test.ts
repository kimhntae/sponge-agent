/** T-1238 — `localeFromConfig` 는 `loadLocale` 과 같은 규칙을 이미 읽은 설정에 적용한다. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadLocale, localeFromConfig, type OsLocaleDeps } from "../../../src/platform/locale/os-locale.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const osTag = (tag: string | undefined): OsLocaleDeps => ({
  env: tag === undefined ? {} : { LANG: tag },
  platform: "linux",
});

describe("localeFromConfig", () => {
  it("CS-05 config 가 이기고, 없거나 틀리면 OS — loadLocale 과 같은 결과", async () => {
    const cases: [Record<string, unknown>, OsLocaleDeps, { locale: string; source: string }][] = [
      [{ language: "ko" }, osTag("en_US"), { locale: "ko", source: "config" }],
      [{}, osTag("ko_KR"), { locale: "ko", source: "os" }],
      [{ language: "fr" }, osTag(undefined), { locale: "en", source: "os" }],
    ];
    const dir = makeTempDir("sponge-locale-from-config-");
    try {
      for (const [config, deps, expected] of cases) {
        expect(await localeFromConfig(config, deps)).toEqual(expected);
        const file = path.join(dir, "sponge.config.json");
        fs.writeFileSync(file, JSON.stringify(config), "utf-8");
        expect(await loadLocale(file, deps)).toEqual(expected);
      }
    } finally {
      cleanupDir(dir);
    }
  });
});
