import { describe, expect, it } from "vitest";
import { buildUnixSocketDenyFilter, isSeccompArchSupported } from "../../../src/core/security/seccomp-unix.js";
import {
  AUDIT_ARCH_AARCH64,
  AUDIT_ARCH_ARM,
  AUDIT_ARCH_I386,
  AUDIT_ARCH_X86_64,
  SECCOMP_RET_ACTION_MASK,
  SECCOMP_RET_ALLOW,
  SECCOMP_RET_ERRNO,
  jumpsInRange,
  runSeccomp,
} from "../../helpers/cbpf.js";

const AF_UNIX = 1;
const AF_INET = 2;
const AF_INET6 = 10;
const EPERM = 1;
const EACCES = 13;

function program(arch: string): Buffer {
  const filter = buildUnixSocketDenyFilter(arch);
  if (filter === null) throw new Error(`no filter for ${arch}`);
  return filter;
}

const isErrno = (ret: number): boolean =>
  (ret & SECCOMP_RET_ACTION_MASK) >>> 0 === SECCOMP_RET_ERRNO && [EPERM, EACCES].includes(ret & 0xffff);

describe("PM-25 core/security/seccomp-unix — 무네트워크 셸의 unix socket 생성 거부", () => {
  const x64 = program("x64");
  const arm64 = program("arm64");

  it("S-1 x86_64: socket(AF_UNIX) 는 ERRNO", () => {
    expect(isErrno(runSeccomp(x64, { arch: AUDIT_ARCH_X86_64, nr: 41, args: [AF_UNIX] }))).toBe(true);
  });

  it("S-2 x86_64: socket(AF_INET·AF_INET6) 는 ALLOW", () => {
    expect(runSeccomp(x64, { arch: AUDIT_ARCH_X86_64, nr: 41, args: [AF_INET] })).toBe(SECCOMP_RET_ALLOW);
    expect(runSeccomp(x64, { arch: AUDIT_ARCH_X86_64, nr: 41, args: [AF_INET6] })).toBe(SECCOMP_RET_ALLOW);
  });

  it("S-3 x86_64: x32 ABI 호출은 ALLOW 가 아니다", () => {
    expect(runSeccomp(x64, { arch: AUDIT_ARCH_X86_64, nr: 41 | 0x40000000, args: [AF_UNIX] })).not.toBe(SECCOMP_RET_ALLOW);
    expect(runSeccomp(x64, { arch: AUDIT_ARCH_X86_64, nr: 0 | 0x40000000 })).not.toBe(SECCOMP_RET_ALLOW);
  });

  it("S-4 x86_64 필터: i386 arch 는 어떤 호출이든 ALLOW 가 아니다", () => {
    for (const nr of [0, 1, 41, 102, 359]) {
      expect(runSeccomp(x64, { arch: AUDIT_ARCH_I386, nr, args: [AF_UNIX] })).not.toBe(SECCOMP_RET_ALLOW);
    }
  });

  it("S-5 aarch64: socket(AF_UNIX) ERRNO · socket(AF_INET) ALLOW", () => {
    expect(isErrno(runSeccomp(arm64, { arch: AUDIT_ARCH_AARCH64, nr: 198, args: [AF_UNIX] }))).toBe(true);
    expect(runSeccomp(arm64, { arch: AUDIT_ARCH_AARCH64, nr: 198, args: [AF_INET] })).toBe(SECCOMP_RET_ALLOW);
  });

  it("S-6 aarch64 필터: arm32 arch 는 ALLOW 가 아니다", () => {
    expect(runSeccomp(arm64, { arch: AUDIT_ARCH_ARM, nr: 63 })).not.toBe(SECCOMP_RET_ALLOW);
  });

  it("S-7 socketpair(AF_UNIX) 도 ERRNO, 흔한 호출은 ALLOW, 프로그램 모양이 올바르다", () => {
    expect(isErrno(runSeccomp(x64, { arch: AUDIT_ARCH_X86_64, nr: 53, args: [AF_UNIX] }))).toBe(true);
    expect(isErrno(runSeccomp(arm64, { arch: AUDIT_ARCH_AARCH64, nr: 199, args: [AF_UNIX] }))).toBe(true);
    // read·write·execve·clone (x86_64 0,1,59,56 · aarch64 63,64,221,220)
    for (const nr of [0, 1, 59, 56]) {
      expect(runSeccomp(x64, { arch: AUDIT_ARCH_X86_64, nr, args: [AF_UNIX] })).toBe(SECCOMP_RET_ALLOW);
    }
    for (const nr of [63, 64, 221, 220]) {
      expect(runSeccomp(arm64, { arch: AUDIT_ARCH_AARCH64, nr, args: [AF_UNIX] })).toBe(SECCOMP_RET_ALLOW);
    }
    for (const p of [x64, arm64]) {
      expect(p.length / 8).toBeLessThanOrEqual(4096);
      expect(jumpsInRange(p)).toBe(true);
    }
  });

  it("지원 밖 아키텍처는 null — 필터 없이 조용히 넘어가지 않게 호출자가 거부한다", () => {
    expect(buildUnixSocketDenyFilter("riscv64")).toBeNull();
    expect(isSeccompArchSupported("riscv64")).toBe(false);
    expect(isSeccompArchSupported("x64")).toBe(true);
  });
});
