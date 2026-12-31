// T-2430 J1~J5 — 보안 점검이 보관한 비밀 값에 대해 말하는 것. 키체인은 부르지 않는다(실행기를 받지도 않는다).
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataLayout, type DataLayout } from "../../../src/core/config/data-layout.js";
import { openStoredSecrets } from "../../../src/platform/secrets/open-stored-secrets.js";
import { checkConfigSecrets } from "../../../src/core/security/config-audit.js";
import { checkStoredSecrets } from "../../../src/platform/security/secret-audit.js";
import { FakeSecurity, leaks } from "../../helpers/fake-security.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const VALUE = "FAKE-SECRET-audit";
const REF = { name: "provider.anthropic", alias: "default" };
const IN_CONFIG = { providers: { anthropic: { apiKey: "FAKE-OLD-audit" } } };
let dir: string;
let layout: DataLayout;
let security: FakeSecurity;
beforeEach(() => {
  dir = makeTempDir("secret-audit-");
  layout = dataLayout(dir);
  fs.mkdirSync(layout.stateDir, { recursive: true });
  security = new FakeSecurity();
});
afterEach(() => cleanupDir(dir));

const save = (place: "file" | "keychain") => openStoredSecrets({ layout, runSecurity: security.run }).save(REF, VALUE, place);
const check = (config: Record<string, unknown> = {}, locale: "ko" | "en" = "ko") =>
  checkStoredSecrets({ layout, config, configPath: layout.configFile }, locale);
const ids = async (config?: Record<string, unknown>) => (await check(config)).map((f) => f.checkId);

describe("checkStoredSecrets (T-2430)", () => {
  it("아무것도 보관하지 않았으면 설정 파일에만 있는 키만 말한다 (T-2433)", async () => {
    expect(await ids()).toEqual([]);
    expect(await ids(IN_CONFIG)).toEqual(["secrets.config-plain"]);
  });

  it("J1·J3 키체인에만 있으면 평문 발견이 없고, 설정에도 있으면 쓰이지 않는 평문 키를 말한다", async () => {
    await save("keychain");
    const calls = security.calls.length;
    expect(await ids()).toEqual([]);
    expect(await ids(IN_CONFIG)).toEqual(["secrets.config-unused"]);
    expect(security.calls).toHaveLength(calls);
  });

  it("J1·J2 전용 파일에 있으면 평문 보관을, 권한이 넓으면 그것도 말한다", async () => {
    await save("file");
    expect(await ids()).toEqual(["secrets.plain-file"]);
    fs.chmodSync(layout.secretValuesFile, 0o644);
    expect(await ids()).toEqual(["secrets.plain-file", "secrets.file-permissions"]);
  });

  it("J5 목록이나 값 파일이 깨져도 끝까지 돌고, 보지 못했다고 말한다", async () => {
    fs.writeFileSync(layout.secretListFile, "{ broken");
    fs.writeFileSync(layout.secretValuesFile, "{ broken", { mode: 0o600 });
    expect(await ids(IN_CONFIG)).toEqual(["secrets.unreadable", "secrets.unreadable"]);
  });

  it.each(["ko", "en"] as const)("N3·N4 보관하지 않은 키는 모양을 아는 것이든 아니든 한 번만, 이름마다 말한다 (%s)", async (locale) => {
    const shaped = ["sk", "ant", "api03", "aB3dE5fG7h".repeat(4)].join("-");
    const config = {
      providers: { anthropic: { apiKey: shaped }, openai: { apiKey: "FAKE-OLD-1", enabled: false } },
      channels: { telegram: { botToken: "FAKE-OLD-2" } },
      tools: { web: { search: { brave: { apiKey: "FAKE-OLD-3" } } } },
    };
    const found = await check(config, locale);
    expect(found.map((f) => f.checkId)).toEqual(Array(3).fill("secrets.config-plain"));
    for (const [at, name] of ["provider.openai", "telegram.bot-token", "search.brave"].entries()) expect(found[at]?.message).toContain(name);
    for (const finding of found) expect(finding.remediation).toContain("sponge setup");
    expect(JSON.stringify(found)).not.toContain("FAKE-OLD");
    const byShape = checkConfigSecrets(config, layout.configFile, locale, false);
    expect(byShape.map((f) => f.checkId)).toEqual(["config.plain-secret"]);
    expect(byShape[0]?.remediation).toContain("sponge setup");
    expect(security.calls).toEqual([]);
    expect(fs.existsSync(layout.secretListFile)).toBe(false);
  });

  it("J4 두 언어 모두 이름은 있고 값은 없다", async () => {
    await save("file");
    fs.chmodSync(layout.secretValuesFile, 0o644);
    for (const locale of ["ko", "en"] as const) {
      const text = JSON.stringify(await check(IN_CONFIG, locale));
      expect(text.match(/provider\.anthropic/g)).toHaveLength(2);
      expect(leaks(text, VALUE) || leaks(text, "FAKE-OLD-audit")).toBe(false);
    }
  });
});
