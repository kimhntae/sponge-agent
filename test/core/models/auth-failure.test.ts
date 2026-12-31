// T-2119 — 인증 실패로 끝난 모델의 업체가 무엇으로 켜지는지에 따라 할 일이 갈린다.
import { describe, expect, it } from "vitest";
import { PROVIDER_DESCRIPTORS, isLocalModelServer } from "../../../src/contracts/providers/descriptor.js";
import { authFailureOf } from "../../../src/core/models/auth-failure.js";

describe("authFailureOf (T-2119)", () => {
  it("R2 키 업체는 전부 key 이고 자기 이름을 말한다", () => {
    const keyed = PROVIDER_DESCRIPTORS.filter((d) => d.keyEnvName !== null);
    expect(keyed.length).toBeGreaterThan(5);
    for (const d of keyed) expect(authFailureOf(`${d.id}:m`)).toEqual({ kind: "key", provider: d.displayName });
  });

  it("N6·N7 보관한 키면 그 이름을 말하고, 다른 업체의 키만 보관돼 있으면 전과 같다 (T-2433)", () => {
    for (const d of PROVIDER_DESCRIPTORS.filter((known) => known.keyEnvName !== null)) {
      const secret = `provider.${d.id}`;
      expect(authFailureOf(`${d.id}:m`, (name) => name === secret)).toEqual({ kind: "storedKey", provider: d.displayName, secret });
      expect(authFailureOf(`${d.id}:m`, (name) => name !== secret)).toEqual({ kind: "key", provider: d.displayName });
    }
    const all = () => true;
    expect(authFailureOf("cc-haiku", all).kind).toBe("login");
    for (const d of PROVIDER_DESCRIPTORS.filter(isLocalModelServer)) expect(authFailureOf(`${d.id}:m`, all).kind).toBe("server");
  });

  it("R3 claude CLI 는 login 이다", () => {
    expect(authFailureOf("cc-haiku")).toEqual({ kind: "login", provider: "Claude Code" });
  });

  it("R4 로컬 서버는 server, 업체를 알 수 없는 이름은 unknown 이다", () => {
    const local = PROVIDER_DESCRIPTORS.filter(isLocalModelServer);
    expect(local.length).toBeGreaterThan(0);
    for (const d of local) expect(authFailureOf(`${d.id}:m`)).toEqual({ kind: "server", provider: d.displayName });
    expect(authFailureOf("my-own-model")).toEqual({ kind: "unknown" });
    expect(authFailureOf("nobody:m")).toEqual({ kind: "unknown" });
  });
});
