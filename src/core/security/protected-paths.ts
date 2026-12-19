/**
 * core/security/protected-paths.ts
 *
 * Guardrail self-modification defense: judges the protected set (config, hooks). Pure functions, no IO.
 *
 * `sponge.config.json` (global and repo-local) and the hook folder (`config/hooks/`, wherever the data
 * folder sits) must be deterministically out of reach of the agent's write tools (self-modification defense
 * G1). Judgment uses **location-invariant patterns** (basename, path segments), not absolute-path matching,
 * the same approach as `REPO_DOC_RE`, `SKILL_FILE_RE` and `SKILL_TREE_RE` in `core/projects/write-guard.ts`.
 *
 * **Why not absolute paths?** The absolute-path approach must thread environment values such as homeDir
 * and dataDir through the policy context. If one assembly path drops such a value,
 * it becomes a declared gate that is never reached. This repo has hit this defect class three times
 * (see the header of `adapters/tools/path-declarations.ts`). Location-invariant patterns need no wiring.
 *
 * **Hooks are matched as `config/hooks`, not `hooks` anywhere (T-1234).** Hooks load only from the data
 * folder's `config/hooks/` (`app/hooks/hook-loader.ts`); a `hooks` folder elsewhere (`src/react/hooks/`) is
 * never loaded, and matching it refused ordinary project edits and reads such as `grep -rn x src/hooks 2>&1`.
 * Two segments still need no environment value.
 *
 * **Spellings are folded before matching (T-1272).** Repeated separators and `/./` name the same folder
 * (`config//hooks`, `config/./hooks`), so every check runs on `foldPathSpelling` (`core/text/path-spelling.ts`,
 * shared with the project path checks since T-1277) first. `..` is left alone:
 * folding it needs the path's meaning, not its spelling. A relative `hooks/x` after `cd` into the config
 * folder is not resolved either — tracking the command's working folder would be another string guess at
 * shell semantics. Those writes are the kernel's: it denies writes to the whole `config/` folder for every
 * trust level, bypass and grant (`app/security/sandbox-resolver.ts`; the premise is pinned by the
 * T-1272 matrix in `test/app/security/sandbox-resolver.test.ts`).
 *
 * **`project.json` (project settings) is not covered here.** It used to sit in the project folder and was
 * matched by name (the name is common and even caught Nx's `project.json`). It now lives in
 * `state/projects/<id>/`, outside the project folder (spec WM-02). Its location is sealed so approval
 * cannot open it (`write-sealed` in `core/security/path-tier.ts`). The boundary's write-deny list
 * re-blocks `config/` and `state/` as whole folders (`app/security/sandbox-resolver.ts`). A `project.json`
 * in the project folder is an ordinary file that sponge does not read.
 */
import { commandMutates, someCommandWord } from "./shell-mutation.js";
import { foldPathSpelling } from "../text/path-spelling.js";

/**
 * Boundary characters include not only path separators (`/`\`) but also **shell argument boundaries**
 * (whitespace and quotes). This boundary is needed to judge a bash command with whitespace after a
 * redirect, such as `echo x > sponge.config.json`. Path arguments (`write_file` and the like) never
 * contain whitespace, so this is not over-matching.
 *
 * `=` is a left boundary too (T-1592): an option value names the path it writes, as in `dd of=sponge.config.json`
 * or `--output=sponge.config.json`, and the shell lexer keeps `of=…` as one word. The personal-layer check
 * (`PROJECTS_SEGMENT` in `core/projects/write-guard.ts`) already treats `=` as a boundary. The check reads
 * names, not option meaning, so `dd if=sponge.config.json of=/tmp/out` is denied as well.
 */
const LEFT_BOUNDARY = String.raw`(?:^|[/\\\s"'>=])`;
const RIGHT_BOUNDARY = String.raw`(?:$|[/\\\s"'])`;

/** `sponge.config.json` — basename boundary. */
const CONFIG_FILE_RE = new RegExp(`${LEFT_BOUNDARY}sponge\\.config\\.json${RIGHT_BOUNDARY}`, "i");

/** `config/hooks` — the hook folder under the data folder, both segments bounded. */
const HOOKS_DIR_RE = new RegExp(`${LEFT_BOUNDARY}config[/\\\\]hooks${RIGHT_BOUNDARY}`, "i");

/**
 * File end boundary: the end of a path argument, or a shell argument boundary. It targets files only
 * (`tool-policy.yaml`), so it omits `/` (a following `/` means a directory of that name).
 * `;&|)` are command connectors.
 */
const FILE_END = String.raw`(?:$|[\s"';&|)])`;

/** Tool policy layer config file — basename match (uncommon name, so location-invariant matching). */
const TOOL_POLICY_RE = new RegExp(`${LEFT_BOUNDARY}tool-policy\\.yaml${FILE_END}`, "i");

/** Target classification of the protected set — used to split denial reasons by target (D4). */
export type ProtectedTarget = "config" | "hooks" | "tool-policy";

/** Whether a path or command string points to `sponge.config.json`. */
export function isProtectedConfigPath(pathOrCommand: string): boolean {
  return CONFIG_FILE_RE.test(foldPathSpelling(pathOrCommand));
}

/** Whether a path or command string points into the `config/hooks/` tree (including the directory itself). */
export function isProtectedHooksPath(pathOrCommand: string): boolean {
  return HOOKS_DIR_RE.test(foldPathSpelling(pathOrCommand));
}

/** Whether a path or command string points to `tool-policy.yaml`. */
export function isProtectedToolPolicyPath(pathOrCommand: string): boolean {
  return TOOL_POLICY_RE.test(foldPathSpelling(pathOrCommand));
}

/**
 * Which protected set target a path argument is, or `null` if none.
 *
 * Order does not affect the verdict (a path matching both is denied either way);
 * only the reason text follows the first hit.
 */
export function classifyProtectedPath(filePath: string): ProtectedTarget | null {
  if (isProtectedConfigPath(filePath)) return "config";
  if (isProtectedHooksPath(filePath)) return "hooks";
  if (isProtectedToolPolicyPath(filePath)) return "tool-policy";
  return null;
}

/**
 * Protected target a bash command would **modify**; `null` if not a mutation or no target.
 *
 * Same shape as `touchesPrivateFileMutation` in `private-file-write.ts`: a word naming a target plus a
 * mutation sign in the same command means denial. The sign reads redirects through the lexer
 * (`commandMutates`, T-1234), so `cat sponge.config.json 2>&1` is a read. Words come from the shared shell
 * lexer (`shell-mutation.ts`, T-762), so `rm h"ooks"/x` and `(rm -rf hooks)` are caught. Read commands
 * (`cat`) pass even when a target is present; blocking reads is not this check's responsibility.
 *
 * The target is chosen in the fixed order config, hooks, tool-policy over all the words, so a command naming
 * several gets the same denial reason whatever their order.
 */
export function classifyProtectedMutation(command: string): ProtectedTarget | null {
  if (!commandMutates(command)) return null;
  if (someCommandWord(command, isProtectedConfigPath)) return "config";
  if (someCommandWord(command, isProtectedHooksPath)) return "hooks";
  if (someCommandWord(command, isProtectedToolPolicyPath)) return "tool-policy";
  return null;
}
