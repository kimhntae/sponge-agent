/** T-1816 U1~U5 — the one function every secret line of the setup wizard is drawn with. */
import { describe, expect, it } from "vitest";
import { maskSecret } from "../../../../../../src/adapters/channels/cli/components/setup/mask-secret.js";

describe("maskSecret (T-1816)", () => {
  it("U1 빈 값은 빈 문자열 — 안내 문구는 호출부가 낸다", () => {
    expect(maskSecret("")).toBe("");
  });

  it("U2 8자는 전부 *", () => {
    expect(maskSecret("abcd1234")).toBe("********");
  });

  it("U3 9자는 앞 4자 + * 5개", () => {
    expect(maskSecret("abcd12345")).toBe("abcd*****");
  });

  it("U4 1자·4자·5자는 길이만큼 *", () => {
    expect(maskSecret("a")).toBe("*");
    expect(maskSecret("abcd")).toBe("****");
    expect(maskSecret("abcde")).toBe("*****");
  });

  it("U5 19자는 앞 4자 + * 15개, 길이가 그대로", () => {
    const masked = maskSecret("FAKE-abcdefgh-12345");
    expect(masked).toBe("FAKE" + "*".repeat(15));
    expect(masked).toHaveLength(19);
  });
});
