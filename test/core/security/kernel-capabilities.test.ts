/**
 * T-1742 — the per-backend kernel facts are one declaration, and the older public names are views of it.
 */
import { describe, it, expect } from "vitest";
import { KERNEL_CAPABILITIES, SANDBOX_BACKENDS } from "../../../src/core/security/kernel-capabilities.js";
import { BACKEND_APPROVAL_LIMITS } from "../../../src/core/security/approval-folder.js";
import { NARROW_READ_MEASURED } from "../../../src/core/security/trust-capabilities.js";
import type { SandboxBackend } from "../../../src/contracts/security/sandbox.js";

const ALL_BACKENDS: readonly SandboxBackend[] = ["macos-seatbelt", "linux-bwrap"];
const SHARED_RULES = [
  "read-denied",
  "read-personal",
  "write-sealed",
  "write-carved-out",
  "write-instruction",
  "write-personal",
  "write-user-skills",
  "write-shared-other",
  "third-party-shared",
  "write-covers-sealed",
  // T-2065: the folders above a write carve-out are pinned on both kernels.
  "write-covers-carved-out",
];

describe("T-1742 커널 능력 선언", () => {
  const mac = KERNEL_CAPABILITIES["macos-seatbelt"];
  const linux = KERNEL_CAPABILITIES["linux-bwrap"];

  it("KC-1 공통 11개는 두 커널에, shell-proc-write 는 macOS 에만", () => {
    expect([...linux.enforcedRules].sort()).toEqual([...SHARED_RULES].sort());
    expect([...mac.enforcedRules].sort()).toEqual([...SHARED_RULES, "shell-proc-write"].sort());
    expect([...mac.enforcedRules].filter((rule) => !linux.enforcedRules.has(rule))).toEqual(["shell-proc-write"]);
    expect(mac.enforcedRules.has("third-party-outside")).toBe(false);
    expect(linux.enforcedRules.has("third-party-outside")).toBe(false);
  });

  it("KC-2 any 는 두 커널 같은 패턴이고 거부 문장에만 맞는다", () => {
    expect(mac.refusalText.any.source).toBe(linux.refusalText.any.source);
    for (const caps of [mac, linux]) {
      expect(caps.refusalText.any.test("touch: x: Operation not permitted")).toBe(true);
      expect(caps.refusalText.any.test("rm: cannot remove 'x': Read-only file system")).toBe(true);
      expect(caps.refusalText.any.test("bash: foo: command not found")).toBe(false);
    }
  });

  it("KC-3 sealedRead 는 bubblewrap 만", () => {
    expect(mac.refusalText.sealedRead).toBeUndefined();
    expect(linux.refusalText.sealedRead?.test("cat: x: No such file or directory")).toBe(true);
    expect(linux.refusalText.sealedRead?.test("ls: cannot open directory 'x': Permission denied")).toBe(true);
    expect(linux.refusalText.sealedRead?.test("bash: foo: command not found")).toBe(false);
  });

  it("KC-4 불린 칸", () => {
    expect({
      rebuildsFileRuleFolders: mac.rebuildsFileRuleFolders,
      mountsOnlyExisting: mac.mountsOnlyExisting,
      narrowReadMeasured: mac.narrowReadMeasured,
      claudeCodeSandboxNeedsSocat: mac.claudeCodeSandboxNeedsSocat,
      unlinkDenyOnFiles: mac.unlinkDenyOnFiles,
    }).toEqual({
      rebuildsFileRuleFolders: false,
      mountsOnlyExisting: false,
      narrowReadMeasured: true,
      claudeCodeSandboxNeedsSocat: false,
      unlinkDenyOnFiles: true,
    });
    expect({
      rebuildsFileRuleFolders: linux.rebuildsFileRuleFolders,
      mountsOnlyExisting: linux.mountsOnlyExisting,
      narrowReadMeasured: linux.narrowReadMeasured,
      claudeCodeSandboxNeedsSocat: linux.claudeCodeSandboxNeedsSocat,
      unlinkDenyOnFiles: linux.unlinkDenyOnFiles,
    }).toEqual({
      rebuildsFileRuleFolders: true,
      mountsOnlyExisting: true,
      narrowReadMeasured: true,
      claudeCodeSandboxNeedsSocat: true,
      unlinkDenyOnFiles: false,
    });
  });

  it("T-1770 권한 상승·디스크 장치를 막는 방식은 커널마다 다르다", () => {
    expect([mac.privilegeRaise, mac.diskNodeWrite]).toEqual(["exec-refused", "write-refused"]);
    expect([linux.privilegeRaise, linux.diskNodeWrite]).toEqual(["no-new-privileges", "node-absent"]);
  });

  it("KC-5 옛 공개 이름은 선언에서 나온 값과 같다", () => {
    for (const backend of ALL_BACKENDS) {
      const caps = KERNEL_CAPABILITIES[backend];
      expect(BACKEND_APPROVAL_LIMITS[backend]).toEqual({
        rebuildsFileRuleFolders: caps.rebuildsFileRuleFolders,
        mountsOnlyExisting: caps.mountsOnlyExisting,
      });
      expect(NARROW_READ_MEASURED.has(backend)).toBe(caps.narrowReadMeasured);
    }
  });

  it("KC-6 선언과 커널 목록에 모든 커널이 빠짐없이 있다", () => {
    expect(Object.keys(KERNEL_CAPABILITIES).sort()).toEqual([...ALL_BACKENDS].sort());
    expect(SANDBOX_BACKENDS).toEqual(ALL_BACKENDS);
  });
});
