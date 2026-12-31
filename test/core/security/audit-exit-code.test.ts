import { describe, expect, it } from "vitest";
import {
  CONFIG_EXPOSED_CHECK_ID,
  UNCHECKED_CHECK_ID,
  type SecurityFinding,
} from "../../../src/contracts/security/audit.js";
import { auditExitCode } from "../../../src/core/security/audit-exit-code.js";

const finding = (checkId: string, severity: SecurityFinding["severity"]) => ({ checkId, severity });
const UNCHECKED = Object.values(UNCHECKED_CHECK_ID);

describe("T-2329 auditExitCode — 심각 1 · 검사하지 못함 2 · 그 밖 0", () => {
  it("X1 --json 에 실리는 이름은 그대로다", () => {
    expect(UNCHECKED_CHECK_ID).toEqual({ config: "config.unreadable", path: "fs.path-unreadable", hook: "hook.unreadable", secrets: "secrets.unreadable" });
    expect(CONFIG_EXPOSED_CHECK_ID).toEqual({ readable: "fs.config-world-readable", writable: "fs.config-world-writable" });
  });

  it.each(UNCHECKED)("X2 심각이 있으면 %s 가 함께여도 순서와 무관하게 1", (id) => {
    const both = [finding(id, "warning"), finding("hook.world-writable", "critical")];
    expect(auditExitCode(both)).toBe(1);
    expect(auditExitCode([...both].reverse())).toBe(1);
  });

  it("X3 발견이 없거나 보통 경고·정보뿐이면 0, 심각만이면 1", () => {
    expect(auditExitCode([])).toBe(0);
    expect(
      auditExitCode([
        finding("config.plain-secret", "warning"),
        finding("fs.state-dir-permissions", "warning"),
        finding("fs.path-not-found", "info"),
        finding("hook.not-executable", "info"),
      ]),
    ).toBe(0);
    expect(auditExitCode([finding("gateway.non-loopback-bind", "critical")])).toBe(1);
  });

  it.each(UNCHECKED)("X3 %s 만 있으면 2", (id) => {
    expect(auditExitCode([finding(id, "warning")])).toBe(2);
  });

  it("X3b 이름만 비슷한 발견은 검사하지 못함이 아니다", () => {
    expect(auditExitCode([finding("x.unreadable", "warning")])).toBe(0);
  });
});
