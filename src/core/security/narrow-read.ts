/**
 * core/security/narrow-read.ts
 *
 * What the `narrowRead` axis of `SandboxSpec` means for the kernel consumers — pure functions, no IO.
 * The Seatbelt profile, the bubblewrap plan and the Claude Code settings all read these, so the three never
 * disagree about which paths a narrowed session reopens.
 *
 * Precedence, strongest first: a seal (`denyReadPaths`) > a path sponge reopens (`allowReadPaths`) > the narrowed
 * holes (`narrowReadHoles`) and roots (`narrowRead.denyRoots`) between themselves by depth, the deeper one winning
 * (a hole wider than a root does not reopen the root) > the default allow. The resolver keeps holes out of seals,
 * so the depth order that `isReadDenied` and the bubblewrap mounts use gives the same answer as the Seatbelt
 * profile, which places the narrowed block before the seal block.
 */
import path from "node:path";
import { isWithin } from "./path-boundary.js";
import type { SandboxSpec } from "../../contracts/security/sandbox.js";

type NarrowInput = Pick<SandboxSpec, "narrowRead" | "writePaths">;

/**
 * Paths reopened inside the narrowed roots: `allowRoots`, plus every write root that lies inside a narrowed root
 * (a write root lets reads through, spec PM-09 — the persistent shell adds its own temp folder after the resolver
 * ran, so it is derived here, not listed there). Empty when the axis is off. Order is stable: allow roots first.
 */
export function narrowReadHoles(spec: NarrowInput): string[] {
  if (spec.narrowRead === null) return [];
  const { denyRoots, allowRoots } = spec.narrowRead;
  const insideNarrowed = spec.writePaths.filter((root) => denyRoots.some((denied) => isWithin(root, denied)));
  return [...new Set([...allowRoots, ...insideNarrowed])];
}

/**
 * Folders whose `stat` a narrowed session needs: every ancestor of a reopened path, from its parent up to and
 * including the narrowed root that holds it. Measured (run T-1162, macOS): without them `npm`, `pnpm`, `git` and
 * `python -m venv` fail on `lstat` of a parent. Only the folder itself — no listing, no contents.
 *
 * An ancestor at or under a seal is left out. A `file-read-metadata` allow beats a `file-read*` deny in Seatbelt
 * whatever their order (measured, run T-1162), so it must never be emitted inside a seal; the sealed data root's
 * own `stat` stays with the profile's existing rule for sealed roots holding a write root.
 */
export function narrowReadAncestors(
  spec: Pick<SandboxSpec, "narrowRead" | "writePaths" | "allowReadPaths" | "denyReadPaths">,
): string[] {
  if (spec.narrowRead === null) return [];
  const { denyRoots } = spec.narrowRead;
  const reopened = [...narrowReadHoles(spec), ...spec.allowReadPaths];
  const sealed = (p: string): boolean => spec.denyReadPaths.some((seal) => isWithin(p, seal));
  const found = new Set<string>();
  for (const target of reopened) {
    const root = denyRoots.find((denied) => target !== denied && isWithin(target, denied));
    if (root === undefined) continue;
    for (let p = path.posix.dirname(target); isWithin(p, root); p = path.posix.dirname(p)) {
      if (!sealed(p)) found.add(p);
      if (p === root) break;
    }
  }
  return [...found].sort();
}

/**
 * The read rules a consumer that orders by depth alone should use (bubblewrap mounts, Claude Code's
 * "narrower wins" filesystem settings): the seals plus the narrowed roots denied, the sponge reopenings plus the
 * narrowed holes allowed. With the axis off it is exactly `denyReadPaths` / `allowReadPaths`.
 */
export function kernelReadRules(
  spec: Pick<SandboxSpec, "narrowRead" | "writePaths" | "allowReadPaths" | "denyReadPaths">,
): { readonly denyReadPaths: readonly string[]; readonly allowReadPaths: readonly string[] } {
  if (spec.narrowRead === null) return { denyReadPaths: spec.denyReadPaths, allowReadPaths: spec.allowReadPaths };
  return {
    denyReadPaths: [...new Set([...spec.denyReadPaths, ...spec.narrowRead.denyRoots])],
    allowReadPaths: [...new Set([...spec.allowReadPaths, ...narrowReadHoles(spec)])],
  };
}
