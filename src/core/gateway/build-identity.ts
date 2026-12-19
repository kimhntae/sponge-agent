/**
 * core/gateway/build-identity.ts
 *
 * The build identity: the value that says which code a sponge process runs, so the CLI can tell whether the
 * running Gateway is the same build as itself. The protocol number cannot answer that — it only changes on a
 * breaking wire change, while most code changes leave it alone (T-1734).
 *
 * A release has no source revision, and its code never changes between releases, so its identity is the package
 * version. A checkout runs its source directly, so the package version stays while the code moves: its identity
 * adds the last commit that changed the runtime files and, when they differ from what is committed, a fingerprint
 * of those edits. Commits that leave the runtime files alone do not make another build. The same working tree always
 * yields the same value, so a Gateway started right after a replacement reads as the same build.
 *
 * Reading git and files is IO and lives in `platform/identity/build-identity.ts`; this file only shapes and compares.
 */

export interface BuildIdentityParts {
  /** The package version (`SPONGE_VERSION`). */
  readonly version: string;
  /** Abbreviated last commit that changed a checkout's runtime files; absent for a release. */
  readonly commit?: string;
  /** Abbreviated fingerprint of the uncommitted runtime edits; absent when the runtime files match the commit. */
  readonly fingerprint?: string;
}

/** `<version>`, `<version>+<commit>`, or `<version>+<commit>.<fingerprint>`. Opaque to readers other than `isSameBuild`. */
export function formatBuildIdentity(parts: BuildIdentityParts): string {
  if (parts.commit === undefined) return parts.version;
  const base = `${parts.version}+${parts.commit}`;
  return parts.fingerprint === undefined ? base : `${base}.${parts.fingerprint}`;
}

/**
 * Whether the Gateway runs the same build as this CLI.
 *
 * When either side does not know its identity (this CLI, or a Gateway that could not read its own and sent none),
 * no comparison is possible, so only the protocol number decides. Calling it "another build" would never converge:
 * the replacement reads its identity the same way and is judged by the same unknown value (T-1891 — a service
 * Gateway whose checkout's `.git` points into a folder the OS keeps from it). A Gateway from before the field also
 * sends none, but it speaks an older protocol number and is refused by that first.
 */
export function isSameBuild(local: string | undefined, remote: string | undefined): boolean {
  if (local === undefined || remote === undefined) return true;
  return local === remote;
}
