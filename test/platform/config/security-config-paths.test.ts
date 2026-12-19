import { describe, it, expect, afterEach } from "vitest";
import {
  getDefaultToolPolicyConfigPath,
  getDefaultUserHooksDir,
  getDefaultSessionsDir,
  getDefaultStatDir,
} from "../../../src/platform/config/security-config-paths.js";

describe("getDefaultToolPolicyConfigPath", () => {
  const originalEnv = process.env["SPONGE_DATA_DIR"];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env["SPONGE_DATA_DIR"];
    } else {
      process.env["SPONGE_DATA_DIR"] = originalEnv;
    }
  });

  it(".sponge/config/tool-policy.yaml로 끝나는 경로 반환", () => {
    delete process.env["SPONGE_DATA_DIR"];
    const result = getDefaultToolPolicyConfigPath();
    expect(result).toMatch(/\.sponge[/\\]config[/\\]tool-policy\.yaml$/);
  });

  it("SPONGE_DATA_DIR 재정의 사용", () => {
    process.env["SPONGE_DATA_DIR"] = "/custom/data";
    const result = getDefaultToolPolicyConfigPath();
    expect(result).toMatch(/^\/custom\/data[/\\]config[/\\]tool-policy\.yaml$/);
  });
});

describe("getDefaultUserHooksDir", () => {
  const originalEnv = process.env["SPONGE_DATA_DIR"];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env["SPONGE_DATA_DIR"];
    } else {
      process.env["SPONGE_DATA_DIR"] = originalEnv;
    }
  });

  it(".sponge/config/hooks로 끝나는 경로 반환", () => {
    delete process.env["SPONGE_DATA_DIR"];
    const result = getDefaultUserHooksDir();
    expect(result).toMatch(/\.sponge[/\\]config[/\\]hooks$/);
  });

  it("SPONGE_DATA_DIR 재정의 사용", () => {
    process.env["SPONGE_DATA_DIR"] = "/custom/data";
    const result = getDefaultUserHooksDir();
    expect(result).toMatch(/^\/custom\/data[/\\]config[/\\]hooks$/);
  });
});

describe("getDefaultSessionsDir", () => {
  const originalEnv = process.env["SPONGE_DATA_DIR"];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env["SPONGE_DATA_DIR"];
    } else {
      process.env["SPONGE_DATA_DIR"] = originalEnv;
    }
  });

  it("프로젝트별 상태 폴더들의 부모(.sponge/state/projects)를 반환 — 대화 기록·세션 목록이 그 아래에 있다", () => {
    delete process.env["SPONGE_DATA_DIR"];
    expect(getDefaultSessionsDir()).toMatch(/\.sponge[/\\]state[/\\]projects$/);
  });

  it("SPONGE_DATA_DIR 재정의 사용", () => {
    process.env["SPONGE_DATA_DIR"] = "/custom/data";
    expect(getDefaultSessionsDir()).toBe("/custom/data/state/projects");
  });
});

describe("getDefaultStatDir", () => {
  const originalEnv = process.env["SPONGE_DATA_DIR"];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env["SPONGE_DATA_DIR"];
    } else {
      process.env["SPONGE_DATA_DIR"] = originalEnv;
    }
  });

  it(".sponge/state로 끝나는 경로 반환 — sponge가 쓰는 상태의 루트", () => {
    delete process.env["SPONGE_DATA_DIR"];
    expect(getDefaultStatDir()).toMatch(/\.sponge[/\\]state$/);
  });

  it("SPONGE_DATA_DIR 재정의 사용", () => {
    process.env["SPONGE_DATA_DIR"] = "/custom/data";
    expect(getDefaultStatDir()).toBe("/custom/data/state");
  });
});
