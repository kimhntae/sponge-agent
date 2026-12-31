// T-2433 A — 설정 파일의 비밀 값을 이름으로 넣고 뺀다. 그 칸 말고는 아무것도 바뀌지 않는다.
import { describe, expect, it } from "vitest";
import { configSecretValue, withConfigSecret, withoutConfigSecret, writtenConfigSecret } from "../../../src/contracts/config/config-secrets.js";
import { KNOWN_SECRETS } from "../../../src/contracts/secrets/secret-name.js";

const VALUE = "FAKE-A";
/** 모든 이름의 값과, 같은 구역의 다른 칸·모르는 칸·다른 구역이 든 설정. */
const full = (): Record<string, unknown> => {
  let config: Record<string, unknown> = {
    version: 1,
    theme: "dark",
    providers: { claudecode: { enabled: true }, anthropic: { enabled: false, note: "n" }, later: { apiKey: "not ours" } },
    channels: { cli: { enabled: true }, telegram: { enabled: true, ownerId: 7, note: "n" } },
    tools: { web: { search: { enabled: true, brave: { note: "n" } }, fetch: { a: 1 } } },
  };
  for (const secret of KNOWN_SECRETS) config = withConfigSecret(config, secret, `${VALUE}-${secret.name}`);
  return config;
};
const freeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null) Object.values(value).forEach(freeze);
  return Object.freeze(value);
};

describe("withConfigSecret · withoutConfigSecret (T-2433)", () => {
  it.each(KNOWN_SECRETS.map((secret) => [secret.name, secret] as const))("A1 %s 하나를 빼면 그 칸만 없어진다", (_name, secret) => {
    const config = full();
    const without = withoutConfigSecret(config, secret);
    expect(configSecretValue(without, secret)).toBeUndefined();
    expect(JSON.stringify(without)).not.toContain(`${VALUE}-${secret.name}"`);
    // 다시 넣으면 처음과 같다 = 다른 것은 그대로였다.
    expect(withConfigSecret(without, secret, `${VALUE}-${secret.name}`)).toEqual(config);
  });

  it("A2 구역이 없던 설정에도 넣고, 넣은 값이 읽힌다", () => {
    for (const secret of KNOWN_SECRETS) expect(configSecretValue(withConfigSecret({}, secret, VALUE), secret)).toBe(VALUE);
  });

  it("A3 입력을 바꾸지 않고, 틀린 모양의 칸은 지우지도 던지지도 않는다", () => {
    const wrong = [
      { providers: "x", channels: 3, tools: { web: [] } },
      {
        providers: Object.fromEntries(KNOWN_SECRETS.flatMap(({ use }) => (use.kind === "provider" ? [[use.id, { apiKey: 7 }]] : []))),
        channels: { telegram: { botToken: null } },
        tools: { web: { search: { brave: { apiKey: ["a"] } } } },
      },
    ];
    for (const config of [full(), ...wrong]) {
      const before = structuredClone(config);
      freeze(config);
      for (const secret of KNOWN_SECRETS) {
        withConfigSecret(config, secret, VALUE);
        const without = withoutConfigSecret(config, secret);
        if (wrong.includes(config as never)) expect(without).toEqual(before);
      }
      expect(config).toEqual(before);
    }
  });

  it("A4 구역의 다른 칸이 틀려 쓰이지 않는 키도, 지워질 글자면 적힌 값으로 읽힌다", () => {
    for (const secret of KNOWN_SECRETS) expect(writtenConfigSecret(full(), secret)).toBe(`${VALUE}-${secret.name}`);
    const broken = {
      providers: { openai: { apiKey: ` ${VALUE} `, enabled: "true" } },
      channels: { telegram: { botToken: VALUE, enabled: "true" } },
      tools: { web: { search: { maxResults: "5", brave: { apiKey: VALUE } } } },
    };
    for (const name of ["provider.openai", "telegram.bot-token", "search.brave"]) {
      const secret = KNOWN_SECRETS.find((known) => known.name === name)!;
      expect(configSecretValue(broken, secret)).toBeUndefined();
      expect(writtenConfigSecret(broken, secret)).toBe(VALUE);
      expect(writtenConfigSecret(withoutConfigSecret(broken, secret), secret)).toBeUndefined();
    }
    for (const secret of KNOWN_SECRETS) expect(writtenConfigSecret({ providers: "x", channels: 3, tools: [] }, secret)).toBeUndefined();
  });
});
