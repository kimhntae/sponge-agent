/**
 * 실커널 테스트가 "이 기계에서 쓸 수 있는 백엔드"를 고르는 한 곳 (design D10).
 *
 * 판정은 **제품의 감지 함수**(`detectSandboxAvailability`)로 한다 — 테스트가 제품과 다른 기준으로 skip 하면,
 * 제품은 bash 를 여는데 테스트는 안 도는 기계가 생긴다.
 *
 * `SPONGE_REQUIRE_KERNEL_SANDBOX=1` 이면 쓸 수 있는 백엔드가 없을 때 skip 이 아니라 **실패**한다 — CI 설정이
 * 틀려 실커널 테스트가 통째로 skip 된 채 초록이 되는 것을 막는다.
 */
import { describe, it } from "vitest";
import { networkInterfaces } from "node:os";
import { detectSandboxAvailability } from "../../src/platform/sandbox/availability.js";
import type { KernelSandbox, SandboxAvailability, SandboxBackend, SandboxSpec } from "../../src/contracts/security/sandbox.js";

let cached: SandboxAvailability | undefined;

export function machineSandbox(): SandboxAvailability {
  cached ??= detectSandboxAvailability({ searchPath: process.env["PATH"] });
  return cached;
}

export const kernelRequired = process.env["SPONGE_REQUIRE_KERNEL_SANDBOX"] === "1";

/** 이 기계의 백엔드, 없으면 undefined. */
export function machineBackend(): SandboxBackend | undefined {
  const a = machineSandbox();
  return a.kind === "available" ? a.backend : undefined;
}

/** 이 기계의 백엔드로 커널 값을 만든다. 백엔드가 없으면 던진다 — `describeKernel` 안에서만 부른다. */
export function machineKernel(spec: SandboxSpec): KernelSandbox {
  const a = machineSandbox();
  if (a.kind !== "available") throw new Error(`no kernel sandbox on this machine: ${a.reason}`);
  const { kind: _kind, ...backend } = a;
  return { ...backend, spec };
}

/**
 * 실커널 describe. 백엔드가 있으면 돌고, 없으면 skip — 단 `SPONGE_REQUIRE_KERNEL_SANDBOX=1` 이면
 * 사유를 담아 실패한다. `only` 로 특정 백엔드에서만 돌게 할 수 있다(그 밖의 백엔드에서는 조용히 skip).
 */
export function describeKernel(
  name: string,
  fn: () => void,
  opts: { only?: SandboxBackend } = {},
): void {
  const backend = machineBackend();
  if (backend === undefined) {
    if (kernelRequired) {
      describe(name, () => {
        it("SPONGE_REQUIRE_KERNEL_SANDBOX=1 인데 쓸 수 있는 커널 샌드박스가 없다", () => {
          const a = machineSandbox();
          throw new Error(a.kind === "unavailable" ? a.reason : "unknown");
        });
      });
    } else {
      describe.skip(name, fn);
    }
    return;
  }
  if (opts.only !== undefined && opts.only !== backend) {
    describe.skip(name, fn);
    return;
  }
  describe(`${name} [${backend}]`, fn);
}

/**
 * 커널이 경계 밖 접근을 막았을 때 셸 오류의 모양 — 백엔드마다 다르다. Seatbelt 는 경로 규칙으로 막아
 * `Operation not permitted`. bubblewrap 은 마운트로 막아, 읽기 전용 자리에 쓰면 `Read-only file system`,
 * 봉인·재구성 폴더 안에서 보이지 않는 이름이면 `No such file or directory`, 통과만 되는 폴더를 나열하면
 * `Permission denied`. 어느 쪽이든 내용이 새지 않았다는 단언과 함께 쓴다.
 */
export function kernelRefusal(): RegExp {
  return machineBackend() === "linux-bwrap"
    ? /Read-only file system|No such file or directory|Permission denied/
    : /Operation not permitted/;
}

/**
 * 호스트의 loopback 이 아닌 IPv4 주소 — 네트워크 판정 픽스처(F3). 실제 인터넷 없이 "밖에는 닿고
 * 게이트웨이 loopback 에는 안 닿는다"를 판정한다. 없으면 던진다(조용한 skip 금지, K-NET-0).
 */
export function hostNonLoopbackIPv4(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const addr of list ?? []) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  throw new Error("K-NET-0: no non-loopback IPv4 address on this machine — the network fixture cannot run");
}
