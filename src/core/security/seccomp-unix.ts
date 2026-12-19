/**
 * core/security/seccomp-unix.ts
 *
 * Classic-BPF seccomp program that refuses to create unix-domain sockets. Pure: returns the raw
 * `struct sock_filter[]` bytes that bubblewrap loads through `--seccomp <fd>`.
 *
 * ## Why it exists
 *
 * A shell whose session must not reach the outside (`SandboxSpec.denyOutboundNetwork`, spec PM-25) gets
 * its own empty network namespace on Linux. That closes IP and abstract unix sockets, but **path** unix
 * sockets stay reachable through the filesystem: an ssh agent (`SSH_AUTH_SOCK`), docker, the systemd user
 * manager. Their locations differ per user, so hiding them one by one fails open. Seatbelt closes the same
 * exit with one generic rule (unix-socket connect), so this filter does it generically too: `socket()` and
 * `socketpair()` with `AF_UNIX` fail with `EPERM`. Everything else is allowed.
 *
 * ## Shape
 *
 * 1. Wrong audit arch (32-bit compat on x86_64, arm32 on aarch64) → `EPERM` for every call: the syscall
 *    numbers below are only true for the native ABI, so an unchecked compat call would bypass them.
 * 2. x86_64 only: the x32 ABI (`nr | 0x40000000`) → `EPERM`, for the same reason.
 * 3. `socket`/`socketpair` whose first argument's low 32 bits are `AF_UNIX` → `EPERM`.
 * 4. Anything else → allow.
 *
 * Only x86_64 and aarch64 are supported. Any other architecture returns `null`; the caller must then refuse
 * the session rather than run it without the filter (`bwrap-plan.ts`).
 */

const SECCOMP_RET_ALLOW = 0x7fff0000;
const SECCOMP_RET_ERRNO = 0x00050000;
const EPERM = 1;
const AF_UNIX = 1;
const X32_SYSCALL_BIT = 0x40000000;

/** Offsets inside `struct seccomp_data`: `int nr; __u32 arch; __u64 ip; __u64 args[6];` (little-endian). */
const OFFSET_NR = 0;
const OFFSET_ARCH = 4;
const OFFSET_ARG0_LOW = 16;

const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_JMP_JGE_K = 0x35;
const BPF_RET_K = 0x06;

/** Per-architecture facts. Values from the kernel's `audit.h` and each ABI's `unistd.h`. */
const ARCHES = {
  x64: { auditArch: 0xc000003e, socket: 41, socketpair: 53, hasX32: true },
  arm64: { auditArch: 0xc00000b7, socket: 198, socketpair: 199, hasX32: false },
} as const;

export type SeccompArch = keyof typeof ARCHES;

export function isSeccompArchSupported(arch: string): arch is SeccompArch {
  return Object.hasOwn(ARCHES, arch);
}

type Insn =
  | { readonly op: "ld"; readonly offset: number }
  | { readonly op: "jeq" | "jge"; readonly k: number; readonly then: string; readonly else?: string }
  | { readonly op: "ret"; readonly value: number }
  | { readonly op: "label"; readonly name: string };

/**
 * Builds the filter for `arch` (`process.arch` spelling). `null` when the architecture is not supported.
 */
export function buildUnixSocketDenyFilter(arch: string): Buffer | null {
  if (!isSeccompArchSupported(arch)) return null;
  const a = ARCHES[arch];
  const program: Insn[] = [
    { op: "ld", offset: OFFSET_ARCH },
    { op: "jeq", k: a.auditArch, then: "native", else: "deny" },
    { op: "label", name: "native" },
    { op: "ld", offset: OFFSET_NR },
    ...(a.hasX32 ? [{ op: "jge", k: X32_SYSCALL_BIT, then: "deny" } as const] : []),
    { op: "jeq", k: a.socket, then: "check-domain" },
    { op: "jeq", k: a.socketpair, then: "check-domain" },
    { op: "ret", value: SECCOMP_RET_ALLOW },
    { op: "label", name: "check-domain" },
    { op: "ld", offset: OFFSET_ARG0_LOW },
    { op: "jeq", k: AF_UNIX, then: "deny" },
    { op: "ret", value: SECCOMP_RET_ALLOW },
    { op: "label", name: "deny" },
    { op: "ret", value: SECCOMP_RET_ERRNO | EPERM },
  ];
  return assemble(program);
}

/**
 * Resolves labels to relative jump offsets and encodes each instruction as `{u16 code, u8 jt, u8 jf, u32 k}`.
 * A conditional jump without `else` falls through to the next instruction.
 */
function assemble(program: readonly Insn[]): Buffer {
  const labels = new Map<string, number>();
  let index = 0;
  for (const insn of program) {
    if (insn.op === "label") labels.set(insn.name, index);
    else index += 1;
  }
  const out = Buffer.alloc(index * 8);
  let pc = 0;
  const offsetTo = (label: string): number => {
    const target = labels.get(label);
    if (target === undefined) throw new Error(`seccomp: unknown label ${label}`);
    const delta = target - pc - 1;
    if (delta < 0 || delta > 255) throw new Error(`seccomp: jump to ${label} out of range`);
    return delta;
  };
  for (const insn of program) {
    if (insn.op === "label") continue;
    const at = pc * 8;
    switch (insn.op) {
      case "ld":
        out.writeUInt16LE(BPF_LD_W_ABS, at);
        out.writeUInt32LE(insn.offset, at + 4);
        break;
      case "jeq":
      case "jge":
        out.writeUInt16LE(insn.op === "jeq" ? BPF_JMP_JEQ_K : BPF_JMP_JGE_K, at);
        out.writeUInt8(offsetTo(insn.then), at + 2);
        out.writeUInt8(insn.else === undefined ? 0 : offsetTo(insn.else), at + 3);
        out.writeUInt32LE(insn.k >>> 0, at + 4);
        break;
      case "ret":
        out.writeUInt16LE(BPF_RET_K, at);
        out.writeUInt32LE(insn.value >>> 0, at + 4);
        break;
      default: {
        const unreachable: never = insn;
        throw new Error(`seccomp: unknown instruction ${String(unreachable)}`);
      }
    }
    pc += 1;
  }
  return out;
}
