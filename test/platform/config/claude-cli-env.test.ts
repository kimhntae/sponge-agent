import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeCliEnv } from "../../../src/platform/config/claude-cli-env.js";
import { childProcessEnv } from "../../../src/platform/config/env.js";
import { LOADER_PIN_ENV_NAMES } from "../../../src/platform/process/ts-launch.js";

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

  it("W3 T-2232 CLAUDE_CODE_TMPDIR 은 그대로 넘긴다 — CLI 와 사본 정리가 같은 폴더를 본다", () => {
    vi.stubEnv("CLAUDE_CODE_TMPDIR", "/x/t");
    expect(claudeCliEnv()["CLAUDE_CODE_TMPDIR"]).toBe("/x/t");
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

describe("claudeCliEnv — sponge 를 띄운 로더 설정 (T-2283)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("PM-35 TL-14 claude CLI 에 넘기지 않는다", () => {
    for (const name of LOADER_PIN_ENV_NAMES) vi.stubEnv(name, "pinned");
    const env = claudeCliEnv();
    expect(LOADER_PIN_ENV_NAMES.filter((name) => name in env)).toEqual([]);
  });
});

const ATTACHMENTS = "CLAUDE_CODE_DISABLE_ATTACHMENTS";

// T-2236 — CLI 가 글 속 `@경로` 를 sponge 정책 밖에서 펼쳐 읽지 않게 하는 스위치. 봉인이라 사용자 환경이 끄지 못한다.
describe("claudeCliEnv — 글 속 @경로 펼침 끄기 (T-2236)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("PM-06 A1 정하지 않아도 켠다", () => {
    vi.stubEnv(ATTACHMENTS, undefined);
    expect(claudeCliEnv()[ATTACHMENTS]).toBe("1");
  });

  it.each(["0", "false", "1", ""])("PM-06 A2·A3 사용자가 정한 값(%j)이 끄지 못한다", (value) => {
    vi.stubEnv(ATTACHMENTS, value);
    expect(claudeCliEnv()[ATTACHMENTS]).toBe("1");
  });

  it("A4 셸 도구가 받는 환경에도 이 프로세스의 환경에도 넣지 않는다", () => {
    vi.stubEnv(ATTACHMENTS, undefined);
    claudeCliEnv();
    expect(ATTACHMENTS in childProcessEnv()).toBe(false);
    expect(process.env[ATTACHMENTS]).toBeUndefined();
  });
});

// T-2349 — claude 는 에이전트가 쓰는 폴더에서 돌아, 그 폴더 기준으로 읽히는 PATH 항목을 받지 않는다.
describe("claudeCliEnv — PATH 의 절대 경로 항목만 (T-2349)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("PM-35 C-1 상대·빈 항목을 빼고 순서를 지킨다", () => {
    vi.stubEnv("PATH", "rel:/usr/bin::.:/bin");
    expect(claudeCliEnv()["PATH"]).toBe("/usr/bin:/bin");
  });

  it.each([undefined, "", "rel:."])("PM-35 C-2 남는 것이 없으면 없는 폴더를 준다 — %j", (value) => {
    vi.stubEnv("PATH", value);
    expect(claudeCliEnv()["PATH"]).toBe("/nonexistent");
  });

  it("C-3 셸 도구가 받는 환경과 이 프로세스의 PATH 는 그대로다", () => {
    vi.stubEnv("PATH", "rel::/usr/bin");
    claudeCliEnv();
    expect(childProcessEnv()["PATH"]).toBe("rel::/usr/bin");
    expect(process.env["PATH"]).toBe("rel::/usr/bin");
  });
});
