/**
 * core/security/sandbox-wrap.ts
 *
 * Rewrites spawn arguments into the `sandbox-exec` wrapper form. A pure function that does not execute.
 *
 * The profile is passed as an inline `-p` string rather than a file. Creating, cleaning up, and managing
 * temp files and the leak paths they bring all disappear. Above all, **the whole argv assembly becomes
 * a pure function that can be unit-tested without spawning**. The profile string is visible in `ps`,
 * but its content is a list of paths, not a secret.
 *
 * ⚠️ `wrapShellSpawn` takes **`KernelSandbox`**, not `SandboxSpec`. The path-decision boundary is computed
 * on every platform, but `sandbox-exec` exists only on macOS. Reading it as "the boundary value alone
 * is enough to wrap" would spawn a binary that does not exist on Linux (type split, 2026-09-18).
 */
import type { KernelSandbox } from "../../contracts/security/sandbox.js";
import { buildSeatbeltProfile } from "./sandbox-profile.js";

export const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

/**
 * Wrapping for starting a long-running shell.
 *
 * `PersistentShell` starts `/bin/bash -l` and then feeds commands **through stdin** to keep cwd, env,
 * and shell functions across commands. So `-c` must not be added — adding it makes the shell run a single
 * command and exit, breaking state persistence.
 */
export function wrapShellSpawn(
  kernel: KernelSandbox,
  shell: string,
  shellArgs: readonly string[],
): string[] {
  return [SANDBOX_EXEC_PATH, "-p", buildSeatbeltProfile(kernel.spec), shell, ...shellArgs];
}
