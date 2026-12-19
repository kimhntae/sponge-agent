import { describe, it, expect } from "vitest";
import {
  wrapShellSpawn,
  SANDBOX_EXEC_PATH,
} from "../../../src/core/security/sandbox-wrap.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

/**
 * 래핑 함수는 2026-09-18부터 `KernelSandbox`를 받는다 — 값의 존재가 곧 "이 플랫폼에서
 * 실제로 `sandbox-exec`을 쓸 수 있다"의 증거여야 하기 때문이다. 경로 판정용 `SandboxSpec`을
 * 넘기면 컴파일되지 않는다.
 */
const spec = {
  backend: "macos-seatbelt" as const,
  spec: makeSandboxSpec({ writePaths: ["/proj"], denyReadPaths: ["/secret"] }),
};

describe("wrapShellSpawn", () => {
  // PersistentShell은 `/bin/bash -l`을 띄우고 명령을 stdin으로 흘려 cwd/env를
  // 유지한다. -c가 붙으면 셸이 명령 하나만 실행하고 죽어 상태 지속이 깨진다.
  it("-c를 붙이지 않고 셸 인자를 그대로 보존한다", () => {
    const argv = wrapShellSpawn(spec, "/bin/bash", ["-l"]);
    expect(argv[0]).toBe(SANDBOX_EXEC_PATH);
    expect(argv[1]).toBe("-p");
    expect(argv[3]).toBe("/bin/bash");
    expect(argv[4]).toBe("-l");
    expect(argv).not.toContain("-c");
    expect(argv).toHaveLength(5);
  });

  it("프로파일을 인라인 문자열로 넘긴다 (임시 파일 없음)", () => {
    const argv = wrapShellSpawn(spec, "/bin/bash", ["-l"]);
    expect(argv[2]).toContain("(version 1)");
    expect(argv[2]).toContain('(subpath "/proj")');
    expect(argv).not.toContain("-f");
  });

  it("셸 인자가 없어도 동작한다", () => {
    expect(wrapShellSpawn(spec, "/bin/sh", [])).toHaveLength(4);
  });
});
