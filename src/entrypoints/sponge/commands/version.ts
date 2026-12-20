/**
 * entrypoints/sponge/commands/version.ts — `sponge --version` / `sponge -v`: one line, the build identity
 * (`platform/identity/build-identity`), exit code 0. A release prints the package version; a checkout prints the
 * version with the commit it runs. It starts no Gateway, reads no config and creates no data folder — the identity
 * is read from the package root only, so the display language is not settled for it either.
 */

export interface VersionCommandDeps {
  /** This build's identity; undefined when git could not tell for a checkout. */
  readonly readIdentity: () => Promise<string | undefined>;
  /** The package version, printed when the identity is unknown so the line is never empty. */
  readonly packageVersion: string;
  readonly stdout: (text: string) => void;
}

/** Whether the first CLI argument asks for the version. */
export function isVersionFlag(arg: string | undefined): boolean {
  return arg === "--version" || arg === "-v";
}

export async function runVersionCommand(deps: VersionCommandDeps): Promise<number> {
  const identity = await deps.readIdentity();
  deps.stdout(`${identity ?? deps.packageVersion}\n`);
  return 0;
}
