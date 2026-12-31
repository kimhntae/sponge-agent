// T-2430 A1·E5 — 받는 비밀 이름은 업체 표·검색 표에서 나오고, `secrets.store` 는 틀려도 기본값으로 돈다.
import { describe, expect, it } from "vitest";
import { parseSecretStoreSetting } from "../../../src/contracts/config/secrets-config.js";
import { PROVIDER_DESCRIPTORS } from "../../../src/contracts/providers/descriptor.js";
import { KNOWN_SECRETS, findKnownSecret } from "../../../src/contracts/secrets/secret-name.js";
import { KEYED_SEARCH_BACKENDS } from "../../../src/contracts/tools/web-config.js";

describe("비밀 이름 (T-2430)", () => {
  it("A1 키가 있는 업체·검색 백엔드와 Telegram 토큰이 빠짐없이, 그것만 있다", () => {
    const expected = [
      ...PROVIDER_DESCRIPTORS.filter((d) => d.keyEnvName !== null).map((d) => [`provider.${d.id}`, d.keyEnvName]),
      ["telegram.bot-token", "TELEGRAM_BOT_TOKEN"],
      ...KEYED_SEARCH_BACKENDS.map((b) => [`search.${b.id}`, b.envVar]),
    ];
    expect(KNOWN_SECRETS.map((secret) => [secret.name, secret.envName])).toEqual(expected);
    expect(new Set(KNOWN_SECRETS.map((secret) => secret.name)).size).toBe(KNOWN_SECRETS.length);
  });

  it("A1 키 없는 업체·스킬 값·환경 변수 이름은 받지 않는다", () => {
    const keyless = PROVIDER_DESCRIPTORS.filter((d) => d.keyEnvName === null).map((d) => `provider.${d.id}`);
    expect(keyless.length).toBeGreaterThan(0);
    for (const name of [...keyless, "NOTION_API_KEY", "ANTHROPIC_API_KEY", "skill.notion", ""]) {
      expect(findKnownSecret(name), name).toBeUndefined();
    }
  });
});

describe("secrets.store (T-2430 E5)", () => {
  it.each([
    [{}, "darwin", "keychain", false],
    [{}, "linux", "file", false],
    [{ secrets: {} }, "darwin", "keychain", false],
    [{ secrets: { store: "file" } }, "darwin", "file", false],
    [{ secrets: { store: "keychain" } }, "darwin", "keychain", false],
    [{ secrets: { store: "keychain" } }, "linux", "file", true],
    [{ secrets: { store: "vault" } }, "darwin", "keychain", true],
    [{ secrets: "file" }, "linux", "file", true],
  ] as const)("E5 %j · %s → %s (틀림 %s)", (config, platform, place, invalid) => {
    expect(parseSecretStoreSetting(config, platform)).toEqual({ place, invalid });
  });
});
