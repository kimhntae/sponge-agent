/**
 * platform/projects/store.ts
 *
 * File IO for the project registry (~/.sponge/state/projects.json), project directories
 * (~/.sponge/projects/<name>/), and the shared zone's folders (~/.sponge/shared/). Validation is delegated to the contracts validators; this
 * module owns only the reading, writing, and path rules.
 *
 * Error contract: a missing file yields undefined (the normal state); corruption or validation
 * failure is returned explicitly as { ok:false, reason }. IO errors other than ENOENT are thrown —
 * except where callers act on a result, so the error comes back as a reason too: `updateManifest` (read and
 * write) and the registry read (`loadRegistry`, T-1566).
 */
import fs from "node:fs";
import path from "node:path";
import {
  validateProjectManifest,
  type ManifestParseResult,
  type ProjectManifest,
} from "../../contracts/projects/manifest.js";
import {
  emptyProjectRegistry,
  validateProjectRegistry,
  type InvalidRegistryEntry,
  type ProjectNamesResult,
  type ProjectRegistry,
  type RegistryParseResult,
} from "../../contracts/projects/registry.js";
import { dataLayout, isReservedProjectName, type DataLayout } from "../../core/config/data-layout.js";
import {
  DAILY_LOG_DIR,
  DAILY_SUMMARY_DIR,
  DISTILL_SUMMARY_DIR,
  dailyLogFileName,
  localDayKey,
} from "../../core/projects/daily-log.js";
import { dailySummaryFileName } from "../../core/projects/daily-summary.js";
import { projectNameRuleRefusal } from "../../core/projects/project-name-rule.js";
import { normalizeProjectId } from "../../core/routing/session-key.js";
import { describeJsonSyntaxPosition, findJsonSyntaxPosition } from "../../core/text/json-syntax-error.js";
import { errorCode, errorMessage } from "../../contracts/errors.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { isNotFound } from "../fs/errors.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { ProjectCreateRefusal } from "../../contracts/commands/owner-commands.js";
import type { Locale } from "../../contracts/config/locale.js";
import type { ManagedFileName } from "../../core/projects/file-contracts.js";
import { isPersonalFileName, type PersonalFileName } from "../../core/projects/personal-layer.js";
import { renderStructureMd } from "../../core/projects/structure-doc.js";
import { createManifest, renderMemoryMd, renderProjectMd, renderTodoMd } from "./templates.js";

/** Managed files directly under the project folder; the file contract is the source of the name list. */
export type ProjectFileName = ManagedFileName;

/** Managed files the store may write — everything except the personal layer (`PersonalLayerWriter`). */
export type NonPersonalFileName = Exclude<ProjectFileName, PersonalFileName>;

export interface ProjectFileStat {
  size: number;
  mtimeMs: number;
}

/** Why a change to a registry or manifest a newer build wrote is refused (T-1542). */
const NEWER_REGISTRY_REASON = "projects.json was written by a newer sponge build; it is read-only here";
const NEWER_MANIFEST_REASON = "project.json was written by a newer sponge build; it is read-only here";

/**
 * Why the registry could not be read: not JSON, JSON that breaks the schema, or a file that cannot be opened
 * (permissions, a folder in its place). Logged, never the message itself (A-06).
 */
export type RegistryUnreadableKind = "parse" | "schema" | "io";

/** One read of the registry file; a failure also carries its kind, and for `io` the system error code. */
type RegistryRead =
  | Extract<RegistryParseResult, { ok: true }>
  | (Extract<RegistryParseResult, { ok: false }> & { kind: RegistryUnreadableKind; code?: string });

const INVALID_PROJECT_NAME_REASON =
  'project name must use only lowercase letters and digits, with single "_" between them (up to 64 characters)';

/**
 * A refusal keeps its fixed English `reason` (logs, RPC error details). `refusal` is set when the cause is
 * known, so a screen can word it in the user's language; without it the reason is quoted as is.
 */
export type CreateProjectResult =
  | { ok: true; manifest: ProjectManifest }
  | { ok: false; reason: string; refusal?: ProjectCreateRefusal };

/**
 * `archivedTo` is absent when the project had no folder left to keep (nothing was moved). `unboundKeys` are the
 * channel keys whose binding pointed at the project and was cleared with it (T-819 tells those chats).
 */
export type DeleteProjectResult =
  | { ok: true; archivedTo?: string; unboundKeys: string[] }
  | { ok: false; reason: string };

/** Moves a folder. Injected so tests can make one step of a deletion fail without touching permissions. */
export type MoveDir = (from: string, to: string) => void;

/** Archive folder suffix: UTC `YYYYMMDD-HHMMSS`. UTC keeps the name independent of the machine's zone. */
function archiveStamp(now: Date): string {
  const iso = now.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

function readTextIfExists(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

export class ProjectStore {
  private readonly layout: DataLayout;
  private readonly registryPath: string;
  private readonly logger: StructuredLogger | undefined;
  /** Registry keys already warned about for breaking the naming rule; `loadRegistry` runs on every lookup. */
  private readonly warnedInvalidRegistryNames = new Set<string>();
  /** The reason last warned for an unreadable registry; cleared once it reads again, so a new break warns. */
  private warnedRegistryReason: string | undefined;
  /** True from the read that found the registry unreadable until one that reads it again: one incident (T-1520). */
  private registryBroken = false;
  private readonly onRegistryUnreadable: ((kind: RegistryUnreadableKind) => void) | undefined;
  private readonly now: () => Date;
  private readonly moveDir: MoveDir;
  private readonly locale: Locale | undefined;

  /**
   * `locale` is recorded in the manifest of projects created here and sizes their budgets (`projectBudgets`);
   * the sites that create projects pass it. Absent: no `locale`, so the base budgets.
   *
   * `logger` is optional; only the gateway passes one. It warns about a registry that cannot be read (a newer
   * build's included) and about registry entries with an invalid name; without it neither is logged, and reads
   * answer the same. The other creation sites are short CLI commands.
   *
   * `onRegistryUnreadable` is told once per incident — the first read that finds the registry unreadable after it last
   * read (or since this store was made) — whichever reader met it: the project list, the liveness check, a binding
   * lookup. Only the gateway passes it, to tell the owner (T-1520); the call must not throw.
   *
   * `now` and `moveDir` exist for `deleteProject`: the clock names the archive folder, and the move is
   * the one step whose failure must be reproducible in tests.
   */
  constructor(options: {
    dataDir: string;
    logger?: StructuredLogger;
    now?: () => Date;
    moveDir?: MoveDir;
    locale?: Locale;
    onRegistryUnreadable?: (kind: RegistryUnreadableKind) => void;
  }) {
    this.locale = options.locale;
    this.onRegistryUnreadable = options.onRegistryUnreadable;
    this.layout = dataLayout(options.dataDir);
    this.registryPath = this.layout.projectRegistryFile;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.moveDir = options.moveDir ?? ((from, to) => fs.renameSync(from, to));
  }

  /**
   * The folder `deleteProject` archives into (each deletion gets its own `<name>-<stamp>` folder under it).
   * The delete confirmation names this path so it matches where the files actually go.
   */
  get archiveDir(): string {
    return this.layout.archiveDir;
  }

  // -------------------------------------------------------------------------
  // Registry
  // -------------------------------------------------------------------------

  /**
   * Loads the registry: a missing file gives an empty one (normal); corruption, and a file that cannot be
   * opened, fail explicitly (never thrown, so every caller takes the unreadable path). Entries
   * whose key breaks the naming rule are left out of the result and warned about once per name, with the
   * folder so a person can find and rename it.
   *
   * Every reader comes through here, so this is the one place an unreadable registry is noticed (T-1520): the
   * system job queue, retention and the missed-notification inbox take their project list from it and would
   * otherwise stop for every project in silence, while the liveness check reads the same state as "live".
   * The file is never touched — the project list is the user's data.
   */
  loadRegistry(): RegistryParseResult {
    const read = this.readRegistry();
    this.noteRegistryRead(read);
    if (read.ok) return read;
    return { ok: false, reason: read.reason, ...(read.newer !== undefined ? { newer: read.newer } : {}) };
  }

  /**
   * The registry for a change that writes it back. A registry a newer build wrote (T-1542) reads as what this build
   * knows of it but is read-only: it comes back here as a failure, so no change writes it over.
   */
  private loadRegistryForWrite(): RegistryParseResult {
    const result = this.loadRegistry();
    if (result.ok && result.readOnly !== undefined) {
      return { ok: false, reason: NEWER_REGISTRY_REASON, newer: result.readOnly };
    }
    return result;
  }

  /** Whether the registry cannot be read right now (read afresh). A missing file reads as an empty registry. */
  registryUnreadable(): boolean {
    return !this.loadRegistry().ok;
  }

  /**
   * Warns once per reason and tells `onRegistryUnreadable` once per incident; a read that succeeds ends the
   * incident, so the next break is told again.
   */
  private noteRegistryRead(read: RegistryRead): void {
    if (read.ok) {
      this.warnedRegistryReason = undefined;
      this.registryBroken = false;
      return;
    }
    // A newer build's registry is not broken (T-1542): the start scan tells the owner, and it is left as it is.
    if (read.newer !== undefined) {
      if (this.warnedRegistryReason !== NEWER_REGISTRY_REASON) {
        this.warnedRegistryReason = NEWER_REGISTRY_REASON;
        this.logger?.warn("projects.registry.newer_format", { kind: read.newer.kind });
      }
      return;
    }
    // Only the kind and the system error code go in the log: a parse or schema message can quote project names (A-06).
    const { kind, code } = read;
    if (this.warnedRegistryReason !== read.reason) {
      this.warnedRegistryReason = read.reason;
      this.logger?.warn("projects.registry.unreadable", { kind, ...(code !== undefined ? { code } : {}) });
    }
    if (this.registryBroken) return;
    this.registryBroken = true;
    this.onRegistryUnreadable?.(kind);
  }

  private readRegistry(): RegistryRead {
    let raw: string | undefined;
    try {
      raw = readTextIfExists(this.registryPath);
    } catch (error) {
      // Only a system error is an unreadable file; anything without a code is a bug and stays thrown.
      const code = errorCode(error);
      if (code === undefined) throw error;
      return { ok: false, reason: `projects.json read error: ${errorMessage(error)}`, kind: "io", code };
    }
    if (raw === undefined) return { ok: true, value: emptyProjectRegistry(), invalidEntries: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // The parser's error is not read: its message quotes the file, and the reason reaches screens and RPC replies.
      const where = describeJsonSyntaxPosition(findJsonSyntaxPosition(raw), "en");
      return { ok: false, reason: `projects.json parse error: ${where}`, kind: "parse" };
    }
    const result = validateProjectRegistry(parsed);
    if (!result.ok) return { ...result, kind: "schema" };
    this.warnInvalidRegistryNames(result.invalidEntries);
    return result;
  }

  private warnInvalidRegistryNames(entries: InvalidRegistryEntry[]): void {
    if (!this.logger) return;
    for (const entry of entries) {
      if (this.warnedInvalidRegistryNames.has(entry.name)) continue;
      this.warnedInvalidRegistryNames.add(entry.name);
      // Logs carry no project names (A-06).
      this.logger.warn("projects.registry.invalid_name", { dir: entry.dir });
    }
  }

  /**
   * Writes the registry. The entries whose name breaks the naming rule are not in `registry` (they are not used)
   * but stay in the file (T-1627): they are taken from the file as read just now — not from an earlier load, so a
   * hand edit since is what is kept — and written back. Their names cannot clash with a usable one.
   */
  saveRegistry(registry: ProjectRegistry): void {
    const current = this.readRegistry();
    const kept = current.ok ? Object.fromEntries(current.invalidEntries.map((entry) => [entry.name, { dir: entry.dir }])) : {};
    const file: ProjectRegistry = { ...registry, projects: { ...kept, ...registry.projects } };
    writeFileAtomic(this.registryPath, JSON.stringify(file, null, 2));
  }

  /**
   * The registered project names, sorted. A registry that cannot be read is a failure with `loadRegistry`'s reason,
   * not an empty list (T-1617): each caller decides what an unreadable list means for it.
   */
  listProjectNames(): ProjectNamesResult {
    const result = this.loadRegistry();
    if (!result.ok) return { ok: false, reason: result.reason };
    return { ok: true, value: Object.keys(result.value.projects).sort() };
  }

  /** Looks up the chat room binding (D7 lastProject). */
  resolveBinding(channelKey: string): string | undefined {
    const result = this.loadRegistry();
    if (!result.ok) return undefined;
    const name = result.value.lastProject[channelKey];
    return name && result.value.projects[name] ? name : undefined;
  }

  /** Updates the chat room binding. Ignores unregistered projects and returns false. */
  setBinding(channelKey: string, projectName: string): boolean {
    const result = this.loadRegistryForWrite();
    if (!result.ok) return false;
    if (!result.value.projects[projectName]) return false;
    result.value.lastProject[channelKey] = projectName;
    this.saveRegistry(result.value);
    return true;
  }

  /** A copy of every chat binding (binding key → project name). Changing it changes nothing stored. */
  listBindings(): Record<string, string> {
    const result = this.loadRegistry();
    if (!result.ok) return {};
    return { ...result.value.lastProject };
  }

  /**
   * Drops one chat binding and leaves every other one, and the project itself, as they are.
   * A key that is not bound is a no-op (the file is not rewritten).
   */
  clearBinding(channelKey: string): void {
    const result = this.loadRegistryForWrite();
    if (!result.ok || !(channelKey in result.value.lastProject)) return;
    delete result.value.lastProject[channelKey];
    this.saveRegistry(result.value);
  }

  // -------------------------------------------------------------------------
  // Project lifecycle
  // -------------------------------------------------------------------------

  projectDir(name: string): string {
    return this.layout.projectHome(name);
  }

  /**
   * Path of `project.json` (project settings), in the state folder outside the project folder.
   * Permanent approval records are stored in this file too.
   */
  manifestPath(name: string): string {
    return this.layout.projectState(name).manifestFile;
  }

  /** Folder for managed-file copies from `snapshotFile`, in the state folder outside the project. */
  snapshotsDir(name: string): string {
    return this.layout.projectState(name).snapshotsDir;
  }

  /** The project's missed-notification inbox file, in the state folder outside the project folder. */
  missedInboxFile(name: string): string {
    return this.layout.projectState(name).missedInboxFile;
  }

  /** The inbox while it is being delivered (`MissedInbox.take` until the delivery is confirmed). */
  missedInboxTakenFile(name: string): string {
    return this.layout.projectState(name).missedInboxTakenFile;
  }

  /** The project's pending rollback candidates, in the state folder outside the project folder. */
  rollbackCandidatesFile(name: string): string {
    return this.layout.projectState(name).rollbackCandidatesFile;
  }

  /** The zone every project reads (`shared/`). */
  sharedZoneDir(): string {
    return this.layout.sharedDir;
  }

  /**
   * The project's shared folder, whether or not it exists yet. `undefined` for a project whose name is
   * reserved in the shared zone: it has no shared folder.
   */
  projectSharedDir(name: string): string | undefined {
    return isReservedProjectName(name) ? undefined : this.layout.projectShared(name);
  }

  /**
   * Makes the shared zone folder itself. Called once at gateway start: the kernel opens writes only under
   * `shared/<project>/`, so a shell could not make the parent on a project's first write. The per-project
   * folders are **not** made here — a project that shares nothing has none.
   */
  ensureSharedZone(): void {
    fs.mkdirSync(this.layout.sharedDir, { recursive: true, mode: 0o700 });
  }

  /**
   * Registered projects that have a shared folder, sorted by name. Read from disk on every call: a folder
   * appears on a project's first write, long after start.
   *
   * Only folders named after a registered project count. User skills, a folder left by hand, and files
   * directly under the zone are not projects. A missing zone gives an empty list; other IO errors are thrown.
   */
  listSharedProjects(): Array<{ name: string; dir: string }> {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.layout.sharedDir, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const present = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
    // An unreadable registry shares nothing; the unreadable registry is reported by `loadRegistry` (T-1520).
    const names = this.listProjectNames();
    return (names.ok ? names.value : [])
      .filter((name) => !isReservedProjectName(name) && present.has(name))
      .map((name) => ({ name, dir: this.layout.projectShared(name) }));
  }

  /**
   * Names of the folders directly under a project's shared folder, raw and unsorted — files and nested
   * folders are left out. They are the `<shared_projects>` block's one-line description, which reads only
   * inside the shared zone (spec PM-10); cleaning and caps belong to `core/projects/shared-projects.ts`.
   * A missing folder or a name reserved in the zone gives an empty list; other IO errors are thrown.
   */
  listSharedFolders(name: string): string[] {
    const dir = this.projectSharedDir(name);
    if (dir === undefined) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  }

  /** Creates a project: directory, manifest, template files, and registry entry. */
  createProject(params: {
    name: string;
    tone: string;
    /** The user's own description of the project, written as the identity. Absent: the identity stays empty. */
    purpose?: string | undefined;
  }): CreateProjectResult {
    // The rule half of the name check (reserved, pattern) is one core function the Telegram question also
    // calls. A reserved name would make the project's shared folder one the shared zone already uses.
    const ruleRefusal = projectNameRuleRefusal(params.name);
    if (ruleRefusal?.kind === "reserved") {
      return { ok: false, reason: `project name is reserved: ${params.name}`, refusal: { kind: "reserved" } };
    }
    // The manifest schema enforces the same pattern later; checking it here first gives a readable
    // reason instead of the schema's raw pattern message.
    if (ruleRefusal?.kind === "invalid_name") {
      const suggestion = this.suggestName(params.name);
      return {
        ok: false,
        reason: suggestion ? `${INVALID_PROJECT_NAME_REASON} (try: ${suggestion})` : INVALID_PROJECT_NAME_REASON,
        refusal: suggestion ? { kind: "invalid_name", suggestion } : { kind: "invalid_name" },
      };
    }
    const registryResult = this.loadRegistryForWrite();
    if (!registryResult.ok) return { ok: false, reason: registryResult.reason };
    if (registryResult.value.projects[params.name]) {
      return { ok: false, reason: `project already exists: ${params.name}`, refusal: { kind: "exists" } };
    }
    const leftovers = this.leftoverDirs(params.name);
    if (leftovers.length > 0) {
      return {
        ok: false,
        reason: `a folder is left at this project name — move or remove it first: ${leftovers.join(", ")}`,
        refusal: { kind: "leftover", dirs: leftovers },
      };
    }

    const manifest = createManifest({
      name: params.name,
      locale: this.locale,
    });
    const validated = validateProjectManifest(manifest);
    if (!validated.ok) return { ok: false, reason: validated.reason };

    const dir = this.projectDir(params.name);
    // `projects/` and the data folder above it are owner-only; this may be what first makes them.
    fs.mkdirSync(path.join(dir, ...DAILY_LOG_DIR), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, "skills"), { recursive: true, mode: 0o700 });
    // Conversations are kept under here, so it is owner-only like the state folder above it. Made before the manifest,
    // whose write would otherwise create it with the process umask. An older, wider one is narrowed at Gateway start.
    fs.mkdirSync(this.layout.projectStatesDir, { recursive: true, mode: 0o700 });
    this.saveManifest(params.name, manifest);
    fs.writeFileSync(
      path.join(dir, "PROJECT.md"),
      renderProjectMd({
        name: params.name,
        tone: params.tone,
        purpose: params.purpose,
      }),
      "utf-8",
    );
    fs.writeFileSync(path.join(dir, "STRUCTURE.md"), renderStructureMd(), "utf-8");
    fs.writeFileSync(path.join(dir, "todo.md"), renderTodoMd(), "utf-8");
    fs.writeFileSync(path.join(dir, "memory.md"), renderMemoryMd(), "utf-8");

    registryResult.value.projects[params.name] = { dir };
    this.saveRegistry(registryResult.value);
    return { ok: true, manifest };
  }

  /**
   * Folders still present at a name's paths: its home, state, and shared folder. A normal deletion leaves
   * nothing there (`deleteProject` moves every folder away), so a folder still there is a leftover: a manual
   * edit, or a write that arrived after a deletion. The state folder counts because state paths are derived
   * from the name alone and a new project would silently take over the old session list, transcripts, and
   * scheduled jobs. The shared folder likewise: other projects read it as "what this project put there".
   * Creation and the name suggestion both ask here, so a suggested name is never one creation then rejects.
   */
  private leftoverDirs(name: string): string[] {
    return [this.projectDir(name), this.layout.projectState(name).dir, this.layout.projectShared(name)].filter(
      (dir) => fs.existsSync(dir),
    );
  }

  /**
   * The normalized form of a rejected name, offered only when creating it would pass every check: it
   * follows the rule, is not reserved, is not registered, and has no leftover folder. A suggestion the
   * next attempt rejects again misleads. No alternative name is made up (`daily_2`): that would be one
   * more rule. A registry that cannot be read gives no suggestion (it cannot be confirmed).
   */
  suggestName(name: string): string | undefined {
    const candidate = normalizeProjectId(name);
    if (projectNameRuleRefusal(candidate) !== undefined) return undefined;
    const registry = this.loadRegistry();
    if (!registry.ok || registry.value.projects[candidate]) return undefined;
    if (this.leftoverDirs(candidate).length > 0) return undefined;
    return candidate;
  }

  /**
   * Deletes a project: moves its state folder, its project folder, and its shared folder into one archive
   * folder (`state/archive/<name>-<stamp>/`), then drops it from the registry. No file is erased, and the name
   * becomes free again. Also clears the lastProject bindings of every channel that pointed at that name;
   * `resolveBinding` already fails soft on dangling references, but dead entries would pile up in the file.
   *
   * Order: state folder, project folder, shared folder, registry. The registry goes last so that a failed move never
   * leaves "not registered, but folders still at the name". When a later step fails, the earlier moves
   * are undone in reverse and the failure is returned. If undoing fails too, the reason names where each
   * folder is now.
   *
   * Only the files move. In-memory state keyed by the project's sessions is the caller's to clear
   * (`app/projects/project-removal.ts`).
   */
  deleteProject(name: string): DeleteProjectResult {
    const registryResult = this.loadRegistryForWrite();
    if (!registryResult.ok) return { ok: false, reason: registryResult.reason };
    if (!registryResult.value.projects[name]) {
      return { ok: false, reason: `project not found: ${name}` };
    }

    const archive = this.layout.projectArchive(name, archiveStamp(this.now()));
    // Never merge into or overwrite an earlier archive of the same name and second.
    if (fs.existsSync(archive.dir)) {
      return { ok: false, reason: `archive folder already exists, try again: ${archive.dir}` };
    }
    // A reserved name (left in an old registry) has no shared folder: that path is the user skills.
    const sharedDir = this.projectSharedDir(name);
    const moves = [
      { from: this.layout.projectState(name).dir, to: archive.stateDir },
      { from: this.projectDir(name), to: archive.homeDir },
      ...(sharedDir === undefined ? [] : [{ from: sharedDir, to: archive.sharedDir }]),
    ].filter((move) => fs.existsSync(move.from));

    const done: Array<{ from: string; to: string }> = [];
    const undo = (cause: string): DeleteProjectResult => {
      const stuck: string[] = [];
      for (const move of [...done].reverse()) {
        try {
          this.moveDir(move.to, move.from);
        } catch (error) {
          stuck.push(`${move.to} (could not move back to ${move.from}: ${String(error)})`);
        }
      }
      if (stuck.length === 0) {
        // Only the folder this call made, and only while it is empty — nothing with content is erased.
        if (fs.existsSync(archive.dir) && fs.readdirSync(archive.dir).length === 0) fs.rmdirSync(archive.dir);
        return { ok: false, reason: cause };
      }
      const still = moves.filter((move) => !done.includes(move)).map((move) => move.from);
      return {
        ok: false,
        reason: `${cause} — and the project is now split: moved ${stuck.join("; ")}; still in place ${still.join(", ") || "nothing"}`,
      };
    };

    try {
      if (moves.length > 0) fs.mkdirSync(archive.dir, { recursive: true });
      for (const move of moves) {
        this.moveDir(move.from, move.to);
        done.push(move);
      }
    } catch (error) {
      return undo(`could not move the project to the archive: ${String(error)}`);
    }

    delete registryResult.value.projects[name];
    const unboundKeys: string[] = [];
    for (const [channelKey, boundName] of Object.entries(registryResult.value.lastProject)) {
      if (boundName !== name) continue;
      delete registryResult.value.lastProject[channelKey];
      unboundKeys.push(channelKey);
    }
    try {
      this.saveRegistry(registryResult.value);
    } catch (error) {
      return undo(`could not update the project registry: ${String(error)}`);
    }
    return moves.length > 0 ? { ok: true, archivedTo: archive.dir, unboundKeys } : { ok: true, unboundKeys };
  }

  loadManifest(name: string): ManifestParseResult {
    const raw = readTextIfExists(this.manifestPath(name));
    if (raw === undefined) return { ok: false, reason: `project.json not found: ${name}` };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Position only, as for the registry.
      const where = describeJsonSyntaxPosition(findJsonSyntaxPosition(raw), "en");
      return { ok: false, reason: `project.json parse error: ${where}` };
    }
    return validateProjectManifest(parsed);
  }


  // -------------------------------------------------------------------------
  // Manifest files (callers filter reads by audience — D16)
  // -------------------------------------------------------------------------

  readProjectFile(name: string, file: ProjectFileName): string | undefined {
    return readTextIfExists(path.join(this.projectDir(name), file));
  }

  statProjectFile(name: string, file: ProjectFileName): ProjectFileStat | undefined {
    try {
      const stat = fs.statSync(path.join(this.projectDir(name), file));
      return { size: stat.size, mtimeMs: stat.mtimeMs };
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  /** Project-only skills directory (D13; input to the SkillLoader project tier). */
  projectSkillsDir(name: string): string {
    return this.layout.projectSkillsDir(name);
  }

  /**
   * The approval record of a project skills folder, in that project's state folder (spec WM-02, T-1559) —
   * `undefined` for a folder that is not exactly some project's `projectSkillsDir`. The skill code's
   * `SkillApprovalsLocator`.
   */
  skillApprovalsFileOf(skillsDir: string): string | undefined {
    return this.layout.skillApprovalsFileOf(skillsDir);
  }


  // -------------------------------------------------------------------------
  // Daily logs
  // -------------------------------------------------------------------------

  /** Body of the daily log for a single date (undefined if absent). Budget checks use chars — WARN-04. */
  readDailyLog(name: string, date: Date): string | undefined {
    return readTextIfExists(path.join(this.projectDir(name), ...DAILY_LOG_DIR, dailyLogFileName(date)));
  }

  /** Daily summary for a date (`memory/summary/<date>.md`), or undefined if it was not written. */
  readDailySummary(name: string, date: Date): string | undefined {
    return readTextIfExists(path.join(this.projectDir(name), ...DAILY_SUMMARY_DIR, dailySummaryFileName(date)));
  }

  /**
   * Days (`YYYY-MM-DD`, oldest first) with a summary file, from `since` (inclusive) to `before` (exclusive). Only
   * the folder listing is read — no summary or log file is opened, so the caller pays one readdir per call.
   * No summary folder yet means no days; any other read error is thrown.
   */
  dailySummaryDates(name: string, since: string, before: string): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(this.projectDir(name), ...DAILY_SUMMARY_DIR));
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    return names
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .map((f) => f.replace(/\.md$/, ""))
      .filter((day) => day >= since && day < before)
      .sort();
  }

  /**
   * Returns the daily logs from the day after the distilledUntil watermark through yesterday, merged oldest
   * first, but at most **maxDays files** (ISSUE-02 — keeps distillation input bounded).
   * chunkStart and chunkEnd are the first and last included dates (YYYY-MM-DD, like the watermark).
   * Returns undefined when there are no undistilled logs.
   *
   * Only `memory/logs/` is read — raw logs live nowhere else, and whether a day was distilled is the
   * watermark, not a folder.
   */
  readUndistilledLogChunk(
    name: string,
    until: Date,
    watermark?: string,
    maxDays = 7,
    /**
     * Upper bound on characters read. Stops before a day that would exceed it, but the first day is
     * always included, so progress still happens even if one day is larger than this value.
     */
    maxChars?: number,
  ): { logs: string; chunkStart: string; chunkEnd: string; fileCount: number } | undefined {
    const candidates = this.undistilledLogCandidates(name, until, watermark);
    const chunks: string[] = [];
    let chunkStart: string | undefined;
    let chunkEnd: string | undefined;
    let usedChars = 0;
    for (const [dateStr, file] of candidates) {
      if (chunks.length >= maxDays) break;
      const raw = readTextIfExists(file);
      if (raw?.trim()) {
        const text = raw.trim();
        if (maxChars !== undefined && chunks.length > 0 && usedChars + text.length > maxChars) break;
        usedChars += text.length;
        chunks.push(text);
        chunkStart ??= dateStr;
        chunkEnd = dateStr;
      }
    }
    if (chunks.length === 0 || chunkStart === undefined || chunkEnd === undefined) return undefined;
    return { logs: chunks.join("\n\n"), chunkStart, chunkEnd, fileCount: chunks.length };
  }

  /**
   * Names of folders and files directly under the project folder (input to the structure check).
   * Returns an empty list when the folder is missing.
   * Symlinks count as files whatever they point to. Counting them as folders would make the check
   * tell the user to list them in the table.
   */
  listTopLevel(name: string): { dirs: string[]; files: string[] } {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.projectDir(name), { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return { dirs: [], files: [] };
      throw error;
    }
    const dirs: string[] = [];
    const files: string[] = [];
    for (const entry of entries) (entry.isDirectory() ? dirs : files).push(entry.name);
    return { dirs, files };
  }

  /**
   * Replaces a managed file by writing a temp file and renaming it atomically. The original is not
   * corrupted if the write is interrupted. Assumes the directory already exists.
   *
   * Personal-layer files are refused (type and runtime): only `PersonalLayerWriter` writes them, so
   * holding the store — which many modules do — is not a way into the personal layer.
   */
  rewriteProjectFile(name: string, file: NonPersonalFileName, content: string): void {
    if (isPersonalFileName(file)) {
      throw new Error(`ProjectStore refuses personal-layer file (use PersonalLayerWriter): ${file}`);
    }
    writeFileAtomic(path.join(this.projectDir(name), file), content);
  }

  /**
   * Saves the current content of a managed file to `snapshots/` in the project state folder and returns
   * the path (outside the project folder, so agents cannot read or delete it there).
   * The backup point for recuration and recovery proposals. Returns undefined if the file is missing.
   */
  snapshotFile(name: string, file: ProjectFileName, label: string): string | undefined {
    const src = path.join(this.projectDir(name), file);
    const content = readTextIfExists(src);
    if (content === undefined) return undefined;
    return this.snapshotContent(name, file, label, content);
  }

  /**
   * Saves `content` as a snapshot of `file` — same place, name and atomic write as `snapshotFile`, for a caller that
   * copied the content earlier and only now knows a snapshot is needed (the write watch keeps a bash command's
   * pre-command copy and saves it only for a file the command changed, T-1748). Returns the path.
   */
  snapshotContent(name: string, file: ProjectFileName, label: string, content: string): string {
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, "-");
    const dest = path.join(this.snapshotsDir(name), `${safeLabel}-${file}`);
    // Atomic: the snapshot is the recovery point, so a crash mid-copy must not leave a torn one.
    writeFileAtomic(dest, content);
    return dest;
  }

  /**
   * Candidate daily logs for distillation (`readUndistilledLogChunk`). Candidates are
   * `YYYY-MM-DD.md` files in `memory/logs/`, limited to dates **after** the watermark (all dates if none) and
   * **before** `until` (today), returned in ascending date order as `[date, path]`. Callers decide whether the
   * content is empty, since that means reading the file. Other kinds under `memory/` (daily summaries,
   * distillation records) live in their own folders and are never read here.
   */
  private undistilledLogCandidates(name: string, until: Date, watermark?: string): Array<[string, string]> {
    const logDir = path.join(this.projectDir(name), ...DAILY_LOG_DIR);
    let names: string[];
    try {
      names = fs.readdirSync(logDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f));
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const untilStr = localDayKey(until);
    return names
      .map((f): [string, string] => [f.replace(/\.md$/, ""), path.join(logDir, f)])
      .filter(([dateStr]) => !(watermark && dateStr <= watermark) && dateStr < untilStr)
      .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  }

  /**
   * Days (`YYYY-MM-DD`, oldest first) with a non-empty log after the watermark and before `until` — the same
   * candidates as the distillation input, for the daily summary job.
   */
  undistilledLogDates(name: string, until: Date, watermark?: string): string[] {
    return this.undistilledLogCandidates(name, until, watermark)
      .filter(([, file]) => readTextIfExists(file)?.trim())
      .map(([day]) => day);
  }

  /**
   * Writes a whole manifest — for creating a project (and seeding tests) only. Changing an existing
   * manifest goes through `updateManifest`: a value read earlier and saved after an `await` would undo
   * whatever changed in between (a revoked grant comes back, a new one disappears).
   */
  saveManifest(name: string, manifest: ProjectManifest): void {
    this.writeManifest(name, manifest);
  }

  private writeManifest(name: string, manifest: ProjectManifest): void {
    writeFileAtomic(this.manifestPath(name), JSON.stringify(manifest, null, 2));
  }

  /**
   * Read → validate → `mutate` → validate → atomic write, in one synchronous call. Nothing can run
   * between the read and the write, so every read-modify-write of `project.json` (the distillation
   * watermark, persistent path grants) sees the latest file. `mutate` must not await anything; returning
   * the same object means "no change" and skips the write. A corrupt or invalid file is never overwritten.
   */
  updateManifest(
    name: string,
    mutate: (manifest: ProjectManifest) => ProjectManifest,
  ): { ok: true; manifest: ProjectManifest } | { ok: false; reason: string } {
    let loaded: ManifestParseResult;
    try {
      loaded = this.loadManifest(name);
    } catch (error) {
      return { ok: false, reason: `project.json read error: ${errorMessage(error)}` };
    }
    if (!loaded.ok) return { ok: false, reason: loaded.reason };
    // A manifest a newer build wrote is read-only (T-1542): writing this build's view would drop its new fields.
    if (loaded.readOnly !== undefined) return { ok: false, reason: NEWER_MANIFEST_REASON };
    const next = mutate(loaded.value);
    if (next === loaded.value) return { ok: true, manifest: loaded.value };
    const validated = validateProjectManifest(next);
    if (!validated.ok) return { ok: false, reason: `updated project.json is invalid: ${validated.reason}` };
    try {
      this.writeManifest(name, validated.value);
    } catch (error) {
      return { ok: false, reason: `project.json write error: ${errorMessage(error)}` };
    }
    return { ok: true, manifest: validated.value };
  }

  /**
   * When a distillation last changed `memory.md` — the newest change summary in `memory/distill/` by
   * modification time (ms), or `undefined` when there is none. It seeds the distillation system job's
   * first record, so the first start after install does not redistill every project at once.
   */
  lastDistillSummaryMs(name: string): number | undefined {
    const dir = path.join(this.projectDir(name), ...DISTILL_SUMMARY_DIR);
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    let latest: number | undefined;
    for (const entry of entries) {
      if (!entry.endsWith(".md")) continue;
      const ms = fs.statSync(path.join(dir, entry)).mtimeMs;
      if (latest === undefined || ms > latest) latest = ms;
    }
    return latest;
  }
}
