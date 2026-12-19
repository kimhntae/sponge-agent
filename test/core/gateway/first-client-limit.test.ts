import { describe, expect, it } from "vitest";
import {
  GATEWAY_FIRST_CLIENT_LIMIT_MS,
  GATEWAY_FIRST_CLIENT_RECHECK_MS,
  GATEWAY_LAUNCHER_PID_ENV,
  launcherPidFromEnv,
} from "../../../src/core/gateway/first-client-limit.js";
import { GATEWAY_LAUNCHED_UP_TIMEOUT_MS } from "../../../src/core/gateway/ensure-policy.js";

describe("GATEWAY_FIRST_CLIENT_LIMIT_MS — 첫 접속 한도 (T-1314)", () => {
  it("T-1314 CLI 가 띄운 Gateway 를 기다리는 한도에서 유도한다 — 숫자를 따로 갖지 않는다", () => {
    expect(GATEWAY_FIRST_CLIENT_LIMIT_MS).toBe(GATEWAY_LAUNCHED_UP_TIMEOUT_MS);
  });
});

describe("launcherPidFromEnv — 띄운 프로세스 pid 읽기 (T-2083)", () => {
  it("T-2083 C1 양의 정수 값이면 그 pid", () => {
    expect(launcherPidFromEnv({ [GATEWAY_LAUNCHER_PID_ENV]: "4242" })).toBe(4242);
    expect(GATEWAY_LAUNCHER_PID_ENV).toBe("SPONGE_GATEWAY_LAUNCHER_PID");
  });

  it("T-2083 C2 값이 없거나 빈 문자열이면 없음", () => {
    expect(launcherPidFromEnv({})).toBeUndefined();
    expect(launcherPidFromEnv({ [GATEWAY_LAUNCHER_PID_ENV]: "" })).toBeUndefined();
  });

  it("T-2083 C3 0·음수·문자·섞인 값·소수·공백은 없음 — 엉뚱한 pid 를 살아 있다고 보지 않는다", () => {
    for (const raw of ["0", "-5", "abc", "12abc", "1.5", " ", " 12", "012", "99999999999999999999"]) {
      expect(launcherPidFromEnv({ [GATEWAY_LAUNCHER_PID_ENV]: raw }), raw).toBeUndefined();
    }
  });
});

describe("GATEWAY_FIRST_CLIENT_RECHECK_MS — 미룬 뒤 다시 보는 간격 (T-2083)", () => {
  it("T-2083 C4 5초이고 첫 접속 한도보다 짧다", () => {
    expect(GATEWAY_FIRST_CLIENT_RECHECK_MS).toBe(5_000);
    expect(GATEWAY_FIRST_CLIENT_RECHECK_MS).toBeLessThan(GATEWAY_FIRST_CLIENT_LIMIT_MS);
  });
});
