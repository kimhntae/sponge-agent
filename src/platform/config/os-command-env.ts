/**
 * platform/config/os-command-env.ts
 *
 * The environment of an OS command sponge runs for itself (`ps`, `defaults`, `mkfifo`, `git`, the bwrap probe, slirp4netns):
 * only the variables its call names. The whole environment would hand it sponge's keys and every token the user's shell exports,
 * and nothing would show what the command needs (T-2315).
 *
 * Chrome is not started with this: what it needs differs per desktop and cannot be listed, so it gets `childProcessEnv`
 * (`env.ts`), which only takes sponge's own names away.
 *
 * This file imports nothing, so that any module may use it (`env.ts` already reaches `identity/build-identity.ts`).
 */
export function osCommandEnv(names: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
