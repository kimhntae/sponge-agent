import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getDefaultClaudeCodeProjectsDir,
  getDefaultCliLogPath,
  getDefaultGatewayBootLogPath,
  getDefaultGatewayLogPath,
  getDefaultGatewayPidPath,
  resolveClaudeCodeProjectsDir,
  resolveClaudeCodeTempDir,
} from "../../../src/platform/config/default-paths.js";
import { buildDefaultDenyReadPaths } from "../../../src/core/security/sandbox-defaults.js";

describe("resolveClaudeCodeProjectsDir (T-1869)", () => {
  it("T1 CLAUDE_CONFIG_DIR 이 없거나 비었으면 <home>/.claude/projects, 값이 있으면 <값>/projects", () => {
    expect(resolveClaudeCodeProjectsDir({}, "/home/u")).toBe(path.join("/home/u", ".claude", "projects"));
    expect(resolveClaudeCodeProjectsDir({ CLAUDE_CONFIG_DIR: "" }, "/home/u")).toBe(path.join("/home/u", ".claude", "projects"));
    expect(resolveClaudeCodeProjectsDir({ CLAUDE_CONFIG_DIR: "   " }, "/home/u")).toBe(path.join("/home/u", ".claude", "projects"));
    expect(resolveClaudeCodeProjectsDir({ CLAUDE_CONFIG_DIR: "/x/cfg" }, "/home/u")).toBe(path.join("/x/cfg", "projects"));
  });

  it("T1 getDefaultClaudeCodeProjectsDir 는 이 프로세스의 CLAUDE_CONFIG_DIR 을 읽는다", () => {
    const original = process.env["CLAUDE_CONFIG_DIR"];
    try {
      process.env["CLAUDE_CONFIG_DIR"] = "/tmp/cc-cfg";
      expect(getDefaultClaudeCodeProjectsDir()).toBe(path.join("/tmp/cc-cfg", "projects"));
      delete process.env["CLAUDE_CONFIG_DIR"];
      expect(getDefaultClaudeCodeProjectsDir()).toBe(path.join(os.homedir(), ".claude", "projects"));
    } finally {
      if (original === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = original;
    }
  });
});

describe("resolveClaudeCodeTempDir (T-2232)", () => {
  const mac = { platform: "darwin", tmpdir: "/var/folders/x", uid: 501 } as const;
  const linux = { platform: "linux", tmpdir: "/var/tmp", uid: 1000 } as const;

  it("R1 macOS 는 $TMPDIR 이 아니라 /tmp 아래다", () => {
    expect(resolveClaudeCodeTempDir({}, mac)).toBe(path.join("/tmp", "claude-501"));
  });

  it("R2 Linux 는 시스템 임시 폴더 아래다", () => {
    expect(resolveClaudeCodeTempDir({}, linux)).toBe(path.join("/var/tmp", "claude-1000"));
  });

  it("R3 CLAUDE_CODE_TMPDIR 이 있으면 그 아래, 비었으면 없는 것과 같다", () => {
    for (const system of [mac, linux]) {
      expect(resolveClaudeCodeTempDir({ CLAUDE_CODE_TMPDIR: "/x/t" }, system)).toBe(path.join("/x/t", `claude-${system.uid}`));
      for (const blank of ["", "   "]) {
        expect(resolveClaudeCodeTempDir({ CLAUDE_CODE_TMPDIR: blank }, system)).toBe(resolveClaudeCodeTempDir({}, system));
      }
    }
  });

  it("R4 Windows 는 uid 없이 claude 다", () => {
    const dir = resolveClaudeCodeTempDir({}, { platform: "win32", tmpdir: "/win-temp", uid: undefined });
    expect(dir).toBe(path.join("/win-temp", "claude"));
  });
});

describe("getDefaultGatewayLogPath", () => {
  const originalEnv = process.env["SPONGE_DATA_DIR"];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env["SPONGE_DATA_DIR"];
    } else {
      process.env["SPONGE_DATA_DIR"] = originalEnv;
    }
  });

  it(".sponge/logs/gateway.log로 끝나는 기본 경로 반환", () => {
    delete process.env["SPONGE_DATA_DIR"];
    const result = getDefaultGatewayLogPath();
    expect(result).toMatch(/\.sponge[/\\]logs[/\\]gateway\.log$/);
  });

  it("SPONGE_DATA_DIR 재정의 사용", () => {
    process.env["SPONGE_DATA_DIR"] = "/custom/data";
    const result = getDefaultGatewayLogPath();
    expect(result).toMatch(/^\/custom\/data[/\\]logs[/\\]gateway\.log$/);
  });
});

describe("getDefaultGatewayBootLogPath (D4)", () => {
  const originalEnv = process.env["SPONGE_DATA_DIR"];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env["SPONGE_DATA_DIR"];
    } else {
      process.env["SPONGE_DATA_DIR"] = originalEnv;
    }
  });

  it("T-39 데이터 디렉토리 logs/의 gateway-boot.log이고 SPONGE_DATA_DIR를 따라간다", () => {
    delete process.env["SPONGE_DATA_DIR"];
    expect(getDefaultGatewayBootLogPath()).toMatch(/\.sponge[/\\]logs[/\\]gateway-boot\.log$/);
    process.env["SPONGE_DATA_DIR"] = "/custom/data";
    expect(getDefaultGatewayBootLogPath()).toMatch(/^\/custom\/data[/\\]logs[/\\]gateway-boot\.log$/);
  });

  it("T-40 gateway.log·daemon.log·pid 파일과 다른 경로다", () => {
    process.env["SPONGE_DATA_DIR"] = "/custom/data";
    const boot = getDefaultGatewayBootLogPath();
    expect(new Set([boot, getDefaultGatewayLogPath(), getDefaultGatewayPidPath(), "/custom/data/logs/daemon.log"]).size).toBe(4);
  });
});

describe("getDefaultCliLogPath (T-476)", () => {
  const originalEnv = process.env["SPONGE_DATA_DIR"];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env["SPONGE_DATA_DIR"];
    } else {
      process.env["SPONGE_DATA_DIR"] = originalEnv;
    }
  });

  it("기본 경로는 .sponge/logs/cli.log 로 끝난다", () => {
    delete process.env["SPONGE_DATA_DIR"];
    expect(getDefaultCliLogPath()).toMatch(/\.sponge[/\\]logs[/\\]cli\.log$/);
  });

  it("SPONGE_DATA_DIR 재정의를 따라간다", () => {
    process.env["SPONGE_DATA_DIR"] = "/custom/data";
    expect(getDefaultCliLogPath()).toMatch(/^\/custom\/data[/\\]logs[/\\]cli\.log$/);
  });

  it("gateway.log 와 같은 폴더의 다른 파일이다", () => {
    process.env["SPONGE_DATA_DIR"] = "/custom/data";
    const cli = getDefaultCliLogPath();
    const gateway = getDefaultGatewayLogPath();
    expect(path.dirname(cli)).toBe(path.dirname(gateway));
    expect(cli).not.toBe(gateway);
  });
});

describe("기본 데이터 폴더 위치와 원래 설치 봉인이 같은 곳을 가리킨다 (T-1540)", () => {
  const originalEnv = process.env["SPONGE_DATA_DIR"];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env["SPONGE_DATA_DIR"];
    } else {
      process.env["SPONGE_DATA_DIR"] = originalEnv;
    }
  });

  it("T-1540 DD-2 SPONGE_DATA_DIR 가 없으면 데이터 폴더는 홈의 .sponge 다", () => {
    delete process.env["SPONGE_DATA_DIR"];
    expect(getDefaultGatewayLogPath()).toBe(path.join(os.homedir(), ".sponge", "logs", "gateway.log"));
  });

  it("T-1540 DD-3 SPONGE_DATA_DIR 를 바깥으로 돌려도 기본 위치는 봉인 목록에 있다", () => {
    delete process.env["SPONGE_DATA_DIR"];
    const defaultDir = path.dirname(path.dirname(getDefaultGatewayLogPath()));
    const paths = buildDefaultDenyReadPaths({ homeDir: os.homedir(), spongeDataDir: "/tmp/elsewhere" });
    expect(paths.filter((entry) => entry === defaultDir)).toHaveLength(1);
  });
});
