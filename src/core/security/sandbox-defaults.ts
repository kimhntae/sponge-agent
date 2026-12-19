/**
 * core/security/sandbox-defaults.ts
 *
 * Default sandbox path lists: the read-deny list, the holes reopened inside the sealed data directory,
 * and the temporary zone roots.
 *
 * A pure function. It takes the home path as an argument instead of calling `os.homedir()` directly.
 * core does no IO, and injecting the home path keeps tests from depending on the real home directory.
 *
 * The reasons for the three categories:
 *  1. Credentials — if leaked, external systems are compromised.
 *  2. **The agent's own secrets** — paths where the agent reads its own OAuth tokens / API keys
 *     and leaks them. Easy to overlook, but in a personal assistant it is the closest target.
 *  3. **The whole sponge data directory (sealed)** — `config/` (settings, API keys, tool policies, hooks),
 *     `state/` (project settings, approval records, session list, conversation history, scheduled jobs),
 *     `logs/`, `run/`, and other projects' folders. Before project-fs-boundary D-A3 (2026-09-24), only
 *     settings and other projects were blocked, so **every project's conversation history could be read
 *     from any session**. The current project, the shared zone, and user skills are reopened by
 *     `buildDataDirReadHoles` via `allowReadPaths` (the narrower rule wins).
 *
 * Also here: `TEMP_ZONE_ROOT` and `buildTempZoneRoots`, the system temporary folders that sessions may
 * read and write without asking.
 */
import path from "node:path";
import { DEFAULT_DATA_DIR_NAME, dataLayout } from "../config/data-layout.js";
import { isWithin } from "./path-boundary.js";

/** Paths relative to the home directory. Credential stores. */
const CREDENTIAL_RELATIVE_PATHS: readonly string[] = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".netrc",
  ".config/gh",
  ".kube",
  ".docker",
  "Library/Keychains",
  // Inside a tool folder that narrowed reads reopen (`.cargo`): the crates.io token. The deeper deny wins.
  ".cargo/credentials",
  ".cargo/credentials.toml",
];

/**
 * The keychain daemon's mach services — a credential store reached without a path. `Library/Keychains` above seals the
 * files, but `security` asks the daemon, which runs outside the sandbox: measured (run T-1162), every shell listed
 * every login-keychain item through it. Denying these two names left the count at zero while curl, python and node
 * TLS, git and brew kept working. Spec PM-06 holds for access that hides the path, so every shell profile denies them,
 * the live owner's included (user decision 2026-11-09, T-1167); keychain-backed logins (`gh`, git
 * `credential-osxkeychain`) do not work inside the shell. Seatbelt only — bubblewrap has no such daemon.
 */
export const KEYCHAIN_MACH_SERVICES: readonly string[] = ["com.apple.SecurityServer", "com.apple.securityd"];

/**
 * Paths relative to the home directory that a session with narrowed reads may still read (`SandboxSpec.narrowRead`):
 * the folders user-level language and tool managers install into, and the global settings those tools read.
 *
 * Measured on macOS 2026-11-09 (run T-1162): `.nvm`, `Library/pnpm`, `.cache/node/corepack` (pnpm through corepack),
 * `.gitconfig` and `.config/git` (git exits on an unreadable global config). The rest follow the same layout — one
 * root holding the tool and its versions — and were not on the measuring machine. A credential file inside one of
 * them belongs in `CREDENTIAL_RELATIVE_PATHS` above. A folder missing here is opened per project by a read approval.
 * Measured on Linux bubblewrap 2026-11-22 (run T-1166): `.nvm`, `.cache/node/corepack`, `.gitconfig` and
 * `.config/git` hold the same way; Linux's pnpm home (`.local/share/pnpm`, the counterpart of `Library/pnpm`) is
 * not listed, so a pnpm installed there is not found in a narrowed shell.
 */
export const TOOL_READ_RELATIVE_PATHS: readonly string[] = [
  ".nvm",
  "Library/pnpm",
  ".cache/node/corepack",
  ".gitconfig",
  ".config/git",
  ".pyenv",
  ".rbenv",
  ".cargo",
  ".rustup",
  ".volta",
  ".fnm",
  ".bun",
  ".deno",
  ".asdf",
  ".local/bin",
  ".local/share/uv",
  "Library/Python",
];

/** `TOOL_READ_RELATIVE_PATHS` as absolute paths under `homeDir`. */
export function buildToolReadRoots(homeDir: string): string[] {
  return TOOL_READ_RELATIVE_PATHS.map((relative) => path.join(homeDir, relative));
}

/** macOS per-user temp folder: `/private/var/folders/<a>/<b>/T` (or its `/var` spelling). */
const PER_USER_TEMP = /^((?:\/private)?\/var\/folders\/[^/]+\/[^/]+)\/T$/;

/**
 * The per-user folder holding a macOS `$TMPDIR` (`/private/var/folders/<a>/<b>`), or `undefined` when the temp
 * folder is not of that shape (Linux, a custom `TMPDIR`, `/tmp`). Its other children (`C` — app caches, `0`) hold
 * the same kind of per-user data as the home, so narrowed reads deny the folder and reopen `T` alone.
 * Pure: the caller passes the realpath of the temp zone root it opened.
 */
export function perUserTempParent(tmpdirRoot: string | undefined): string | undefined {
  if (tmpdirRoot === undefined) return undefined;
  const match = PER_USER_TEMP.exec(tmpdirRoot.replace(/\/+$/, ""));
  return match?.[1];
}

/** Paths relative to the home directory. The agent's own credentials. */
const AGENT_SECRET_RELATIVE_PATHS: readonly string[] = [
  ".claude",
  ".claude.json",
  // Anthropic CLI/SDK credential store (T-1169): readable from every session shell otherwise.
  ".config/anthropic",
];

export type DenyReadContext = {
  /** Absolute path of the user's home directory. */
  readonly homeDir: string;
  /** sponge data directory (`~/.sponge` or `SPONGE_DATA_DIR`). */
  readonly spongeDataDir: string;
};

/**
 * Paths that can be **read again** inside the sealed data directory — `SandboxSpec.allowReadPaths`.
 *
 * - The current project directory — the session's home.
 * - The shared zone — every project's shared folder (spec PM-18). **Only when `sharedZoneReadable`**:
 *   what a project shares can be the user's personal material, so a session whose output reaches
 *   third parties must not read it.
 * - The user skill tier, inside the shared zone — in every session. Skill execution needs to read it,
 *   and it is the deeper path, so it stays open where the zone around it is closed. Writes remain
 *   blocked (outside the write allowlist).
 *
 * `sharedZoneReadable` is **required**: a default would open the zone to a caller that never decided.
 */
export function buildDataDirReadHoles(context: {
  readonly spongeDataDir: string;
  readonly currentProjectDir: string;
  readonly sharedZoneReadable: boolean;
}): string[] {
  const layout = dataLayout(context.spongeDataDir);
  return [
    context.currentProjectDir,
    ...(context.sharedZoneReadable ? [layout.sharedDir] : []),
    layout.userSkillsDir,
  ];
}

/**
 * Builds the default read-denial list. All returned paths are absolute.
 *
 * Duplicates are removed, but the order is kept in category order — profile string stability
 * (snapshot tests) depends on that order.
 */
export function buildDefaultDenyReadPaths(context: DenyReadContext): string[] {
  const paths: string[] = [];

  for (const relative of CREDENTIAL_RELATIVE_PATHS) {
    paths.push(path.join(context.homeDir, relative));
  }
  for (const relative of AGENT_SECRET_RELATIVE_PATHS) {
    paths.push(path.join(context.homeDir, relative));
  }

  // The whole sponge data directory — seals settings (API keys), other projects, and transcripts at once.
  paths.push(context.spongeDataDir);
  // The default data directory (`~/.sponge`) is **always** sealed too. If `SPONGE_DATA_DIR` points
  // elsewhere, the original install's API keys and projects escaped (bypass read all, 2026-09-28 F-8).
  // Placed **after** `spongeDataDir` to keep the list order and kernel profile string unchanged; in a
  // default install both match and dedupe removes it. Re-allows (current project, skills) are deeper
  // paths, so they still win.
  paths.push(path.join(context.homeDir, DEFAULT_DATA_DIR_NAME));

  return dedupePreservingOrder(paths);
}

function dedupePreservingOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/**
 * The system temporary folder that sessions may read and write without asking (spec PM-23).
 * The fixed member of the zone list; `buildTempZoneRoots` adds `$TMPDIR` to it. `/var/tmp` is not
 * part of it. The resolver takes the roots as an injected value (`tempZoneRoots`), so the real path
 * never leaks into tests.
 */
export const TEMP_ZONE_ROOT = "/tmp";

/**
 * Builds the temporary zone's root list (spec PM-23) from the host's temp folder (`$TMPDIR`).
 *
 * A pure function: the caller reads the host's temp folder once at assembly and injects the value, so core
 * stays IO-free and tests never depend on the real environment. `/tmp` always comes first.
 *
 * The extra root is a **write allowance**, so anything that is not clearly a temp folder is refused
 * (fail-closed, PM-11): a relative or empty value, the filesystem root, and a single-segment path
 * such as `/var` (a misconfigured `TMPDIR=/` would otherwise open every write). The value is
 * normalized first, so `/var/..` is judged as `/`. Existence is not checked here; the resolver drops
 * roots that fall inside the seal or contain it. `/var/tmp` is deliberately not added.
 */
export function buildTempZoneRoots(tmpdir: string): string[] {
  if (!path.isAbsolute(tmpdir)) return [TEMP_ZONE_ROOT];
  const normalized = path.normalize(tmpdir).replace(/[\\/]+$/, "");
  const segments = normalized.split(/[\\/]/).filter((segment) => segment !== "");
  if (segments.length < 2 || normalized === TEMP_ZONE_ROOT) return [TEMP_ZONE_ROOT];
  return [TEMP_ZONE_ROOT, normalized];
}

/**
 * The `$TMPDIR` member of a list built by `buildTempZoneRoots`, or `undefined` when the zone is `/tmp` alone.
 * The bash gate expands a leading `$TMPDIR` in a command to this value (T-077), so it reads the same list the
 * resolver opens and never asks the host itself.
 */
export function tmpdirZoneRoot(roots: readonly string[]): string | undefined {
  return roots.find((root) => root !== TEMP_ZONE_ROOT);
}

/**
 * The temporary zone roots whose own removal or move the kernel refuses (`SandboxSpec.denyUnlinkPaths`, T-077):
 * every given root except one an approved write path covers (the same path or a folder holding it). Approving the
 * bash gate's window for `rm -rf "$TMPDIR"` gives a write path of the root — a session or permanent grant in the
 * resolver, the "once" paths in `extendKernelForOnce` — and that is what lets the kernel carry the removal out
 * (spec PM-07). A write path below the root does not cover the root.
 */
export function zoneRootsNotGranted(zoneRoots: readonly string[], writePaths: readonly string[]): string[] {
  return zoneRoots.filter((root) => !writePaths.some((granted) => isWithin(root, granted)));
}

/**
 * The folders the kernel pins around a project (`SandboxSpec.denyUnlinkPaths`: the entry itself cannot be removed or
 * renamed, what is inside stays writable): the home itself. Seatbelt matches the path of the entry being written, so a
 * shell that moved the whole home away and moved a prepared folder into its place would never touch a protected path
 * — the personal and instruction file rules of sessions that are not the live owner's would be sidestepped (measured
 * 2026-11-09). Until T-1559 `skills/` was pinned too, for the skill approval record that lived there; the record is in
 * the state folder now (spec WM-02), which the seal covers by location.
 *
 * The pin is all the home needs. It is a write root itself and its parent sits inside the sealed data directory, so a
 * shell can neither recreate the path nor fill it once the host moves the home: nothing creates the pinned folders
 * before a shell starts or watches them while it runs (both existed for `skills/` only and left with T-1608).
 */
export function homePinnedFolders(projectDir: string): readonly string[] {
  return [projectDir];
}
