/**
 * platform/process/ts-launch.ts
 *
 * How sponge starts one of its own TypeScript entry points in a new Node process: the session Gateway and the CLI
 * screen. The arguments and the environment come together, so a caller cannot take one and forget the other.
 *
 * These processes run outside the kernel sandbox, so what they load must not depend on a folder the agent can write
 * (spec PM-35). The loader (tsx) trusts two such places by default, and each has a variable that closes it:
 *
 * - `TSX_TSCONFIG_PATH`: without it, tsx resolves imports by the `paths` of the first `tsconfig.json` it finds from the
 *   working folder upwards. It is set to sponge's own file.
 * - `TSX_DISABLE_CACHE`: without it, tsx runs transformed code from the shared temporary folder unchecked. Start-up is
 *   slower without the cache (about two seconds more for the Gateway on a busy machine), which was accepted.
 *
 * tsx reads both while it loads, before any code of ours runs, so only the side that starts the process can set them.
 * They replace whatever the caller's environment holds: a value inherited from a shell, or from a parent that was
 * itself started this way, is never relied on.
 *
 * The pinned values stay in the process's own environment. `childProcessEnv` (`platform/config/env.ts`) drops them for
 * the processes the agent drives, or the user's own `tsx` would silently read sponge's settings there.
 *
 * A Gateway started by the OS service is not started here: its definition runs `bin/sponge.js gateway run`
 * (`core/daemon/service-definition.ts`).
 *
 * `bin/sponge.js` cannot import TypeScript and writes the same arguments and values once more;
 * `test/tooling/page-extractor-launch.test.ts` starts it and compares. The page extractor's child
 * (`adapters/tools/web/page-extractor.ts`) sets the same two values as its whole environment.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { packageRootOf } from "../identity/build-identity.js";

/** The variables `tsLaunch` sets. */
export const LOADER_PIN_ENV_NAMES = ["TSX_TSCONFIG_PATH", "TSX_DISABLE_CACHE"] as const;

export interface TsLaunch {
  /** Arguments for the Node binary. */
  readonly args: string[];
  /** A copy of the given environment with the loader pinned. */
  readonly env: Record<string, string | undefined>;
}

export function tsLaunch(entry: string, env: Readonly<Record<string, string | undefined>>): TsLaunch {
  const pins: Record<(typeof LOADER_PIN_ENV_NAMES)[number], string> = {
    TSX_TSCONFIG_PATH: path.join(packageRootOf(), "tsconfig.json"),
    TSX_DISABLE_CACHE: "1",
  };
  // A URL, not a path: Node reads `--import` as a specifier, where `#`, `?` and `%` in a folder name mean something else.
  const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  return { args: ["--import", loader, entry], env: { ...env, ...pins } };
}
