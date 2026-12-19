/**
 * core/security/holder-pins.ts
 *
 * The folders the kernel must pin in place because they **hold** a path that stays closed. Pure function.
 *
 * A write rule covers the closed path and what is below it, not the folders above: renaming `~/work/app` moved the
 * bundled skills in `~/work/app/skills` to a name no rule covers, and a prepared folder took their place — two `mv`
 * commands, in a shell whose user had approved `~/work`, or in any bypass shell without a question (measured on macOS
 * 2026-12-15, T-2065, spec PM-14·PM-21·PM-22). A sealed path below a renamed folder was read the same way (T-1109).
 * Pinning the **entry** of each folder above closes that; what is inside such a folder stays as writable as before.
 *
 * Derived from the lists the spec already has, not an axis of its own: a "once" approval rewrites
 * `SandboxSpec.denyUnlinkPaths` (`extendKernelForOnce`), and an approval must never lift these pins. Both kernel
 * translators (`sandbox-profile.ts`, `bwrap-plan.ts`) read this one answer.
 *
 * | Held path | Pinned |
 * |---|---|
 * | `denyWritePaths` (guide, bundled skills, sponge's own files) | in every session: the folders above it the shell can write — inside a write root, or anywhere outside the seals under bypass |
 * | `denyReadPaths` | under bypass only; otherwise no grant reaches a folder that holds a seal (`isWriteRootAllowed`) |
 * | `broadWrite.denyWrite` (persistence) | under bypass, unless an approved write path covers the folder: moving it only needs asking, so an approval must let it through (spec PM-07) |
 *
 * Location-free persistence segments (`.git/hooks`) are not here: which folders hold one cannot be told without IO.
 */
import path from "node:path";
import { isWithin } from "./path-boundary.js";
import type { SandboxSpec } from "../../contracts/security/sandbox.js";

type PinSpec = Pick<
  SandboxSpec,
  "writePaths" | "denyWritePaths" | "denyReadPaths" | "denyUnlinkPaths" | "denyUnlinkRoots" | "broadWrite"
>;

/** Sorted, without the folders `denyUnlinkPaths` and `denyUnlinkRoots` (a root or its direct child) already pin. */
export function foldersToPin(spec: PinSpec): string[] {
  const inWriteRoot = (folder: string): boolean => spec.writePaths.some((root) => isWithin(folder, root));
  const bypass = spec.broadWrite !== null;
  // A folder the shell cannot write needs no pin: outside every write root, or sealed itself under bypass.
  const writable = (folder: string): boolean =>
    inWriteRoot(folder) || (bypass && !spec.denyReadPaths.some((sealed) => isWithin(folder, sealed)));
  const found = new Set<string>([
    ...foldersAbove(spec.denyWritePaths).filter(writable),
    ...(bypass ? foldersAbove(spec.denyReadPaths).filter(writable) : []),
    ...foldersAbove(spec.broadWrite?.denyWrite ?? []).filter((folder) => !inWriteRoot(folder)),
  ]);
  const pinnedAlready = (folder: string): boolean =>
    spec.denyUnlinkPaths.includes(folder) ||
    spec.denyUnlinkRoots.some((root) => folder === root || path.posix.dirname(folder) === root);
  return [...found].filter((folder) => !pinnedAlready(folder)).sort();
}

/** Every folder above each path, the filesystem root left out. */
function foldersAbove(paths: readonly string[]): string[] {
  const found: string[] = [];
  for (const held of paths) {
    for (let p = path.posix.dirname(held); p !== path.posix.dirname(p); p = path.posix.dirname(p)) found.push(p);
  }
  return found;
}
