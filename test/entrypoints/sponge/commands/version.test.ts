import { describe, expect, it } from "vitest";
import { isVersionFlag, runVersionCommand } from "../../../../src/entrypoints/sponge/commands/version.js";

describe("T-2117 sponge --version", () => {
  it("--version·-v 만 버전 요청이다", () => {
    expect(isVersionFlag("--version")).toBe(true);
    expect(isVersionFlag("-v")).toBe(true);
    for (const other of [undefined, "version", "-V", "--v", "help", "chat"]) expect(isVersionFlag(other)).toBe(false);
  });

  it("빌드 식별 값을 한 줄로 내고 0 을 돌려준다", async () => {
    const out: string[] = [];
    const code = await runVersionCommand({
      readIdentity: async () => "0.1.0+abc123",
      packageVersion: "0.1.0",
      stdout: (t) => out.push(t),
    });
    expect(code).toBe(0);
    expect(out.join("")).toBe("0.1.0+abc123\n");
  });

  it("식별 값을 모르면 패키지 버전을 낸다", async () => {
    const out: string[] = [];
    const code = await runVersionCommand({ readIdentity: async () => undefined, packageVersion: "0.1.0", stdout: (t) => out.push(t) });
    expect(code).toBe(0);
    expect(out.join("")).toBe("0.1.0\n");
  });
});
