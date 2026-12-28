/** 짧은 OS 명령에 건네는 환경 — 적은 이름만 (T-2315). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { osCommandEnv } from "../../../src/platform/config/os-command-env.js";

describe("osCommandEnv (T-2315)", () => {
  beforeEach(() => {
    vi.stubEnv("SPONGE_TEST_A", "1");
    vi.stubEnv("SPONGE_TEST_B", "");
    vi.stubEnv("SPONGE_TEST_C", undefined);
    vi.stubEnv("SPONGE_TEST_LEAK", "leak-sentinel");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("U1 적은 이름 중 값이 있는 것만 담는다 — 빈 문자열은 값이고, 없는 이름은 키도 없다", () => {
    expect(osCommandEnv(["SPONGE_TEST_A", "SPONGE_TEST_B", "SPONGE_TEST_C"])).toStrictEqual({ SPONGE_TEST_A: "1", SPONGE_TEST_B: "" });
  });

  it("U1b 적은 이름이 없으면 비어 있다", () => {
    expect(osCommandEnv([])).toStrictEqual({});
  });

  it("U1c 돌려준 것을 고쳐도 이 프로세스의 환경은 그대로다", () => {
    const env = osCommandEnv(["SPONGE_TEST_A"]);
    env["SPONGE_TEST_A"] = "changed";
    expect(process.env["SPONGE_TEST_A"]).toBe("1");
  });
});
