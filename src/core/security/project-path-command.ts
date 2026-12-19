/**
 * core/security/project-path-command.ts
 *
 * Which guarded project path a bash command **names** — the personal layer, the approval manifest, a managed
 * file, an active skill file, a repo doc. Pure, no IO. These checks look only at names, never at whether the
 * command changes anything: the read leak policy, the approval manifest policy, the injection write policy and
 * the write watch decide what a named path means for them.
 *
 * Each check reads the command into words with the shared shell lexer (`someCommandWord`·`firstCommandWord` in
 * `shell-mutation.ts`) and applies the path check of `core/projects/write-guard.ts` to every word. They used to
 * run the same regular expressions over the whole command string, which missed names the shell does open
 * (`memory\.md`, `CLAUDE.md;ls`, `CLAUDE.md)`). The reading was compared with the old one on a table before it
 * replaced it (`test/core/security/path-only-readings.test.ts`, T-778): no cell detects less, except the cells
 * where the old reading saw a name the shell never opens (`cat x"projects/p/memory.md"` opens
 * `xprojects/p/memory.md`).
 *
 * It lives in security, not beside the regexes, because it reads the command with the shell lexer; the
 * dependency runs security → projects only. File tools report a path, not a command, and use the `*Path`
 * checks directly — a path is never split into words.
 */
import {
  type ManagedFile,
  detectManagedFileTargetPath,
  detectRepoDocTargetPath,
  detectSkillFileTargetPath,
  touchesPrivateFilePath,
} from "../projects/write-guard.js";
import { everyCommandWord, firstCommandWord, someCommandWord } from "./shell-mutation.js";
import type { PathAccess } from "../../contracts/security/path-access.js";

/** Whether some word of the command names a personal-layer file (PersonalReadPolicy, regardless of mode). */
export function touchesPrivateFile(command: string): boolean {
  return someCommandWord(command, touchesPrivateFilePath);
}

/**
 * The managed file the command names — the first such word, in the order the words stand. Null if none.
 * Throws, like `detectManagedFileTargetPath`, when the name cannot be mapped to its canonical spelling.
 */
export function detectManagedFileTarget(command: string): { projectId: string; file: ManagedFile } | null {
  return firstCommandWord(command, detectManagedFileTargetPath);
}

/**
 * Every managed file the command names, each project-and-file pair once, in the order the words stand. Empty
 * if none. The write watch backs up and checks all of them: which one comes first must not decide which file
 * is protected (T-787). Throws like `detectManagedFileTarget`.
 */
export function detectManagedFileTargets(command: string): { projectId: string; file: ManagedFile }[] {
  return uniqueManagedTargets(everyCommandWord(command, detectManagedFileTargetPath));
}

/**
 * The managed files one tool call touches: every managed file a bash command names, or else every managed file a
 * file tool declares it writes — each project-and-file pair once. The write watch backs up and checks exactly
 * these, and the managed-names policy asks for the held names of exactly these projects before the call runs:
 * one function, so the policy never clears a call whose targets the watch would read differently (T-1718).
 * Throws like `detectManagedFileTarget`.
 */
export function managedWriteTargets(
  command: string | undefined,
  paths: readonly PathAccess[] | undefined,
): { projectId: string; file: ManagedFile }[] {
  if (command) return detectManagedFileTargets(command);
  const targets: { projectId: string; file: ManagedFile }[] = [];
  for (const access of paths ?? []) {
    if (access.mode !== "write") continue;
    const target = detectManagedFileTargetPath(access.path);
    if (target) targets.push({ projectId: target.projectId, file: target.file });
  }
  return uniqueManagedTargets(targets);
}

/** The targets with each project-and-file pair kept once, first occurrence first. */
export function uniqueManagedTargets<T extends { projectId: string; file: ManagedFile }>(targets: readonly T[]): T[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.projectId}\0${target.file}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The active skill file the command names — the first such word. Null if none. */
export function detectSkillFileTarget(command: string): { projectId: string; skillName: string } | null {
  return firstCommandWord(command, detectSkillFileTargetPath);
}

/** The repo doc (`CLAUDE.md`·`AGENTS.md`) the command names — the first such word. Null if none. */
export function detectRepoDocTarget(command: string): { file: string } | null {
  return firstCommandWord(command, detectRepoDocTargetPath);
}
