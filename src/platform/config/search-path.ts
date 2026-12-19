/**
 * platform/config/search-path.ts
 *
 * This process's `PATH`, read at each call. A child started without its own `env` inherits it, so it is the path to
 * look a command up on (`platform/process/resolve-command.ts`).
 */
export function processSearchPath(): string | undefined {
  return process.env["PATH"];
}
