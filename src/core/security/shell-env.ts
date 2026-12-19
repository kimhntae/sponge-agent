/**
 * core/security/shell-env.ts
 *
 * The shell environment of a session with narrowed reads (`SandboxSpec.narrowRead`) — pure, no IO.
 *
 * Everywhere else the shell gets this process's environment minus sponge's own secrets (`childProcessEnv`). That
 * is a deny-list by name, and a token sponge does not know (`GITHUB_TOKEN`, an agent's messaging token, a cloud
 * key) reaches the shell. A narrowed session reads outside text unattended, so its shell gets an **allowlist**
 * instead — the same reason its reads are an allowlist and not a longer list of secret folders (run T-1162 D6).
 *
 * Kept: what a shell and the tools in `TOOL_READ_RELATIVE_PATHS` need to run (locale, terminal, temp folder, the
 * tool managers' own variables), and the names the session's enabled skills declare with `requires.env` — a
 * skill the owner installed asks for its key by name, as it does today. Values are passed through unchanged.
 */

/** Variables a narrowed shell keeps, besides `LC_*` and the skills' declared names. */
export const NARROW_SHELL_ENV_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TERM",
  "TMPDIR",
  "TZ",
  "NVM_DIR",
  "NVM_BIN",
  "PYENV_ROOT",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "VOLTA_HOME",
  "BUN_INSTALL",
  "PNPM_HOME",
  "COREPACK_HOME",
  "GOPATH",
];

const KEPT = new Set(NARROW_SHELL_ENV_NAMES);

/**
 * `env` cut to the allowlist plus `keep` (the enabled skills' `requires.env`). The caller removes sponge's secrets
 * first (`childProcessEnv(keep)`), so a skill's declared key is the only secret that can remain — by its name.
 */
export function narrowShellEnv(env: NodeJS.ProcessEnv, keep: ReadonlySet<string>): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (KEPT.has(name) || name.startsWith("LC_") || keep.has(name)) result[name] = value;
  }
  return result;
}
