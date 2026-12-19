/**
 * 좁힌 읽기 세션의 셸 env 허용 목록 — run 20261109_t1162-cron-shell-network §5 E-1.
 * 예약 실행 셸은 sponge 가 모르는 토큰(GITHUB_TOKEN 등)도 받지 않는다. 켜진 스킬이 `requires.env` 로 적은 이름만 더 남는다.
 */
import { describe, expect, it } from "vitest";
import { NARROW_SHELL_ENV_NAMES, narrowShellEnv } from "../../../src/core/security/shell-env.js";

describe("narrowShellEnv", () => {
  const KEPT = [
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "TZ", "NVM_DIR",
    "NVM_BIN", "PYENV_ROOT", "CARGO_HOME", "RUSTUP_HOME", "VOLTA_HOME", "BUN_INSTALL", "PNPM_HOME", "COREPACK_HOME", "GOPATH",
  ];
  const DROPPED = ["GITHUB_TOKEN", "CLAUDE_CODE_MESSAGING_TOKEN", "AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY"];

  it("PM-25 NR-E1 허용 목록·LC_*·스킬이 적은 이름만 남고 값은 그대로다", () => {
    const env: NodeJS.ProcessEnv = {};
    for (const name of [...KEPT, ...DROPPED, "FOO_KEY"]) env[name] = `value-of-${name}`;
    const result = narrowShellEnv(env, new Set(["FOO_KEY"]));
    expect(Object.keys(result).sort()).toEqual([...KEPT, "FOO_KEY"].sort());
    for (const name of [...KEPT, "FOO_KEY"]) expect(result[name], name).toBe(`value-of-${name}`);
    for (const name of DROPPED) expect(name in result, name).toBe(false);
  });

  it("NR-E1b 허용 목록은 설계 D6 의 이름을 전부 담는다", () => {
    for (const name of KEPT.filter((n) => !n.startsWith("LC_"))) expect(NARROW_SHELL_ENV_NAMES, name).toContain(name);
  });
});
