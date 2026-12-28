/**
 * platform/process/developer-tools.ts
 *
 * What macOS puts between the name `git` and the real program. `/usr/bin/git` is a stand-in: it looks the real tool up
 * and keeps the answer in a cache file inside the per-user temp folder, which sessions may write without asking (spec
 * PM-23). Whoever writes that file decides what the user's own `git` runs, so agents must not (T-2331). Two values
 * follow from that one fact, and are read together:
 *
 * - `cacheFile`: the file no session may write (`ResolveSandboxParams.developerCacheFile`).
 * - `gitDir`: a folder that holds the real `git` and no compiler. With the cache closed the stand-in still works, but
 *   prints an error and leaves files behind whenever it wants to renew the cache. An agent's shell gets this folder
 *   ahead of `/usr/bin` (`adapters/tools/bash/direct-git.ts`) and never meets the stand-in for `git`. The folder with
 *   every developer tool is not used: `clang` started from there does not find the system headers (measured 2026-12-26).
 *
 * sponge's own `git` calls follow the same fact through `resolveOwnGit`: where `PATH` leads to the stand-in, the real
 * program is started instead (T-2315). The variable that turns the cache off (`xcrun_nocache=1`) is not used: it only
 * stops the reading, and every call then writes the cache anew (measured 2026-12-26).
 *
 * The cache folder is asked from the OS, not taken from `$TMPDIR`: the stand-in ignores that variable. When the OS does
 * not answer, `$TMPDIR` is the best guess left — the usual value is the same folder — and a warning says so.
 * Both lookup commands are started by absolute path, so no `PATH` entry decides what runs (spec PM-35).
 * Other systems have no such stand-in: both values are absent and nothing is started to look for them.
 */
import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorMessage } from "../../contracts/errors.js";
import { osCommandEnv } from "../config/os-command-env.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { resolveTrustedCommand } from "./resolve-command.js";

const TIMEOUT_MS = 1000;
const CACHE_FILE_NAME = "xcrun_db";
/** Below the developer folder: git's own programs, `git` among them. */
const GIT_DIR = "usr/libexec/git-core";
const STAND_IN = "/usr/bin/git";

export interface DeveloperTools {
  /** The lookup cache of the stand-ins, or null where there are none. The file need not exist. */
  readonly cacheFile: string | null;
  /** The folder with the real `git`, or null when no developer tools are installed. */
  readonly gitDir: string | null;
}

export interface DeveloperToolsDeps {
  readonly platform?: NodeJS.Platform;
  /** The OS's own answer for the per-user temp folder. */
  readonly readTempDir?: () => Promise<string>;
  /** The selected developer folder. Rejects when none is installed. */
  readonly readDeveloperDir?: () => Promise<string>;
  readonly tmpdir?: () => string;
  readonly isExecutable?: (file: string) => boolean;
  readonly logger?: StructuredLogger;
}

const readTempDir = (): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/getconf",
      ["DARWIN_USER_TEMP_DIR"],
      { cwd: "/", env: osCommandEnv([]), encoding: "utf-8", timeout: TIMEOUT_MS },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

const readDeveloperDir = (): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/xcode-select",
      ["-p"],
      // The user's choice of developer folder, which the stand-ins follow too.
      { cwd: "/", env: osCommandEnv(["DEVELOPER_DIR"]), encoding: "utf-8", timeout: TIMEOUT_MS },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    // Absent or not runnable: the question itself, not a failure.
    return false;
  }
}

/** Never rejects. Called once, at Gateway assembly. */
export async function readDeveloperTools(deps: DeveloperToolsDeps = {}): Promise<DeveloperTools> {
  if ((deps.platform ?? process.platform) !== "darwin") return { cacheFile: null, gitDir: null };
  const [cacheFile, gitDir] = await Promise.all([locateCacheFile(deps), locateGitDir(deps)]);
  return { cacheFile, gitDir };
}

async function locateCacheFile(deps: DeveloperToolsDeps): Promise<string> {
  try {
    return path.join(absoluteAnswer(await (deps.readTempDir ?? readTempDir)()), CACHE_FILE_NAME);
  } catch (error) {
    deps.logger?.warn("developer_tools.temp_dir_unreadable", { error: errorMessage(error) });
    return path.join((deps.tmpdir ?? tmpdir)(), CACHE_FILE_NAME);
  }
}

async function locateGitDir(deps: DeveloperToolsDeps): Promise<string | null> {
  try {
    return await findGitDir(deps);
  } catch (error) {
    // Ordinary on a machine without developer tools, where there is no `git` to reach either.
    deps.logger?.debug("developer_tools.not_found", { error: errorMessage(error) });
    return null;
  }
}

/** Rejects, saying why, when there is no real `git` to start. */
async function findGitDir(deps: DeveloperToolsDeps): Promise<string> {
  const dir = path.join(absoluteAnswer(await (deps.readDeveloperDir ?? readDeveloperDir)()), GIT_DIR);
  if (!(deps.isExecutable ?? isExecutableFile)(path.join(dir, "git"))) throw new Error(`no runnable git in ${dir}`);
  return dir;
}

/**
 * The `git` sponge starts for itself: the first one in the absolute entries of `searchPath`, or the real program when
 * that one is the macOS stand-in or a link to it. Rejects when the real program is not found. Falling back to the
 * stand-in would let the temp folder decide what runs again, and nothing would show it.
 */
export async function resolveOwnGit(searchPath: string | undefined, deps: DeveloperToolsDeps = {}): Promise<string> {
  const found = resolveTrustedCommand("git", searchPath);
  if ((deps.platform ?? process.platform) !== "darwin" || !isStandIn(found)) return found;
  return path.join(await findGitDir(deps), "git");
}

function isStandIn(file: string): boolean {
  try {
    return realpathSync(file) === STAND_IN;
  } catch {
    // No such file: nothing was found on the path, and starting it reports that.
    return false;
  }
}

function absoluteAnswer(output: string): string {
  const answer = output.trim();
  if (!path.isAbsolute(answer)) throw new Error("the answer is not an absolute path");
  return answer;
}
