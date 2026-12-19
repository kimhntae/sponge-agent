/**
 * 테스트 전용 classic-BPF 해석기 — seccomp 필터 바이트의 **의미**를 커널 없이 판정한다.
 *
 * 지원하는 명령은 필터가 쓰는 것뿐이다(LD|W|ABS, JEQ|K, JGE|K, RET|K). 모르는 명령이나 범위 밖 점프는
 * 던진다 — 해석기가 조용히 ALLOW 를 내면 테스트가 거짓말을 한다.
 */
export type SeccompData = {
  nr: number;
  arch: number;
  args?: number[];
};

const MAX_INSNS = 4096;

export function runSeccomp(program: Buffer, data: SeccompData): number {
  if (program.length % 8 !== 0) throw new Error("program length is not a multiple of 8");
  const count = program.length / 8;
  if (count === 0 || count > MAX_INSNS) throw new Error(`bad program length ${count}`);
  const word = (offset: number): number => {
    if (offset === 0) return data.nr >>> 0;
    if (offset === 4) return data.arch >>> 0;
    if (offset >= 16 && offset < 64 && offset % 8 === 0) return (data.args?.[(offset - 16) / 8] ?? 0) >>> 0;
    if (offset >= 16 && offset < 64 && offset % 8 === 4) return 0; // high halves
    throw new Error(`unsupported load offset ${offset}`);
  };
  let acc = 0;
  let pc = 0;
  for (let steps = 0; steps < MAX_INSNS; steps++) {
    if (pc < 0 || pc >= count) throw new Error(`pc ${pc} out of range`);
    const at = pc * 8;
    const code = program.readUInt16LE(at);
    const jt = program.readUInt8(at + 2);
    const jf = program.readUInt8(at + 3);
    const k = program.readUInt32LE(at + 4);
    switch (code) {
      case 0x20:
        acc = word(k);
        pc += 1;
        break;
      case 0x15:
        pc += 1 + (acc === k ? jt : jf);
        break;
      case 0x35:
        pc += 1 + (acc >= k ? jt : jf);
        break;
      case 0x06:
        return k;
      default:
        throw new Error(`unsupported opcode 0x${code.toString(16)}`);
    }
  }
  throw new Error("program did not return");
}

/** Every jump target of the program stays inside it (no fall-off). */
export function jumpsInRange(program: Buffer): boolean {
  const count = program.length / 8;
  for (let pc = 0; pc < count; pc++) {
    const code = program.readUInt16LE(pc * 8);
    if (code === 0x15 || code === 0x35) {
      const jt = program.readUInt8(pc * 8 + 2);
      const jf = program.readUInt8(pc * 8 + 3);
      if (pc + 1 + jt >= count || pc + 1 + jf >= count) return false;
    }
  }
  return true;
}

export const SECCOMP_RET_ALLOW = 0x7fff0000;
export const SECCOMP_RET_ACTION_MASK = 0xffff0000;
export const SECCOMP_RET_ERRNO = 0x00050000;
export const AUDIT_ARCH_X86_64 = 0xc000003e;
export const AUDIT_ARCH_I386 = 0x40000003;
export const AUDIT_ARCH_AARCH64 = 0xc00000b7;
export const AUDIT_ARCH_ARM = 0x40000028;
