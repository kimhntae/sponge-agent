/**
 * platform/doctor/user-text-sources.ts — The user-owned text `sponge doctor` inspects, read without writing.
 *
 * Shared sources first, owned by no project: the shared skills (`shared/skills/<name>/SKILL.md`, read by every
 * project) and the config file's `cron.jobs[].message`. Their `project` is undefined; the report groups them
 * under the catalog's "shared" wording rather than inventing a project name.
 *
 * For each registered project: every scheduled job's instruction (`cron.json` in its state folder), every
 * active project skill's `SKILL.md`, and `memory.md`. These are instructions that keep steering future
 * runs, so a stale tool name there breaks something. Past records (daily logs, summaries, distill output,
 * session transcripts) are left out: they describe what already happened and are not meant to be edited.
 *
 * The config file is likewise read directly (the config loader may fill defaults), looking only at `cron.jobs`;
 * a job without a string `message` is skipped because the scheduler drops it too. Whether its text is usable is
 * `parseConfigText`'s judgment, the one Gateway start and the security audit go by: broken JSON and JSON that is
 * not an object are both `unreadable`, with a reason worded in the caller's locale. A file that cannot be opened is
 * judged by the shared `configReadFailure` the same way.
 *
 * A JSON syntax error, in the config file or in a `cron.json`, is reported by its position only — these files hold
 * API keys and instructions, so none of their text goes into the report.
 *
 * Read-only on purpose. `FileCronJobStore.load` moves a broken `cron.json` aside, so it is not used here —
 * the file is read and validated directly. A file that exists but cannot be read or parsed is returned as
 * `unreadable` rather than skipped: it may hold a stale name, so the report must not call the folder clean.
 * A missing file is normal and yields nothing.
 */
import fs from "node:fs";
import path from "node:path";
import type { Locale } from "../../contracts/config/locale.js";
import { parseCronConfig, parseCronJobMessage } from "../../contracts/cron/config.js";
import { validatePersistedCronJobs } from "../../contracts/cron/persisted.js";
import { errorMessage } from "../../contracts/errors.js";
import { dataLayout } from "../../core/config/data-layout.js";
import { skillFileIn, userSkillFileIn } from "../../core/skills/skill-paths.js";
import { describeJsonSyntaxPosition, findJsonSyntaxPosition } from "../../core/text/json-syntax-error.js";
import { configReadFailure, describeCorruptReason, parseConfigText, type ConfigRead } from "../config/config-file.js";
import { isNotFound } from "../fs/errors.js";
import { listSubdirectories } from "../fs/list-dirs.js";
import { ProjectStore } from "../projects/store.js";

/** Where a piece of text came from. File paths are relative to the data folder. */
export type UserTextLocation =
  | { readonly kind: "cron-job"; readonly jobName: string }
  | { readonly kind: "file"; readonly path: string };

export interface UserTextSource {
  /** Undefined for shared sources (shared skills, config-file schedules). */
  readonly project: string | undefined;
  readonly location: UserTextLocation;
  readonly text: string;
}

export interface UnreadableUserText {
  /** Undefined when the project list itself could not be read, or for a shared source (see `shared`). */
  readonly project: string | undefined;
  /** True for shared sources, so they are told apart from an unreadable project list. */
  readonly shared?: true;
  /** Relative to the data folder. */
  readonly path: string;
  readonly reason: string;
}

export interface UserTextScan {
  readonly sources: UserTextSource[];
  readonly unreadable: UnreadableUserText[];
  /**
   * Present (always `true`) only when the project list itself could not be read (it is also in `unreadable`). Kept
   * apart so the report can say what that stops — every project's system jobs (T-1520) — without reading meaning
   * into an `unreadable` entry. Absent otherwise, so a clean scan keeps its two fields.
   */
  readonly registryUnreadable?: true;
}

type ReadResult = { ok: true; text: string | undefined } | { ok: false; reason: string };

function readIfExists(file: string): ReadResult {
  try {
    return { ok: true, text: fs.readFileSync(file, "utf-8") };
  } catch (error) {
    if (isNotFound(error)) return { ok: true, text: undefined };
    return { ok: false, reason: errorMessage(error) };
  }
}

/**
 * `locale` words why a corrupt or unreadable config file is unusable and where a `cron.json` stops being JSON; other read
 * failures are reported as the OS gives them.
 */
export function readUserTextSources(dataDir: string, locale: Locale): UserTextScan {
  const layout = dataLayout(dataDir);
  const store = new ProjectStore({ dataDir });
  const rel = (file: string): string => path.relative(dataDir, file);
  const sources: UserTextSource[] = [];
  const unreadable: UnreadableUserText[] = [];

  readSharedSources(layout, locale, rel, sources, unreadable);

  const registry = store.loadRegistry();
  if (!registry.ok) {
    unreadable.push({ project: undefined, path: rel(layout.projectRegistryFile), reason: registry.reason });
    return { sources, unreadable, registryUnreadable: true };
  }

  for (const project of Object.keys(registry.value.projects).sort()) {
    const addFile = (file: string): void => {
      const read = readIfExists(file);
      if (!read.ok) unreadable.push({ project, path: rel(file), reason: read.reason });
      else if (read.text !== undefined) sources.push({ project, location: { kind: "file", path: rel(file) }, text: read.text });
    };

    // Scheduled instructions.
    const cronFile = layout.projectState(project).cronFile;
    const cron = readIfExists(cronFile);
    if (!cron.ok) {
      unreadable.push({ project, path: rel(cronFile), reason: cron.reason });
    } else if (cron.text !== undefined) {
      let parsed: unknown;
      let syntaxError: string | undefined;
      try {
        parsed = JSON.parse(cron.text);
      } catch {
        // The parser's error is not read: its message quotes the file, and the reason is printed.
        syntaxError = describeJsonSyntaxPosition(findJsonSyntaxPosition(cron.text), locale);
      }
      const checked = syntaxError === undefined ? validatePersistedCronJobs(parsed) : { ok: false as const, reason: syntaxError };
      if (!checked.ok) {
        unreadable.push({ project, path: rel(cronFile), reason: checked.reason });
      } else {
        for (const job of checked.file.jobs) {
          sources.push({ project, location: { kind: "cron-job", jobName: job.name }, text: job.message });
        }
      }
    }

    // Active project skills — dot folders (pending drafts, trash) are not loaded, so they are not checked.
    const skillsRoot = store.projectSkillsDir(project);
    let skillNames: string[];
    try {
      skillNames = listSubdirectories(skillsRoot).filter((name) => !name.startsWith(".")).sort();
    } catch (error) {
      unreadable.push({ project, path: rel(skillsRoot), reason: errorMessage(error) });
      skillNames = [];
    }
    for (const name of skillNames) addFile(skillFileIn(skillsRoot, "active", name));

    addFile(path.join(layout.projectHome(project), "memory.md"));
  }
  return { sources, unreadable };
}

/** `readConfigFile` for this synchronous scan: both of its judgments are the shared ones. */
function readConfigSync(file: string): ConfigRead {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (error) {
    return configReadFailure(error);
  }
  return parseConfigText(raw);
}

/** Shared skills and config-file schedules. Both are optional: a missing file or folder yields nothing. */
function readSharedSources(
  layout: ReturnType<typeof dataLayout>,
  locale: Locale,
  rel: (file: string) => string,
  sources: UserTextSource[],
  unreadable: UnreadableUserText[],
): void {
  const unread = (file: string, reason: string): void => {
    unreadable.push({ project: undefined, shared: true, path: rel(file), reason });
  };

  // Shared skills are a flat folder; dot folders are not loaded, so they are not checked.
  let skillNames: string[] = [];
  try {
    skillNames = listSubdirectories(layout.userSkillsDir).filter((name) => !name.startsWith(".")).sort();
  } catch (error) {
    unread(layout.userSkillsDir, errorMessage(error));
  }
  for (const name of skillNames) {
    const file = userSkillFileIn(layout.userSkillsDir, name);
    const read = readIfExists(file);
    if (!read.ok) unread(file, read.reason);
    else if (read.text !== undefined) sources.push({ project: undefined, location: { kind: "file", path: rel(file) }, text: read.text });
  }

  const parsed = readConfigSync(layout.configFile);
  if (parsed.kind === "missing") return;
  if (parsed.kind === "corrupt") return unread(layout.configFile, describeCorruptReason(parsed.reason, locale));
  // The block is read the way the scheduler reads it: a block it ignores runs no job, so doctor skips it too.
  const cron = parseCronConfig(parsed.config["cron"]);
  if (!cron.ok) return;
  for (const raw of cron.value.jobs ?? []) {
    const job = parseCronJobMessage(raw);
    if (!job.ok) continue;
    const label = [job.value.name, job.value.id].find((v): v is string => typeof v === "string" && v !== "") ?? "";
    sources.push({ project: undefined, location: { kind: "cron-job", jobName: label }, text: job.value.message });
  }
}
