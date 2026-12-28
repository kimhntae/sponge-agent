/**
 * 커널 없는 기계에서도 셸 동작을 테스트하기 위한 가짜 커널 (T-547 D2).
 *
 * 셸·레지스트리는 이제 `KernelSandbox` 없이는 만들 수 없다(타입 필수). 경계 판정이 아니라 셸 자체의 동작
 * (마커·cwd·env·큐·수명주기)을 보는 테스트는 다음 둘을 같이 쓴다:
 *
 * - `fakeKernel()` — 모양만 갖춘 `KernelSandbox`. 실제 커널로 넘어가지 않는다.
 * - `passThroughSpawner()` — 커널을 무시하고 argv 를 그대로 띄우는 `spawnSandboxed` 대용. 매니저·셸의
 *   `spawnSandboxed` 옵션에 주입한다. 호출 기록(`calls`)을 남겨, 셸 하나당 몇 번·어떤 커널로 불렸는지 단언할 수 있다.
 *
 * 커널이 실제로 경로를 막는지 보는 테스트는 이것을 쓰지 않는다 — `kernel-backend.ts` 의 `machineKernel`·`describeKernel`.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { KernelSandbox, SandboxSpec } from "../../src/contracts/security/sandbox.js";
import type { SandboxSpawner } from "../../src/adapters/tools/bash/persistent-shell.js";
import { hasErrorCode } from "../../src/contracts/errors.js";
import { makeSandboxSpec } from "./sandbox-spec.js";

/** 실제 커널로 가지 않는 커널 값. 패스스루 spawner 와 함께만 쓴다. */
export function fakeKernel(spec: Partial<SandboxSpec> = {}): KernelSandbox {
  return { backend: "macos-seatbelt", spec: makeSandboxSpec(spec) };
}

export type SpawnerCall = {
  readonly kernel: KernelSandbox;
  readonly argv: readonly string[];
  readonly cwd: string;
};

export type PassThroughSpawner = SandboxSpawner & { readonly calls: SpawnerCall[] };

/** 이미 비었거나(ESRCH) 좀비만 남은(macOS 의 EPERM) 그룹은 그대로 둔다. */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!hasErrorCode(error, "ESRCH") && !hasErrorCode(error, "EPERM")) throw error;
  }
}

/** 커널을 무시하고 argv 를 그대로 띄우는 spawner. 받은 커널·argv·cwd 를 `calls` 에 기록한다. */
export function passThroughSpawner(): PassThroughSpawner {
  const calls: SpawnerCall[] = [];
  const spawner: SandboxSpawner = (kernel, argv, options) => {
    calls.push({ kernel, argv, cwd: options.cwd });
    const [program, ...args] = argv;
    const child = spawn(program, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.stdin, "pipe", "pipe"],
      ...(options.ownProcessGroup ? { detached: true } : {}),
    });
    return {
      ok: true,
      process: {
        started: Promise.resolve({ ok: true, child, output: { stdout: child.stdout, stderr: child.stderr } }),
        isStale: () => false,
        helperPids: () => [],
        endAll: async () => {
          child.kill("SIGKILL");
        },
        // 그룹을 끝내고 셸의 종료만 본다 — 테스트가 `sleep` 을 남기지 않을 만큼. 제품의 끝 확인은 실커널 테스트
        // (`shell-stop-kernel.test.ts`)가 본다.
        endAllAndConfirm: async () => {
          if (child.pid === undefined) return true;
          const ended = child.exitCode !== null || child.signalCode !== null;
          const exited = ended ? undefined : once(child, "exit");
          if (options.ownProcessGroup) killGroup(child.pid);
          else child.kill("SIGKILL");
          await exited;
          return true;
        },
      },
    };
  };
  return Object.assign(spawner, { calls });
}

/**
 * `PersistentShell` 옵션에 펼쳐 넣는 한 쌍 — 가짜 커널 + 패스스루 spawner. 커널 경계가 아니라 셸 동작을 보는
 * 테스트용(`new PersistentShell({ ...fakeShellSandbox(), workingDir })`).
 */
export function fakeShellSandbox(spec: Partial<SandboxSpec> = {}): {
  kernel: KernelSandbox;
  spawnSandboxed: PassThroughSpawner;
} {
  return { kernel: fakeKernel(spec), spawnSandboxed: passThroughSpawner() };
}
