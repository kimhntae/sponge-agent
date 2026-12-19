import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeCliEnv } from "../../../src/platform/config/claude-cli-env.js";
import { childProcessEnv } from "../../../src/platform/config/env.js";

const REMINDER = "CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS";

// T-2001 — sponge 가 띄우는 `claude` 의 환경. 글 없이 도구를 다섯 번 부르면 CLI 가 끼워 넣는 "한마디 하라" 안내를 끈다.
describe("claudeCliEnv (T-2001)", () => {
  beforeEach(() => {
    vi.stubEnv(REMINDER, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("E1 안내를 끄는 변수를 1000 으로 넣는다", () => {
    expect(claudeCliEnv()[REMINDER]).toBe("1000");
  });

  it.each(["5", "0"])("E2 사용자가 정한 값(%s)은 그대로 둔다", (value) => {
    vi.stubEnv(REMINDER, value);
    expect(claudeCliEnv()[REMINDER]).toBe(value);
  });

  it("E3 빈 글자는 정하지 않은 것으로 본다", () => {
    vi.stubEnv(REMINDER, "");
    expect(claudeCliEnv()[REMINDER]).toBe("1000");
  });

  it("E4 sponge 비밀은 빠지고 사용자의 나머지 환경은 남는다", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "fake-anthropic");
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", "fake-gw");
    vi.stubEnv("GH_TOKEN", "fake-gh");
    const env = claudeCliEnv();
    expect("ANTHROPIC_API_KEY" in env).toBe(false);
    expect("SPONGE_GATEWAY_TOKEN" in env).toBe(false);
    expect(env["GH_TOKEN"]).toBe("fake-gh");
    expect(env["PATH"]).toBe(process.env["PATH"]);
  });

  it("E5 이 프로세스의 환경은 바꾸지 않는다", () => {
    const env = claudeCliEnv();
    env["SPONGE_T2001_MARK"] = "changed";
    expect(process.env[REMINDER]).toBeUndefined();
    expect(process.env["SPONGE_T2001_MARK"]).toBeUndefined();
  });

  it("E6 셸 도구가 받는 환경에는 들어가지 않는다", () => {
    claudeCliEnv();
    expect(REMINDER in childProcessEnv()).toBe(false);
  });
});
