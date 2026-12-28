/**
 * platform/identity/build-identity.ts — Reads this process's build identity (shape and comparison:
 * `core/gateway/build-identity.ts`).
 *
 * A package root without `.git` is a release: the identity is the package version. A checkout asks git for the
 * last commit that changed the runtime files and fingerprints the runtime files that differ from `HEAD` — the
 * tracked edits (names from `git diff HEAD --name-only`) and the untracked, not ignored files. Both parts are limited
 * to `RUNTIME_PATHS`, so a commit that only touches other files leaves the value as it was. Git's history
 * simplification follows the parents whose runtime files equal `HEAD`'s, so the runtime files at the returned commit
 * are those at `HEAD`.
 * The fingerprint is a hash of file state, not of git's diff text: for each changed path in path order, its kind
 * (file, symlink, deleted, other), the owner execute bit, and the content or the symlink target. Git only supplies
 * the list of names, asked without rename detection, so no output setting of the user's git (algorithm, context,
 * renames, abbreviation, prefixes) reaches the value, and one working tree gives the same value on every read: a
 * Gateway started right after a replacement reads as the same build as the CLI that replaced it.
 *
 * Git gets the three variables it needs to find the user's settings and its helpers (`GIT_ENV_NAMES`), not sponge's keys
 * and no `GIT_*`: an inherited `GIT_DIR` would make it read another repository. Which file is started:
 * `platform/process/developer-tools.ts` (`resolveOwnGit`).
 *
 * When git fails, or no commit in the history changed a runtime file, the identity is unknown (undefined) and a
 * warning is logged, never a guess: a partial fingerprint would call two different trees the same.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "../../contracts/errors.js";
import { formatBuildIdentity } from "../../core/gateway/build-identity.js";
import { osCommandEnv } from "../config/os-command-env.js";
import { processSearchPath } from "../config/search-path.js";
import { resolveOwnGit } from "../process/developer-tools.js";
import type { StructuredLogger } from "../observability/structured-logger.js";

/**
 * What a checkout runs: the source `bin/sponge.js` hands to tsx, the folders the runtime reads relative to the
 * package root, the dependency declarations, and the `tsconfig.json` tsx reads. Edits and commits elsewhere
 * (`dev/`, `test/`) do not change what runs, so they do not change the identity. Kept equal to the release
 * allowlist's runtime entries by `test/tooling/build-runtime-paths.test.ts`.
 */
export const RUNTIME_PATHS: readonly string[] = [
  "bin",
  "src",
  "skills",
  "prompts",
  "docs",
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
];

/**
 * Options of the changed-name listing. Only names are read, so no setting that shapes diff text applies;
 * `--no-renames` keeps `diff.renames` from folding a delete and an add into one entry, and `--no-ext-diff` keeps
 * a configured external diff tool out of the call.
 */
const NAME_LIST_ARGS: readonly string[] = ["--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-color"];

const OWNER_EXECUTE_BIT = 0o100;

/** `HOME` and `XDG_CONFIG_HOME` lead to the user's `safe.directory` and ignore list. */
const GIT_ENV_NAMES: readonly string[] = ["HOME", "XDG_CONFIG_HOME", "PATH"];

const COMMIT_LENGTH = 12;
const FINGERPRINT_LENGTH = 12;
export const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

/** Runs git with these arguments in `cwd` and returns its stdout; rejects on a non-zero exit or a missing binary. */
export type GitRunner = (args: readonly string[], cwd: string) => Promise<Buffer>;

export interface BuildIdentityDeps {
  readonly packageRoot: string;
  /** The package version (`SPONGE_VERSION`). */
  readonly version: string;
  readonly logger?: StructuredLogger;
  readonly run?: GitRunner;
  readonly readFile?: (file: string) => Promise<Buffer>;
  /** The state of a path without following a symlink; undefined when the path does not exist. */
  readonly lstat?: (file: string) => Promise<FileState | undefined>;
  readonly readlink?: (file: string) => Promise<string>;
  readonly exists?: (file: string) => boolean;
}

/** What the fingerprint needs to know about a path besides its content. */
export interface FileState {
  readonly kind: "file" | "symlink" | "other";
  readonly executable: boolean;
}

const lstatFile = async (file: string): Promise<FileState | undefined> => {
  try {
    const stat = await fs.promises.lstat(file);
    const kind = stat.isSymbolicLink() ? "symlink" : stat.isFile() ? "file" : "other";
    return { kind, executable: (stat.mode & OWNER_EXECUTE_BIT) !== 0 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

const runGit = (gitPath: string, args: readonly string[], cwd: string): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    execFile(
      gitPath,
      [...args],
      { cwd, env: osCommandEnv(GIT_ENV_NAMES), encoding: "buffer", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });

/** Looks `git` up on the first call and keeps the answer, so that one identity is read by one git. */
function ownGitRunner(): GitRunner {
  let gitPath: Promise<string> | undefined;
  return async (args, cwd) => {
    gitPath ??= resolveOwnGit(processSearchPath());
    return runGit(await gitPath, args, cwd);
  };
}

function splitNames(output: Buffer): string[] {
  return output
    .toString("utf-8")
    .split("\0")
    .filter((name) => name.length > 0);
}

/** The package root this module runs from: `src/platform/identity` → the repository (or installed package) root. */
export function packageRootOf(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

/** The build identity, or undefined when a checkout's git state cannot be read (logged as a warning). */
export async function readBuildIdentity(deps: BuildIdentityDeps): Promise<string | undefined> {
  const exists = deps.exists ?? fs.existsSync;
  // `.git` is a directory in a clone and a file in a linked worktree; either marks a checkout.
  if (!exists(path.join(deps.packageRoot, ".git"))) return deps.version;
  const run = deps.run ?? ownGitRunner();
  const readFile = deps.readFile ?? ((file: string) => fs.promises.readFile(file));
  const lstat = deps.lstat ?? lstatFile;
  const readlink = deps.readlink ?? ((file: string) => fs.promises.readlink(file));
  const root = deps.packageRoot;
  let step = "log";
  try {
    // `log.showSignature` in the user's config would put signature check text into the output.
    const commit = (
      await run(["log", "-1", "--no-show-signature", "--format=%H", "HEAD", "--", ...RUNTIME_PATHS], root)
    )
      .toString("utf-8")
      .trim();
    if (commit.length === 0) throw new Error("no commit in the history changed a runtime file");
    step = "diff";
    const changed = splitNames(await run(["diff", "HEAD", ...NAME_LIST_ARGS, "--", ...RUNTIME_PATHS], root));
    step = "ls-files";
    const untracked = splitNames(
      await run(["ls-files", "-z", "--others", "--exclude-standard", "--", ...RUNTIME_PATHS], root),
    );
    const names = [...new Set([...changed, ...untracked])].sort();
    if (names.length === 0) {
      return formatBuildIdentity({ version: deps.version, commit: commit.slice(0, COMMIT_LENGTH) });
    }
    step = "read-files";
    const hash = createHash("sha256");
    for (const name of names) {
      const full = path.join(root, name);
      const state = await lstat(full);
      let body: Buffer;
      let label: string;
      if (state === undefined) {
        label = "deleted:0";
        body = Buffer.alloc(0);
      } else if (state.kind === "symlink") {
        label = "symlink:0";
        body = Buffer.from(await readlink(full), "utf-8");
      } else if (state.kind === "file") {
        label = state.executable ? "file:1" : "file:0";
        body = await readFile(full);
      } else {
        label = "other:0";
        body = Buffer.alloc(0);
      }
      hash.update(`\0${name}\0${label}:${body.length}\0`);
      hash.update(body);
    }
    return formatBuildIdentity({
      version: deps.version,
      commit: commit.slice(0, COMMIT_LENGTH),
      fingerprint: hash.digest("hex").slice(0, FINGERPRINT_LENGTH),
    });
  } catch (error) {
    deps.logger?.warn("build.identity_unreadable", { step, packageRoot: root, error: errorMessage(error) });
    return undefined;
  }
}
