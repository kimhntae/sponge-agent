/**
 * app/projects/workspace-root.ts
 *
 * Resolves the session's **workspace root**: "where this session's work area is".
 *
 * This value decides the path decision boundary, the shell start location, the claudecode
 * subprocess cwd, and the base for relative paths in file tools. Previously it **inherited the
 * `process.cwd()` at the time the CLI was started**, but the kernel sandbox had already moved to
 * project-based resolution (`app/security/sandbox-resolver.ts`), so the two layers treated
 * different places as the workspace. Starting `sponge chat` outside a project made every command
 * that touched the real project count as an "escape" and ask for approval each time, while writing
 * to the directory it was started in was blocked by the kernel. Neither way worked.
 *
 * Now the boundary is **the project, wherever it is started**. It also matches the contract
 * documented in the user guide (tools — Bash) ("commands inside the project folder are auto-allowed"),
 * and Telegram sessions, which have no cwd concept at all, and CLI sessions share the same boundary.
 *
 * 2026-09-24 project-fs-boundary D-A1: **the home is a single project directory.** A code project's
 * repository (`repoPath`) that used to replace the home, and the exception of starting from a
 * subfolder where the CLI was started, were removed.
 */
import { projectIdOfSessionKey } from "../../core/routing/session-key.js";

/**
 * Port that keeps only the project information needed for resolution.
 * `ProjectStore` satisfies it structurally. Like `SandboxProjectSource`, it does not take
 * the whole store, for the same reason.
 */
export type WorkspaceRootSource = {
  projectDir(name: string): string;
};

/** The session's workspace root = the directory of that session's project. */
export function resolveWorkspaceRoot(params: {
  sessionKey: string;
  projects: WorkspaceRootSource;
}): string {
  return params.projects.projectDir(projectIdOfSessionKey(params.sessionKey));
}

/**
 * The session shell's start directory = the workspace root.
 *
 * The location where the CLI was started (`sessionCwd`) is only a fallback for when the root is
 * not known (project resolution failed, or the assembly was not injected). Previously, if the start
 * location was **inside** the root, the shell started there. That exception existed for the habit of
 * starting a code project from a subfolder of its repository, and it went away with the removal of
 * the modes (D-A2).
 */
export function resolveSessionWorkingDir(params: {
  sessionCwd: string | undefined;
  workspaceRoot: string | undefined;
}): string | undefined {
  return params.workspaceRoot ?? params.sessionCwd;
}
