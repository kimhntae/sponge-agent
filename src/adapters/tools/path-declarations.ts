/**
 * adapters/tools/path-declarations.ts
 *
 * The single source of truth for declarations that map tools to access paths.
 *
 * **Why it lives outside `fs/`**: file tools are not the only tools that declare paths. Skill
 * write tools (`skill_create`, `skill_update`) also declare the paths and content they will touch,
 * and pass the same checks (`PathBoundaryPolicy`, `InjectionWritePolicy`). Naming the type
 * after file tools would hide that fact, so the module and its lists are named for declaring paths
 * (`PATH_DECLARING_TOOL_NAMES`). A name must state the tool's actual role, for the same reason `skill_view` is named that way instead of `Skill`.
 *
 * **Why the declarer table is checked against the catalog**: whether a tool takes paths is a fact on its own
 * definition (`security.declaresPaths`, gathered in `TOOL_CATALOG`), and both name lists here are derived from it.
 * The declarer table is checked against that fact when this module loads (`checkedDeclarers`): a tool that says
 * it declares paths but has no declarer, or a declarer for a tool that does not, stops the process at start. This
 * removes the failure mode where a forgotten declaration leaves the tool unrecognized as a file tool and it
 * silently passes without checks.
 *
 * This repository has had three defects of this kind, where a declaration exists but the gate is
 * never reached: the subagent, owner gate, and MCP cases.
 *
 * **The MCP gap was closed on 2026-09-20.** Previously, "a name missing from the declarer map =
 * `undefined` = not subject to checks" meant a new tool silently passed the path boundary the
 * moment it was wired in. Now the name must **explicitly** appear in either `PATH_DECLARING_TOOL_NAMES` or
 * `PATH_EXEMPT_TOOL_NAMES`. If it is in neither, the result is `[]` (denied) and reported. A new tool is
 * loudly blocked the moment it is wired in; someone must answer "does this tool handle paths?"
 * before it is opened.
 *
 * The reason we do not block by a name rule (`mcp__*` pattern matching): a name outside the rule
 * is the same gap, and has the same shape as the failure where an owner-only tool list written as
 * minimatch patterns matched **zero** names (2026-08-01).
 */
import type { PathAccess, PathDeclarer } from "../../contracts/security/path-access.js";
import { declareGlobPaths } from "./fs/glob-tool.js";
import { declareGrepPaths } from "./fs/grep-tool.js";
import { declareReadFilePaths } from "./fs/read-file-tool.js";
import { declareWriteFilePaths } from "./fs/write-file-tool.js";
import { declareEditFilePaths } from "./fs/edit-file-tool.js";
import { declareDeleteFilePaths } from "./fs/delete-file-tool.js";
import { declareMoveFilePaths } from "./fs/move-file-tool.js";
import { NAMES_NO_PATH, declareReceivedFilePaths } from "./sessions/received-file-tool.js";
import { declareSkillDraftPaths } from "./skills/declare-skill-paths.js";
import { TOOL_CATALOG } from "./catalog.js";

/**
 * Names of tools that take paths as arguments — derived from the tool catalog's `declaresPaths` fact, like the exempt
 * list below. A name here must have a declarer in `PATH_DECLARERS`, checked at module load (`checkedDeclarers`).
 */
export const PATH_DECLARING_TOOL_NAMES: readonly string[] = TOOL_CATALOG.filter((entry) => entry.security.declaresPaths).map(
  (entry) => entry.name,
);

/**
 * Names of tools that **do not take** paths as arguments. They are not subject to path boundary
 * decisions.
 *
 * Derived from the tool catalog's `declaresPaths` fact (T-1516) — until then a hand list, the same shape as the
 * security tables' lists. It lives here rather than beside those tables (`app/security/tool-capability-tables.ts`)
 * because its consumers (`declarePathsFor`, the execution funnel) are adapters and cannot import `app`.
 *
 * A name outside the catalog (an MCP tool) is in neither list, so it is denied and reported — **a forgotten
 * entry blocks loudly, not silently.**
 */
export const PATH_EXEMPT_TOOL_NAMES: readonly string[] = TOOL_CATALOG.filter((entry) => !entry.security.declaresPaths).map(
  (entry) => entry.name,
);

/**
 * **Per-session values** needed for declaration.
 *
 * Taken as an object instead of extra positional arguments, to avoid reproducing the problem the
 * `LayeredToolPolicyEngine` constructor has, where structurally identical slots can be swapped
 * and still compile.
 */
export type DeclareOptions = {
  /**
   * Base for resolving relative paths. **Required; there is no default value.**
   *
   * Before 2026-09-20 there was a `?? process.cwd()` default, so two production call sites
   * compiled without passing a value. Both used the directory where the gateway was started as the
   * base, while tool execution used the session root, so **declaration and execution pointed at
   * different files.** All tests passed this option explicitly, so they never exercised that path.
   *
   * Making it required turns a missing value at assembly into a **compile error**, and makes tests
   * match production.
   */
  workingDir: string;
  /**
   * The session's skill root. Used only to compute target paths for skill write tools.
   * If omitted, those tools declare `[]`, and the policy denies them (fail-closed).
   */
  projectSkillsDir?: string;
  /**
   * Optional reporting hook, called when a tool name is in neither list.
   *
   * The verdict itself is `[]` (denied) regardless of this callback. A missing observation does not
   * change the security decision, but a silent denial leaves no way to find out why the tool fails.
   */
  onUnregisteredTool?: (toolName: string) => void;
};

/**
 * The declarer of each path tool, built from the per-call options. A module constant: the map holds
 * no session values, so it is not rebuilt per call and keeps no state.
 *
 * The base for relative paths **must match** tool execution for the verdict to mean anything, so
 * declarers receive the same `workingDir` as the tool registry.
 */
type DeclarerFactory = (
  opts: DeclareOptions,
) => PathDeclarer | ((input: unknown) => readonly PathAccess[] | typeof NAMES_NO_PATH);

/**
 * Throws unless the declarer table's names are exactly `declaring` — a path-declaring tool without a declarer would
 * be denied on every call with no sign of why, and a declarer for a tool that does not declare paths would never run.
 * Exported so the check itself is testable.
 */
export function checkedDeclarers<T>(
  declaring: readonly string[],
  declarers: Readonly<Record<string, T>>,
): Readonly<Record<string, T>> {
  const missing = declaring.filter((name) => !Object.hasOwn(declarers, name));
  if (missing.length > 0) {
    throw new Error(`path declarations: no declarer for path-declaring tool(s): ${missing.join(", ")}`);
  }
  const extra = Object.keys(declarers).filter((name) => !declaring.includes(name));
  if (extra.length > 0) {
    throw new Error(`path declarations: declarer for tool(s) the catalog marks as not declaring paths: ${extra.join(", ")}`);
  }
  return declarers;
}

const PATH_DECLARERS: Readonly<Record<string, DeclarerFactory>> = checkedDeclarers<DeclarerFactory>(PATH_DECLARING_TOOL_NAMES, {
  glob: (opts) => declareGlobPaths(opts.workingDir),
  grep: (opts) => declareGrepPaths(opts.workingDir),
  read_file: (opts) => declareReadFilePaths(opts.workingDir),
  write_file: (opts) => declareWriteFilePaths(opts.workingDir),
  edit_file: (opts) => declareEditFilePaths(opts.workingDir),
  delete_file: (opts) => declareDeleteFilePaths(opts.workingDir),
  move_file: (opts) => declareMoveFilePaths(opts.workingDir),
  // The one tool with calls that name no path: only a copy does (T-2409).
  received_file: (opts) => declareReceivedFilePaths(opts.workingDir),
  // The path is not in the arguments; it is computed from the session skill root. Unset: `[]`.
  skill_create: (opts) => declareSkillDraftPaths(opts.projectSkillsDir),
  skill_update: (opts) => declareSkillDraftPaths(opts.projectSkillsDir),
});

function declarerOf(name: string): DeclarerFactory | undefined {
  return Object.hasOwn(PATH_DECLARERS, name) ? PATH_DECLARERS[name] : undefined;
}

/** Is this name **explicitly registered** as not subject to path boundary decisions? */
export function isPathExemptToolName(name: string): boolean {
  return PATH_EXEMPT_TOOL_NAMES.includes(name);
}

/**
 * What a declarer's answer is to the policy. Only the named value lifts the check; an answer that is missing is denied
 * like an input no path could be read from, so a forgotten return cannot open anything. Exported for its test.
 */
export function pathsToJudge(
  declared: readonly PathAccess[] | typeof NAMES_NO_PATH | undefined,
): readonly PathAccess[] | undefined {
  return declared === NAMES_NO_PATH ? undefined : (declared ?? []);
}

/**
 * Declares the access paths for a tool call.
 *
 * The three return values each mean something different:
 *
 * - `undefined` — an **explicitly registered** exempt tool (bash, web, cron, etc.), or a call of a path tool whose
 *   declarer read the input and said it names no path (`NAMES_NO_PATH`). Not subject to path decisions.
 * - `[]` — denied. Two cases land here: (1) a path tool whose input yielded no path, and
 *   (2) **a name in neither list.** `PathBoundaryPolicy` denies both.
 *
 * Case (2) was added on 2026-09-20. Before that, an unknown name fell through as `undefined`
 * (= not checked), so a new tool such as MCP silently passed the path boundary the moment it was
 * wired in. Treating unknown as safe was the problem; now an unknown name is blocked and reported.
 *
 * **The caller must pass `workingDir`.** The declaration base and the execution base must match for
 * the verdict to mean anything. With a default value, that match would depend on discipline, and it
 * did break in practice.
 */
export function declarePathsFor(
  toolName: string,
  input: unknown,
  opts: DeclareOptions,
): readonly PathAccess[] | undefined {
  const declarer = declarerOf(toolName);
  if (declarer !== undefined) return pathsToJudge(declarer(opts)(input));
  if (isPathExemptToolName(toolName)) return undefined;
  opts.onUnregisteredTool?.(toolName);
  return [];
}
